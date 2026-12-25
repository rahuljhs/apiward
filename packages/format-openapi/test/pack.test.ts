import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";
import { discoverApis, applyChanges, check, diffApis, exitCode, fixesFor, HostError, MemoryHost, type Host } from "@apiward/engine";
import type { OpenApiGraph } from "../src/assemble.ts";
import { familyOf, openapiPack, planUpgrade, upgradeOpenApi } from "../src/index.ts";

const FIXTURES = new URL("./fixtures/", import.meta.url).href;

/** Test-only host reading file:// URIs from disk. */
const fileHost: Host = {
  async readText(uri) {
    try {
      return await readFile(new URL(uri), "utf8");
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      throw new HostError(code === "ENOENT" ? "not-found" : "io", uri);
    }
  },
};

async function run(fixture: string) {
  const result = await check([{ id: fixture, entry: FIXTURES + fixture }], {
    host: fileHost,
    packs: [openapiPack],
    root: FIXTURES,
  });
  const issues = result.issues.map((i) => [i.ruleId, i.location.uri.slice(FIXTURES.length), i.location.pointer]);
  return { result, issues, messages: result.issues.map((i) => i.message) };
}

describe("openapi pack: clean specs", () => {
  for (const fixture of ["clean-3.0.json", "clean-3.1.json"]) {
    it(`${fixture} has no issues`, async () => {
      const { result, issues } = await run(fixture);
      assert.deepEqual(issues, []);
      assert.equal(exitCode(result), 0);
      assert.ok((result.apis[0]?.stats.nodesVisited ?? 0) > 30, "walker visited the typed tree");
    });
  }
});

