import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MemoryHost, type ApiDocs } from "@apiward/engine";
import { openapiPack } from "../src/index.ts";
import { cpuTime } from "../../engine/test/cpu-time.ts";

async function docs(spec: object, more: Record<string, object> = {}): Promise<ApiDocs> {
  const uri = "file:///api.json";
  const graph = await openapiPack.assemble(uri, new MemoryHost({ [uri]: JSON.stringify(spec), ...Object.fromEntries(Object.entries(more).map(([k, v]) => [`file:///${k}`, JSON.stringify(v)])) }));
  return (openapiPack.docs as NonNullable<typeof openapiPack.docs>)(graph, openapiPack.version(graph) as string);
}
const info = { title: "Shop", version: "1" };
it("reads an address without an ending as what it has", () => {
  for (const text of ["openapi: 3.1.0\ninfo: { title: A }", '{ "openapi": "3.1.0" }', '\n  {"openapi": "3.1.0"}']) {
    const { doc, diagnostics } = openapiPack.parse(text, "https://a.test/v3/api-docs?group=b");
    assert.deepEqual(diagnostics, [], text);
    assert.equal(openapiPack.version({ entry: doc } as never), "3.1.0", text);
  }
  assert.notDeepEqual(openapiPack.parse("openapi: 3.1.0", "https://a.test/openapi.json").diagnostics, []);
});

const pet = { type: "object", required: ["id"], properties: { id: { type: "integer", description: "The number" }, name: { type: "string", maxLength: 20 } } };
const of = (schema: object, schemas: object = {}, openapi = "3.1.0") => docs({ openapi, info, paths: { "/a": { get: { responses: { 200: { description: "OK", content: { "application/json": { schema } } } } } } }, components: { schemas } });
const shown = async (...args: Parameters<typeof of>) => (await of(...args)).operation(0)?.responses[0]?.media[0]?.schema;