describe("openapi pack: compliance rules", () => {
  it("required-fields (3.0)", async () => {
    const { issues, messages } = await run("required-fields-3.0.json");
    assert.deepEqual(issues, [
      ["oas3.0/required-fields", "required-fields-3.0.json", ""],
      ["oas3.0/required-fields", "required-fields-3.0.json", "/info"],
    ]);
    assert.deepEqual(messages.toSorted(), ['Missing required field "info.version"', 'Missing required field "paths"']);
  });

  it("required-fields (3.1 needs paths, components or webhooks)", async () => {
    const { issues } = await run("required-fields-3.1.json");
    assert.deepEqual(issues, [["oas3.1/required-fields", "required-fields-3.1.json", ""]]);
  });

  it("a file that only a $dynamicRef names is a part of the API, and not one of its own", async () => {
    const api = (more: object) => JSON.stringify({ openapi: "3.1.0", info: { title: "A", version: "1" }, paths: {}, ...more });
    const files = { "mem:///a.json": api({ components: { schemas: { A: { $dynamicRef: "b.json#b" } } } }), "mem:///b.json": api({ components: { schemas: { B: { $anchor: "b" } } } }) };
    const { apis } = await discoverApis(["a.json", "b.json"], { packs: [openapiPack], host: new MemoryHost(files), uriOf: (path) => `mem:///${path}` });
    assert.deepEqual(apis.map((x) => x.entry), ["a.json"]);
  });

  describe("references that are relative to an $id", () => {
    type Files = Record<string, object>;
    const document = (schemas: object, openapi = "3.1.0") => ({ openapi, info: { title: "A", version: "1" }, paths: { "/a": { get: { responses: { 200: { description: "OK", content: { "application/json": { schema: { $ref: "#/components/schemas/Pet" } } } } } } } }, components: { schemas } });
    const files = (schemas: object, more: Files = {}, openapi?: string) => new MemoryHost(Object.fromEntries(Object.entries({ "a.json": document(schemas, openapi), ...more }).map(([k, v]) => [`mem:///${k}`, JSON.stringify(v)])));
    const problems = async (...args: Parameters<typeof files>) =>
      (await check([{ id: "a", entry: "mem:///a.json" }], { host: files(...args), packs: [openapiPack], root: "mem:///" })).issues.filter((i) => /ref-/.test(i.ruleId)).map((i) => `${i.ruleId.split("/")[1]}: ${i.message}`);
    const refers = ($id: string | undefined, key: string, ref: string, more: object = {}) => ({ ...($id === undefined ? {} : { $id }), type: "object", properties: { child: { [key]: ref } }, ...more });

    for (const key of ["$ref", "$dynamicRef"]) {
      it(`${key}: finds the schema with the address, its anchors and what is in it`, async () => {
        const Tree = { $id: "https://x.example/schemas/tree", $anchor: "top", type: "object", properties: { leaf: { $anchor: "leaf", type: "string" } } };
        for (const ref of ["tree", "tree#", "tree#top", "tree#leaf", "tree#/properties/leaf", "/schemas/tree", "https://x.example/schemas/tree#leaf"]) {
          assert.deepEqual(await problems({ Tree, Pet: refers("https://x.example/schemas/pet", key, ref) }), [], ref);
        }
        assert.deepEqual(await problems({ Tree, Pet: refers(undefined, key, "https://x.example/schemas/tree#leaf") }), [], "without an $id around it");
        assert.deepEqual(await problems({ Pet: refers("tree", key, "#/properties/child") }), [], "in the schema itself");
        assert.deepEqual(await problems({ Tree, Pet: refers("https://x.example/schemas/pet", key, "tree#typo") }), [`ref-resolvable: Cannot resolve ${key} "tree#typo": "#typo" does not exist in "tree"`]);
        assert.deepEqual(await problems({ Tree, Pet: refers(undefined, key, "https://x.example/schemas/tree#typo") }), [`ref-resolvable: Cannot resolve ${key} "https://x.example/schemas/tree#typo": "#typo" does not exist in "https://x.example/schemas/tree"`]);
      });

      it(`${key}: reads the file at the address, or the one next to this file`, async () => {
        const node = { type: "string", $anchor: "n" };
        assert.deepEqual(await problems({ Pet: refers("schemas/pet.json", key, "node.json#n") }, { "schemas/node.json": node }), [], "at the address");
        assert.deepEqual(await problems({ Pet: refers("https://x.example/pet.json", key, "node.json#n") }, { "node.json": node }), [], "next to this file");
        assert.deepEqual(await problems({ Pet: { $ref: "pet.json" } }, { "pet.json": refers("https://x.example/schemas/pet.json", key, "node.json#n"), "node.json": { $id: "https://x.example/schemas/node.json", ...node } }), [], "files with an $id");
        assert.deepEqual(await problems({ Pet: refers("schemas/pet.json", key, "gone.json") }), [`ref-resolvable: Cannot resolve ${key} "gone.json": file "gone.json" not found`]);
      });

      it(`${key}: says that one wasn't checked when its address is remote`, async () => {
        if (key === "$ref") {
          // A mistyped file name has to fail
          for (const $id of ["https://x.example/schemas/pet", "urn:example:pet", "a".repeat(3000)]) {
            assert.deepEqual(await problems({ Pet: refers($id, key, "gone.json") }), ['ref-resolvable: Cannot resolve $ref "gone.json": file "gone.json" not found'], $id.slice(0, 40));
          }
          assert.deepEqual(await problems({ Pet: refers("https://x.example/schemas/pet", key, "https://x.example/other") }), ['remote-ref-unchecked: $ref "https://x.example/other" was not checked: the $id around it makes it "https://x.example/other", which is remote']);
          return;
        }
        assert.deepEqual(await problems({ Pet: refers("https://x.example/schemas/pet", key, "gone.json#n") }), [`remote-ref-unchecked: ${key} "gone.json#n" was not checked: the $id around it makes it "https://x.example/schemas/gone.json", which is remote`]);
        assert.deepEqual(await problems({ Pet: refers("a".repeat(3000), key, "gone.json") }), [`remote-ref-unchecked: ${key} "gone.json" was not checked: the $id around it is not a usable address`]);
      });
    }

    it("doesn't mix up files that have the same $id", async () => {
      // As in v1/ and v2/ of an API: the $id wasn't changed in the copy
      const pet = (size: object) => ({ $id: "https://x.example/pet.json", type: "object", properties: { size: { $ref: "#/$defs/size" }, far: { $ref: "size.json" }, same: { $ref: "pet.json#/$defs/size" } }, $defs: { size } });
      const size = (type: string) => ({ $id: "https://x.example/size.json", type });
      const more = { "v1/pet.json": pet({ type: "integer" }), "v2/pet.json": pet({ type: "string" }), "v1/size.json": size("integer"), "v2/size.json": size("string") };
      const example = async (v: string, value: unknown) => {
        const spec = document({ Pet: { type: "object", properties: { one: { $ref: "v1/pet.json" }, two: { $ref: "v2/pet.json" } } } }) as any;
        spec.paths["/a"].get.responses[200].content["application/json"].example = { [v]: value };
        const host = new MemoryHost(Object.fromEntries(Object.entries({ "a.json": spec, ...more }).map(([k, x]) => [`mem:///${k}`, JSON.stringify(x)])));
        return (await check([{ id: "a", entry: "mem:///a.json" }], { host, packs: [openapiPack], root: "mem:///" })).issues.filter((i) => /examples-valid|ref-|crashed/.test(i.ruleId)).map((i) => i.message.replace(/^.* at /, ""));
      };
      for (const key of ["size", "far", "same"]) {
        assert.deepEqual([await example("one", { [key]: 1 }), await example("two", { [key]: "a" })], [[], []], key);
        assert.deepEqual([(await example("one", { [key]: "a" })).length, (await example("two", { [key]: 1 })).length], [1, 1], key);
      }
    });

    it("still finds what is in the file: most mean that with #/components", async () => {
      assert.deepEqual(await problems({ Name: { type: "string" }, Pet: refers("https://x.example/pet", "$ref", "#/components/schemas/Name") }), []);
      assert.deepEqual(await problems({ Pet: refers("https://x.example/pet", "$ref", "#/components/schemas/Nmae") }), ['ref-resolvable: Cannot resolve $ref "#/components/schemas/Nmae": "#/components/schemas/Nmae" does not exist in this document']);
    });

    it("takes the closest $id, and only one that is a keyword of a schema", async () => {
      const inner = { $id: "/deep/inner", properties: { child: { $ref: "node" } } };
      assert.deepEqual(await problems({ Node: { $id: "https://x.example/deep/node" }, Pet: { $id: "https://x.example/pet", properties: { inner } } }), []);
      const named = { type: "object", properties: { $id: { type: "string" }, child: { $ref: "#/components/schemas/Pet" } } };
      assert.deepEqual(await problems({ Pet: named }), [], "a property called $id");
      assert.deepEqual(await problems({ Pet: { example: { $id: "https://x.example/pet" }, properties: { child: { $ref: "gone.json" } } } }), ['ref-resolvable: Cannot resolve $ref "gone.json": file "gone.json" not found'], "in an example");
      assert.deepEqual(await problems({ Pet: refers("tree", "$ref", "#/properties/child") }, {}, "3.0.3").then((x) => x.length), 1, "OpenAPI 3.0 has no $id");
    });

    it("checks examples against the schema that is meant", async () => {
      const found = async (schemas: object, more: Files = {}) => (await check([{ id: "a", entry: "mem:///a.json" }], { host: files(schemas, more), packs: [openapiPack], root: "mem:///" })).issues.filter((i) => i.ruleId.endsWith("/examples-valid")).map((i) => i.message);
      const Pet = (child: object) => ({ $id: "https://x.example/pet", type: "object", properties: { child, name: { type: "string" } } });
      const withExample = async (child: object, value: unknown, more: object = {}, extra: Files = {}) => {
        const spec = document({ Pet: Pet(child), ...more }) as any;
        spec.paths["/a"].get.responses[200].content["application/json"].example = { child: value };
        return (await check([{ id: "a", entry: "mem:///a.json" }], { host: new MemoryHost({ "mem:///a.json": JSON.stringify(spec), ...Object.fromEntries(Object.entries(extra).map(([k, v]) => [`mem:///${k}`, JSON.stringify(v)])) }), packs: [openapiPack], root: "mem:///" })).issues.filter((i) => i.ruleId.endsWith("/examples-valid")).map((i) => i.message);
      };
      assert.deepEqual(await found({ Pet: Pet({}) }), []);
      const Age = { $id: "https://x.example/age", type: "integer" };
      assert.deepEqual(await withExample({ $ref: "age" }, 3, { Age }), []);
      assert.equal((await withExample({ $ref: "age" }, "x", { Age })).length, 1);
      assert.match((await withExample({ $ref: "age" }, "x", { Age }))[0]!, /child: .*integer/);
      assert.deepEqual(await withExample({ $ref: "#" }, { child: { name: "a" } }), [], "# is the schema with the $id");
      assert.match((await withExample({ $ref: "#" }, { name: 1 }))[0]!, /child\.name: .*string/);
      const extra = { "age.json": { $id: "https://x.example/files/age.json", properties: { n: { $ref: "n.json" } } }, "n.json": { type: "integer" } };
      assert.match((await withExample({ $ref: "age.json" }, { n: "x" }, {}, extra))[0]!, /child\.n: .*integer/, "through a file with an $id");
    });
  });

  it("a $ref can lead to an $anchor from OpenAPI 3.1", async () => {
    const api = (openapi: string, schemas: object, ref = "#pet") =>
      JSON.stringify({ openapi, info: { title: "A", version: "1" }, paths: { "/a": { get: { responses: { 200: { description: "OK", content: { "application/json": { schema: { $ref: ref } } } } } } } }, components: { schemas } });
    const refs = async (text: string) => {
      const { issues } = await check([{ id: "a", entry: "mem:///a.json" }], { host: new MemoryHost({ "mem:///a.json": text, "mem:///b.json": JSON.stringify({ Dog: { $anchor: "dog", type: "object" } }) }), packs: [openapiPack], root: "mem:///" });
      return issues.filter((i) => i.ruleId.endsWith("/ref-resolvable")).length;
    };
    const Pet = { $anchor: "pet", type: "object" };
    assert.equal(await refs(api("3.1.0", { Pet })), 0);
    assert.equal(await refs(api("3.2.0", { Pet: { $dynamicAnchor: "pet", type: "object" } })), 0);
    assert.equal(await refs(api("3.1.0", {}, "b.json#dog")), 0);
    assert.equal(await refs(api("3.1.0", { Pet: { type: "object", properties: { example: Pet } } })), 0, "a property called example");
    const inside = (responses: object) => JSON.stringify({ openapi: "3.1.0", info: { title: "A", version: "1" }, paths: { "/a": { get: { responses: { 200: { description: "OK", content: { "application/json": { schema: { $ref: "#pet" } } } }, ...responses } } } } });
    assert.equal(await refs(inside({ default: { description: "E", content: { "application/json": { schema: Pet } } } })), 0, "in the default response");
    assert.equal(await refs(inside({ 400: { description: "E", headers: { "x-rate": { schema: Pet } } } })), 0, "in a header called x-rate");
    const dynamic = ($dynamicRef: string, openapi = "3.1.0") => refs(api(openapi, { Pet: { $anchor: "pet", type: "object", properties: { a: { $dynamicRef } } } }, "#/components/schemas/Pet"));
    assert.equal(await dynamic("#pet"), 0);
    assert.equal(await dynamic("b.json#dog"), 0, "the file is read");
    const far = { type: "object", properties: { "x-meta": { $dynamicRef: "b.json#dog" } } };
    assert.equal(await refs(api("3.1.0", { Pet: { $anchor: "pet", ...far } })), 0, "a property called x-meta");
    const webhook = { post: { requestBody: { content: { "application/json": { schema: { $dynamicRef: "b.json#dog" } } } }, responses: { 200: { description: "OK" } } } };
    assert.equal(await refs(JSON.stringify({ openapi: "3.1.0", info: { title: "A", version: "1" }, webhooks: { example: webhook } })), 0, "a webhook called example");
    const own = { $id: "https://x.example/tree", $dynamicAnchor: "node", type: "object", properties: { child: { $dynamicRef: "tree#node" } } };
    assert.equal(await refs(api("3.1.0", { Pet: own }, "#/components/schemas/Pet")), 0, "relative to an $id");
    const missing$ = { child: { $dynamicRef: "missing.json#n" } };
    assert.equal(await refs(api("3.1.0", { Pet: { type: "object", properties: { $id: { type: "string" }, ...missing$ } } }, "#/components/schemas/Pet")), 1, "a property called $id");
    const named = { Tree: { $id: "tree", $dynamicAnchor: "node" }, Pet: { type: "object", properties: { child: { $dynamicRef: "tree#node" } } } };
    assert.equal(await refs(api("3.1.0", named, "#/components/schemas/Pet")), 0, "the $id of another schema");
    const info = async (schemas: object, files: object = {}) => {
      const host = new MemoryHost({ "mem:///a.json": api("3.1.0", schemas, "#/components/schemas/Pet"), ...files });
      return (await check([{ id: "a", entry: "mem:///a.json" }], { host, packs: [openapiPack], root: "mem:///" })).issues.map((i) => i.ruleId).filter((id) => id.includes("ref-"));
    };
    const pointer = (to: string) => info({ Tree: { $id: "tree", type: "object", properties: { a: {} } }, Pet: { type: "object", properties: { child: { $dynamicRef: `tree#/properties/${to}` } } } });
    assert.deepEqual([await pointer("a"), await pointer("typo")], [[], ["oas3.1/ref-resolvable"]], "a pointer below an $id");
    const embedded = { B: { $id: "https://x.example/b.json", $dynamicAnchor: "n" }, Pet: { $id: "https://x.example/a", properties: { child: { $dynamicRef: "b.json#n" } } } };
    assert.deepEqual(await info(embedded, { "mem:///b.json": "{}" }), [], "a file with the same name as an $id");
    const below = ($id: string, $dynamicRef: string) => refs(api("3.1.0", { Pet: { $id, type: "object", properties: { child: { $dynamicRef } } } }, "#/components/schemas/Pet"));
    assert.equal(await below("a.json", "gone.json#n"), 1, "the $id says what the file is called anyway");
    assert.equal(await below("tree", "b.json#typo"), 1, "the file was read");
    assert.equal(await below("tree", "b.json#dog"), 0);
    assert.equal(await refs(api("3.1.0", { Pet: { $id: "pets/tree", type: "object", properties: missing$ } }, "#/components/schemas/Pet")), 1, "neither relative to the $id nor to the file");
    const { issues } = await check([{ id: "a", entry: "mem:///a.json" }], { host: new MemoryHost({ "mem:///a.json": api("3.1.0", { Pet: { ...own, properties: missing$ } }, "#/components/schemas/Pet") }), packs: [openapiPack], root: "mem:///" });
    assert.deepEqual(issues.filter((i) => /ref-/.test(i.ruleId)).map((i) => i.ruleId), ["apiward/remote-ref-unchecked"], "it is somewhere else");
    const sample = { get: { responses: { 200: { description: "OK" }, "x-samples": [{ source: { $ref: "list.sh" } }] } } };
    const { documents, missing } = await openapiPack.assemble("mem:///a.json", new MemoryHost({ "mem:///a.json": JSON.stringify({ openapi: "3.1.0", paths: { "/a": sample } }), "mem:///list.sh": "curl: [" })) as OpenApiGraph;
    assert.deepEqual([documents.size, missing.size], [1, 0], "a code sample beside the responses");
    assert.equal(await dynamic("#nobody"), 1, "$dynamicRef to nothing");
    assert.equal(await dynamic("missing.json"), 1, "$dynamicRef to a file that doesn't exist");
    assert.equal(await dynamic("#nobody", "3.0.3"), 0, "3.0 has no $dynamicRef");
    assert.equal(await dynamic("https://x.example/a.json"), 0, "remote files aren't read, which is another rule");
    assert.equal(await refs(api("3.0.3", { Pet })), 1, "3.0 has no anchors");
    assert.equal(await refs(api("3.1.0", { Pet }, "#pets")), 1, "another name");
    assert.equal(await refs(api("3.1.0", { Pet: { type: "object", examples: [Pet] } })), 1, "data isn't a schema");
    assert.equal(await refs(api("3.1.0", { Pet: { type: "object", properties: { $anchor: { type: "string" } } } })), 1, "a property called $anchor");
  });

  it("an example is checked with the schema behind an $anchor", async () => {
    const api = (a: unknown) => JSON.stringify({ openapi: "3.1.0", info: { title: "A", version: "1" }, paths: { "/a": { get: { responses: { 200: { description: "OK", content: { "application/json": { schema: { type: "array", items: { $ref: "#pet" } }, example: [{ a }] } } } } } } }, components: { schemas: { Pet: { $anchor: "pet", type: "object", properties: { a: { type: "string" } } } } } });
    const found = async (a: unknown) => (await check([{ id: "a", entry: "mem:///a.json" }], { host: new MemoryHost({ "mem:///a.json": api(a) }), packs: [openapiPack], root: "mem:///" })).issues.filter((i) => i.ruleId.endsWith("/examples-valid")).map((i) => i.location.pointer);
    assert.deepEqual(await found("x"), []);
    assert.deepEqual(await found(1), ["/paths/~1a/get/responses/200/content/application~1json/example/0/a"]);
  });

  it("path-params-declared", async () => {
    const { issues, messages } = await run("path-params.json");
    assert.deepEqual(issues.toSorted(), [
      ["oas3.1/path-params-declared", "path-params.json", "/paths/~1pets~1{petId}/get"],
      ["oas3.1/path-params-declared", "path-params.json", "/paths/~1users~1{userId}/get/parameters/0"],
      ["oas3.1/path-params-declared", "path-params.json", "/paths/~1users~1{userId}/parameters/0"],
    ]);
    assert.ok(messages.includes('GET /pets/{petId} uses {petId} but declares no "in: path" parameter named "petId"'));
    assert.ok(messages.includes('Path parameter "other" does not appear in the path template "/users/{userId}"'));
    assert.ok(messages.includes('Path parameter "userId" must be marked "required: true"'));
  });

  it("operation-id-unique reports every duplicate with the other location", async () => {
    const { issues, messages } = await run("operation-id.json");
    assert.deepEqual(issues.toSorted(), [
      ["oas3.1/operation-id-unique", "operation-id.json", "/paths/~1animals/get/operationId"],
      ["oas3.1/operation-id-unique", "operation-id.json", "/paths/~1pets/get/operationId"],
    ]);
    assert.deepEqual(messages.toSorted(), [
      'operationId "list" is also used by GET /animals',
      'operationId "list" is also used by GET /pets',
    ]);
  });

  it("ref-resolvable explains why a $ref fails", async () => {
    const { issues, messages } = await run("refs.json");
    const base = "/paths/~1pets/get/responses/200/content/application~1json/schema/properties";
    assert.deepEqual(issues.toSorted(), [
      ["apiward/remote-ref-unchecked", "refs.json", `${base}/c/$ref`],
      ["oas3.0/ref-resolvable", "refs.json", `${base}/a/$ref`],
      ["oas3.0/ref-resolvable", "refs.json", `${base}/b/$ref`],
    ]);
    assert.ok(messages.some((m) => m.endsWith('"#/components/schemas/Nope" does not exist in this document')));
    assert.ok(messages.some((m) => m.endsWith('file "./missing.json" not found')));
    assert.ok(messages.some((m) => m.endsWith("was not checked (remote references are disabled)")));
  });

  it("security-schemes-defined", async () => {
    const { issues } = await run("security.json");
    assert.deepEqual(issues.toSorted(), [
      ["oas3.1/security-schemes-defined", "security.json", "/paths/~1pets/get/security/1/basic"],
      ["oas3.1/security-schemes-defined", "security.json", "/security/0/oauth"],
    ]);
  });

  it("response-codes-valid", async () => {
    const { issues } = await run("responses.json");
    assert.deepEqual(issues.toSorted(), [
      ["oas3.0/response-codes-valid", "responses.json", "/paths/~1a/get/responses/2xx"],
      ["oas3.0/response-codes-valid", "responses.json", "/paths/~1a/get/responses/600"],
      ["oas3.0/response-codes-valid", "responses.json", "/paths/~1b/get"],
      ["oas3.0/response-codes-valid", "responses.json", "/paths/~1c/get/responses"],
    ]);
  });
});

describe("openapi pack: official schema and examples", () => {
  it("schema-valid reports misspelled and misplaced fields against the official schema", async () => {
    const { issues, messages } = await run("schema-invalid-3.1.json");
    assert.deepEqual(issues, [
      ["oas3.1/schema-valid", "schema-invalid-3.1.json", "/info/titel"],
      ["oas3.1/schema-valid", "schema-invalid-3.1.json", "/paths/~1orders/get/parameters/0/in"],
    ]);
    assert.ok(messages.some((m) => m.includes('property "titel" is not allowed')), messages.join("\n"));
    assert.ok(messages.some((m) => m.includes('must be one of: "query"')), messages.join("\n"));
  });

  it("examples-valid checks examples against their schemas, with request/response direction", async () => {
    const { result, issues, messages } = await run("examples-3.0.json");
    assert.deepEqual(issues, [
      ["oas3.0/examples-valid", "examples-3.0.json", "/paths/~1pets/post/requestBody/content/application~1json/example/id"],
      ["oas3.0/examples-valid", "examples-3.0.json", "/paths/~1pets/post/requestBody/content/application~1json/example/age"],
      ["oas3.0/examples-valid", "examples-3.0.json", "/paths/~1pets/post/responses/200/content/application~1json/examples/bad/value/name"],
    ]);
    assert.ok(messages[0]?.includes("read-only"), messages[0]);
    assert.ok(result.issues.every((i) => i.severity === "warn"));
    assert.equal(exitCode(result), 0, "warnings don't fail the run");
  });
});