describe("documentation of an API", () => {
  it("is the same for Swagger 2.0 and every version of OpenAPI", async () => {
    const three = (openapi: string) => ({
      openapi,
      info,
      servers: [{ url: "https://{env}.shop.test/v1", variables: { env: { default: "api" } } }],
      tags: [{ name: "pets", description: "All *pets*" }],
      paths: { "/pets/{id}": { parameters: [{ name: "id", in: "path", required: true, schema: { type: "integer", minimum: 1 } }], put: { tags: ["pets"], operationId: "putPet", summary: "Change a pet", deprecated: true, security: [{ key: [] }], requestBody: { required: true, description: "The pet", content: { "application/json": { schema: { $ref: "#/components/schemas/Pet" } } } }, responses: { 200: { description: "OK", content: { "application/json": { schema: { $ref: "#/components/schemas/Pet" } } } }, 404: { description: "No such pet" } } } } },
      components: { schemas: { Pet: pet }, securitySchemes: { key: { type: "apiKey", in: "header", name: "X-Key" } } },
    });
    const two = {
      swagger: "2.0",
      info,
      host: "api.shop.test",
      basePath: "/v1",
      tags: [{ name: "pets", description: "All *pets*" }],
      paths: { "/pets/{id}": { parameters: [{ name: "id", in: "path", required: true, type: "integer", minimum: 1 }], put: { tags: ["pets"], operationId: "putPet", summary: "Change a pet", deprecated: true, security: [{ key: [] }], parameters: [{ name: "pet", in: "body", required: true, description: "The pet", schema: { $ref: "#/definitions/Pet" } }], responses: { 200: { description: "OK", schema: { $ref: "#/definitions/Pet" } }, 404: { description: "No such pet" } } } } },
      definitions: { Pet: pet },
      securityDefinitions: { key: { type: "apiKey", in: "header", name: "X-Key" } },
    };
    const schema = { type: "Pet", facts: [], properties: [{ name: "id", required: true, schema: { type: "integer", about: "The number", facts: [] } }, { name: "name", required: false, schema: { type: "string", facts: ["at most 20 characters"] } }] };
    for (const spec of [two, ...["3.0.0", "3.0.4", "3.1.0", "3.1.2", "3.2.0"].map(three)]) {
      const d = await docs(spec);
      const { format, ...overview } = d.overview();
      const entry = { method: "PUT", path: "/pets/{id}", title: "Change a pet", deprecated: true, webhook: false };
      const how = 'API key in the header "X-Key"';
      assert.equal(format, "swagger" in spec ? "Swagger 2.0" : `OpenAPI ${spec.openapi}`);
      assert.deepEqual(overview, { title: "Shop", version: "1", servers: [{ url: "https://api.shop.test/v1" }], security: [{ name: "key", how }], groups: [{ name: "pets", about: "All *pets*", operations: [0] }], operations: [entry] }, format);
      assert.deepEqual(d.operation(0), {
        ...entry,
        id: "putPet",
        security: [[{ name: "key", how, scopes: [] }]],
        parameters: [{ name: "id", in: "path", required: true, deprecated: false, schema: { type: "integer", facts: ["at least 1"] } }],
        body: { required: true, about: "The pet", media: [{ type: "application/json", schema }] },
        responses: [{ name: "200", about: "OK", headers: [], media: [{ type: "application/json", schema }] }, { name: "404", about: "No such pet", headers: [], media: [] }],
      }, format);
    }
  });

  it("says whom to ask, and what is allowed", async () => {
    const all = { ...info, contact: { name: "Us", url: "https://a.test/help", email: "us@a.test" }, license: { name: "MIT", url: "https://a.test/mit" }, termsOfService: "https://a.test/terms" };
    for (const version of [{ openapi: "3.1.0" }, { swagger: "2.0" }]) {
      const { contact, license, terms, more } = (await docs({ ...version, info: all, paths: {}, externalDocs: { url: "https://a.test/wiki", description: "Wiki" } })).overview();
      assert.deepEqual({ contact, license, terms, more }, { contact: all.contact, license: all.license, terms: all.termsOfService, more: { url: "https://a.test/wiki", about: "Wiki" } });
      const none = (await docs({ ...version, info: { ...info, contact: {}, license: { url: "x" }, termsOfService: 1 }, paths: {}, externalDocs: [] })).overview();
      assert.deepEqual(Object.keys(none).filter((k) => ["contact", "license", "terms", "more"].includes(k)), []);
    }
  });

  it("knows where an operation is written, also in a file of its own", async () => {
    const d = await docs({ openapi: "3.1.0", info, paths: { "/a": { get: { responses: {} } }, "/b": { $ref: "b.json" } } }, { "b.json": { post: { responses: {} } } });
    assert.deepEqual(d.writtenAt(0), [{ uri: "file:///api.json", pointer: ["paths", "/a", "get"] }, { uri: "file:///api.json", pointer: ["paths", "/a"] }, { uri: "file:///api.json", pointer: ["paths", "/a"] }]);
    assert.deepEqual(d.writtenAt(1), [{ uri: "file:///b.json", pointer: ["post"] }, { uri: "file:///b.json", pointer: [] }, { uri: "file:///api.json", pointer: ["paths", "/b"] }]);
    assert.deepEqual(d.writtenAt(2), []);
  });

  it("puts allOf together, and names choices and nulls", async () => {
    const s = await shown({ $ref: "#/components/schemas/Dog" }, { Pet: pet, Dog: { allOf: [{ $ref: "#/components/schemas/Pet" }, { properties: { size: { enum: ["s", "l"] } }, required: ["size"] }] } });
    assert.equal(s?.type, "Dog");
    assert.deepEqual(s?.properties?.map((p) => [p.name, p.required]), [["id", true], ["name", false], ["size", true]]);
    assert.deepEqual(s?.properties?.[2]?.schema.values, ['"s"', '"l"']);
    const choice = await shown({ oneOf: [{ $ref: "#/components/schemas/Pet" }, { type: "string" }, { type: "null" }] }, { Pet: pet });
    assert.deepEqual([choice?.type, choice?.variants?.map((c) => [c.how, c.list.map((v) => v.type)])], ["one of several or null", [["One of", ["Pet", "string"]]]]);
    assert.equal((await shown({ type: "array", items: { type: "array", items: { type: "string", nullable: true } } }, {}, "3.0.3"))?.type, "array of array of string or null");
  });

  it("says what the items of a list can be, also by their position", async () => {
    assert.deepEqual(await shown({ type: "array", maxItems: 3, items: { type: "string", description: "A state", enum: ["open", "sold"] } }), { type: "array of string", facts: ["at most 3 items"], items: { type: "string", about: "A state", facts: [], values: ['"open"', '"sold"'] } });
    assert.equal((await shown({ type: "array", items: { type: "array", items: { type: "string", format: "uuid" } } }))?.items?.items?.facts[0], "uuid");
    assert.equal((await shown({ type: "array", items: { type: "string" } }))?.items, undefined);
    const point = await shown({ type: "array", prefixItems: [{ type: "number" }, { type: "string", enum: ["m", "km"] }], items: false, minItems: 1 });
    assert.deepEqual([point?.type, point?.properties?.map((p) => [p.name, p.required, p.schema.type])], ["[number, string]", [["[0]", true, "number"], ["[1]", false, "string"]]]);
    const open = await shown({ prefixItems: [{ type: "number" }], items: { type: "boolean" } });
    assert.deepEqual([open?.type, open?.properties?.map((p) => p.name)], ["[number, …]", ["[0]", "(each further item)"]]);
  });

  it("has every choice, however many there are", async () => {
    const both = await shown({ allOf: [{ oneOf: [{ title: "Card", type: "object" }, { type: "string" }] }, { anyOf: [{ type: "integer" }, { type: "boolean" }] }] });
    assert.deepEqual(both?.variants?.map((c) => [c.how, c.list.length]), [["One of", 2], ["Any of", 2]]);
    const properties = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`p${i}`, { type: "string" }]));
    const d = await of({ properties, oneOf: Array.from({ length: 310 }, (_, i) => ({ type: "object", properties: { [`only${i}`]: { type: "string" } } })) });
    const many = d.operation(0)?.responses[0]?.media[0]?.schema;
    assert.deepEqual([many?.properties?.length, many?.variants?.[0]?.list.length], [200, 310]);
    assert.equal(d.schema(many?.variants?.[0]?.list[309]?.more ?? "")?.properties?.[0]?.name, "only309");
  });

  it("has the servers of an operation, and names that start with x-", async () => {
    const at = (url: string) => [{ url }];
    const d = await docs({ openapi: "3.1.0", info, servers: at("https://api.test"), paths: { "/a": { servers: at("https://path.test"), get: { responses: {} }, post: { servers: [{ url: "https://up.test:{port}", variables: { port: { default: 8080 } } }], responses: {} } }, "/b": { get: { responses: {} } }, "x-c": {} }, webhooks: { "x-sold": { post: { responses: {} } } }, components: { securitySchemes: { "x-api-key": { type: "apiKey", in: "header", name: "x-api-key" } } } });
    assert.deepEqual([0, 1, 2].map((i) => d.operation(i)?.servers?.[0]?.url), ["https://path.test", "https://up.test:8080", undefined]);
    assert.deepEqual(d.overview().security.map((s) => s.name), ["x-api-key"]);
    assert.deepEqual(d.overview().operations.map((o) => o.path), ["/a", "/a", "/b", "x-sold"]);
  });

  it("opens schemas that contain themselves level by level", async () => {
    const d = await of({ $ref: "#/components/schemas/Node" }, { Node: { type: "object", properties: { next: { $ref: "#/components/schemas/Node" }, all: { type: "array", items: { $ref: "#/components/schemas/Node" } } } } });
    let s = d.operation(0)?.responses[0]?.media[0]?.schema;
    for (let i = 0; i < 20; i++) {
      const next: typeof s = s?.properties?.[i % 2]?.schema;
      s = next?.more === undefined ? next : { ...next, ...d.schema(next.more) };
      assert.ok(s?.properties !== undefined || s?.more !== undefined, `level ${i}`);
    }
    assert.equal(d.schema("file:///api.json#/info"), undefined);
  });

  it("says what is missing, and has webhooks and files of their own", async () => {
    assert.match((await shown({ $ref: "#/components/schemas/Gone" }))?.problem ?? "", /Gone" leads nowhere/);
    const d = await docs({ openapi: "3.1.0", info, webhooks: { sold: { post: { requestBody: { content: { "application/json": { schema: { $ref: "pet.json" } } } }, responses: {} } } }, paths: { "/a": { get: { responses: {} } } } }, { "pet.json": pet });
    assert.deepEqual(d.overview().groups, [{ name: "", operations: [0] }, { name: "Webhooks", operations: [1] }]);
    const hook = d.operation(1);
    assert.deepEqual([hook?.webhook, hook?.path, hook?.body?.media[0]?.schema?.type], [true, "sold", "pet"]);
    assert.equal(d.operation(2), undefined);
  });

  it("stays fast and small with hostile schemas", async () => {
    // Each level refers to the next one twice, in every way that there is
    const schemas = Object.fromEntries(Array.from({ length: 300 }, (_, i) => {
      const next = { $ref: `#/components/schemas/S${(i + 1) % 300}` };
      return [`S${i}`, { allOf: [next, next], oneOf: [next, next], anyOf: [next], items: next, additionalProperties: next, properties: Object.fromEntries(Array.from({ length: 50 }, (_, k) => [`p${i}-${k}`, next])) }];
    }));
    const start = cpuTime();
    const s = await shown({ $ref: "#/components/schemas/S0" }, schemas);
    assert.ok(cpuTime() - start < 5000, `${cpuTime() - start} ms`);
    assert.ok(JSON.stringify(s).length < 5_000_000, String(JSON.stringify(s).length));
    let deep: object = { type: "string" };
    for (let i = 0; i < 900; i++) deep = { type: "array", items: deep };
    assert.match((await shown(deep))?.type ?? "", /^array of array/);
  });
});

it("shows what a reference relative to an $id leads to", async () => {
  const Pet = { $id: "https://x.example/schemas/pet", type: "object", properties: { size: { $ref: "size" } } };
  const schema = await shown({ $ref: "#/components/schemas/Pet" }, { Pet, Size: { $id: "https://x.example/schemas/size", type: "integer", description: "In centimetres" } });
  assert.match(JSON.stringify(schema), /In centimetres/);
});