describe("openapi pack: multi-file APIs", () => {
  it("follows relative refs, survives cycles and reports in the referenced file", async () => {
    const { result, issues, messages } = await run("split/openapi.json");
    assert.deepEqual(issues, [
      ["oas3.1/ref-resolvable", "split/openapi.json", "/paths/~1owners/get/responses/200/content/application~1json/schema/$ref"],
      ["oas3.1/ref-resolvable", "split/schemas/pet.json", "/Pet/properties/bad/$ref"],
    ]);
    assert.ok(messages.some((m) => m.endsWith('file "schemas/missing.json" not found')));
    assert.equal(result.apis[0]?.stats.documents, 2);
  });
});

describe("openapi pack: versions and formats", () => {
  it("reads Swagger 2.0", async () => {
    assert.deepEqual((await run("swagger-2.0.json")).issues, []);
  });

  it("reports a version it doesn't know as unsupported", async () => {
    const { result, issues } = await run("openapi-3.9.json");
    assert.deepEqual(issues, [["apiward/unsupported-version", "openapi-3.9.json", ""]]);
    assert.equal(exitCode(result), 1);
  });

  it("says how to write a version without its last number, and fixes it", async () => {
    const rest = { yaml: 'info: { title: A, version: "1" }\npaths: {}\n', json: ', "info": { "title": "A", "version": "1" }, "paths": {} }' };
    const issuesOf = async (uri: string, text: string) => (await check([{ id: "a", entry: uri }], { host: new MemoryHost({ [uri]: text }), packs: [openapiPack] })).issues;
    for (const [version, full] of [["3.0", "3.0.4"], ["3.1", "3.1.1"], ["3.2", "3.2.0"]] as const) {
      for (const [uri, before, after] of [
        ["mem:///a.yaml", `openapi: ${version} # ours\n${rest.yaml}`, `openapi: ${full} # ours\n${rest.yaml}`],
        ["mem:///a.yaml", `openapi: "${version}"\n${rest.yaml}`, `openapi: "${full}"\n${rest.yaml}`],
        ["mem:///a.json", `{ "openapi": ${version}${rest.json}`, `{ "openapi": "${full}"${rest.json}`],
        ["mem:///a.json", `{ "openapi": "${version}"${rest.json}`, `{ "openapi": "${full}"${rest.json}`],
      ] as const) {
        const [issue, ...more] = await issuesOf(uri, before);
        assert.deepEqual([issue?.ruleId, issue?.message, more], ["apiward/unsupported-version", `The version must have three numbers, such as ${full}, not ${version}`, []]);
        const [fix] = fixesFor(issue!);
        assert.equal(fix?.safe, true);
        assert.equal(applyChanges(fix!.doc, [fix!.change]).text, after);
        assert.ok((await issuesOf(uri, after)).every((i) => i.ruleId !== "apiward/unsupported-version"));
      }
    }
    assert.deepEqual((await issuesOf("mem:///a.yaml", `openapi: 3.10\n${rest.yaml}`)).map((i) => i.message), ["openapi 3.10 is not supported yet"]);
  });

  it("doesn't take a version that it can't read for a good one when it upgrades or compares", async () => {
    const api = (version: string, more = "paths: {}") => `openapi: ${version}\ninfo: { title: A, version: "1" }\n${more}\n`;
    const plan = async (version: string, to?: string) => planUpgrade("mem:///a.yaml", new MemoryHost({ "mem:///a.yaml": api(version) }), to);
    for (const v of ["3.0", '"3.0"']) for (const to of [undefined, "3.1"]) assert.deepEqual(await plan(v, to), { failed: true, kind: "unreadable", reason: "has the version 3.0, which must have three numbers, such as 3.0.4 (apiward check --fix writes that)" });
    assert.deepEqual(await plan("3.9"), { failed: true, kind: "unsupported", reason: "is OpenAPI 3.9, which Apiward can't read yet" });
    const compare = async (before: string, after: string) => {
      const graphs = await Promise.all([before, after].map((v) => openapiPack.assemble("mem:///a.yaml", new MemoryHost({ "mem:///a.yaml": api(v) }))));
      return diffApis(graphs[0]!, graphs[1]!, openapiPack).toolErrors;
    };
    assert.deepEqual(await compare("3.9", "3.9"), ["the base revision is openapi 3.9, which is not supported yet"]);
    assert.deepEqual(await compare("3.0.3", '"3.9.0"'), ["the new revision is openapi 3.9.0, which is not supported yet"]);
    assert.deepEqual(await compare("3.0", "3.0.4"), [], "after the fix");
  });

  it("upgrades a file whose own version lacks the last number", async () => {
    for (const v of ["3.0", '"3.0"']) {
      const files = {
        "mem:///a.yaml": 'openapi: 3.0.3\ninfo: { title: A, version: "1" }\npaths:\n  /a:\n    get: { responses: { "200": { description: OK, content: { application/json: { schema: { $ref: "b.yaml#/components/schemas/B" } } } } } }\n',
        "mem:///b.yaml": `openapi: ${v}\ninfo: { title: B, version: "1" }\npaths: {}\ncomponents: { schemas: { B: { type: string, nullable: true } } }\n`,
      };
      const { files: changed } = await upgradeOpenApi("mem:///a.yaml", new MemoryHost(files), "3.1");
      const b = changed.find((f) => f.uri === "mem:///b.yaml")?.after ?? "";
      assert.ok(!b.includes("nullable") && b.includes("null"), b);
    }
  });

  it("reads YAML specs", async () => {
    const { issues } = await run("petstore.yaml");
    assert.deepEqual(issues, []);
  });

  it("warns about unquoted YAML values that tools read differently (FR-CP-3)", async () => {
    const { result, messages } = await run("ambiguous.yaml");
    assert.deepEqual(
      result.issues.filter((i) => i.ruleId === "apiward/yaml-ambiguous-scalar").map((i) => i.location.pointer),
      ["/info/x-release", "/info/x-country", "/info/x-mode", "/info/x-window"],
    );
    assert.ok(messages.some((m) => m.startsWith('3.10 is read as the number 3.1')), messages.join("\n"));
    assert.ok(messages.some((m) => m.includes("boolean false in YAML 1.1")), messages.join("\n"));
  });

  it("reports YAML findings at the right line, across JSON and YAML files", async () => {
    const { result, issues } = await run("mixed/openapi.yaml");
    assert.deepEqual(issues, [
      ["oas3.1/path-params-declared", "mixed/openapi.yaml", "/paths/~1pets~1{petId}/get"],
      ["oas3.1/examples-valid", "mixed/pet.json", "/example/age"],
    ]);
    const yamlIssue = result.issues[0];
    assert.equal(yamlIssue?.location.range.start.line, 7, "line of the `get:` key in the YAML file");
  });

  it("detects OpenAPI 3 and Swagger 2.0 in JSON and YAML", () => {
    assert.equal(openapiPack.detect("a.json", '{ "openapi" : "3.1.0" }'), 1);
    assert.equal(openapiPack.detect("a.yaml", "info: {}\nopenapi: '3.0.3'\n"), 1);
    assert.equal(openapiPack.detect("a.json", '{"swagger":"2.0"}'), 1);
    assert.equal(openapiPack.detect("a.yaml", "swagger: 2.0\n"), 1);
    assert.equal(openapiPack.detect("a.json", '{"asyncapi":"3.0.0"}'), 0);
  });

  it("supports 2.0, 3.0.x, 3.1.x and 3.2.x", () => {
    assert.equal(familyOf("3.0.3"), "3.0");
    assert.equal(familyOf("3.1.1"), "3.1");
    assert.equal(familyOf("3.2.1"), "3.2");
    assert.equal(openapiPack.supports("3.3.0"), false);
    assert.equal(openapiPack.supports("2.0"), true);
    assert.equal(openapiPack.supports("1.2"), false);
  });

  it("uses version-prefixed, locked compliance rules with spec citations", () => {
    for (const [version, prefix] of [["3.0.3", "oas3.0/"], ["3.1.0", "oas3.1/"], ["3.2.0", "oas3.2/"]] as const) {
      const rules = openapiPack.compliance(version);
      assert.ok(rules.length >= 20, String(rules.length));
      for (const r of rules) {
        if (r.meta.id.startsWith("apiward/")) {
          assert.notEqual(r.meta.severity, "error", r.meta.id);
          continue;
        }
        assert.ok(r.meta.id.startsWith(prefix), r.meta.id);
        // Only MUSTs are locked; SHOULDs ("warn"/"info") can be turned off (FR-SC-5)
        assert.equal(r.meta.locked, r.meta.severity === "error", r.meta.id);
        assert.match(r.meta.docs, /^https:\/\/spec\.openapis\.org\/oas\/v3\.[012]\.\d#/);
        assert.ok(r.meta.why.length > 20);
      }
    }
  });
});
