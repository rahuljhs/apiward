import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { check, closest, diffApis, fixAll, isClearTypo, MemoryHost, parseYaml, toValue, type Issue, type Node } from "@apiward/engine";
import { openapiPack } from "../../format-openapi/src/index.ts";

/** Swagger 2.0: its own rules, typos, splitting into files, and breaking changes, also against OpenAPI 3. */

const DIR = "file:///s/";
const MAIN = `${DIR}api.yaml`;
type Files = Record<string, string>;
const hostOf = (files: Files) => new MemoryHost(Object.fromEntries(Object.entries(files).map(([name, text]) => [DIR + name, text])));
const checkAll = async (files: Files) => (await check([{ id: "a", entry: MAIN }], { host: hostOf(files), packs: [openapiPack], recommended: true })).issues;
const found = (issues: readonly Issue[], text = "") => issues.filter((i) => i.ruleId.includes(text)).map((i) => `${i.location.range.start.line} ${i.ruleId} ${i.message}`);

const SPEC = `swagger: "2.0"
info:
  title: Shop
  version: "1.4"
  description: The shop
  contact: { name: Shop team }
  license: { name: MIT }
host: api.acme.io
basePath: /v1
schemes:
  - https
consumes:
  - application/json
produces:
  - application/json
tags:
  - name: pets
    description: Pets
security:
  - key: []
securityDefinitions:
  key:
    type: apiKey
    in: header
    name: X-Key
  login:
    type: oauth2
    flow: accessCode
    authorizationUrl: https://acme.io/auth
    tokenUrl: https://acme.io/token
    scopes:
      read: Read pets
parameters:
  PetId:
    name: petId
    in: path
    required: true
    description: Which pet
    type: string
responses:
  NotFound:
    description: There is no such pet
    schema:
      $ref: "#/definitions/Problem"
paths:
  /pets/{petId}:
    parameters:
      - $ref: "#/parameters/PetId"
    get:
      operationId: getPet
      summary: Get a pet
      tags: [pets]
      security:
        - login: [read]
      parameters:
        - name: fields
          in: query
          description: Which fields
          type: array
          items:
            type: string
            enum: [name, size]
          collectionFormat: csv
      responses:
        "200":
          description: The pet
          headers:
            X-Rate:
              description: Calls left
              type: integer
              format: int32
          schema:
            $ref: "#/definitions/Pet"
          examples:
            application/json: { kind: Cat, name: Tom }
        "404":
          $ref: "#/responses/NotFound"
    put:
      operationId: putPet
      summary: Change a pet
      tags: [pets]
      parameters:
        - name: pet
          in: body
          required: true
          description: The new pet
          schema:
            $ref: "#/definitions/Pet"
      responses:
        "204":
          description: Done
        "404":
          $ref: "#/responses/NotFound"
  /pets/{petId}/photo:
    post:
      operationId: addPhoto
      summary: Add a photo
      tags: [pets]
      consumes:
        - multipart/form-data
      parameters:
        - $ref: "#/parameters/PetId"
        - name: photo
          in: formData
          required: true
          description: The photo
          type: file
        - name: caption
          in: formData
          description: A line of text
          type: string
          maxLength: 80
      responses:
        "201":
          description: Added
        "404":
          $ref: "#/responses/NotFound"
definitions:
  Pet:
    type: object
    discriminator: kind
    required: [kind, name]
    properties:
      kind:
        type: string
      name:
        type: string
        maxLength: 40
      size:
        type: string
        enum: [S, L]
      owner:
        type: string
        x-nullable: true
    example: { kind: Cat, name: Tom, owner: null }
  Cat:
    allOf:
      - $ref: "#/definitions/Pet"
      - type: object
        properties:
          lives:
            type: integer
            maximum: 9
  Problem:
    type: object
    properties:
      title:
        type: string
    example: { title: No pet }
`;

const textOf = (run: { readonly files: readonly { readonly uri: string; readonly after: string }[] }) => run.files.find((f) => f.uri === MAIN)?.after;

/** SPEC with one piece of text changed, which must be there exactly once. */
function edit(from: string, to: string, text = SPEC): string {
  assert.equal(text.split(from).length, 2, `"${from}" is there ${text.split(from).length - 1} times`);
  return text.replace(from, () => to);
}
const lineOf = (text: string, part: string) => text.slice(0, text.indexOf(part)).split("\n").length;

describe("Swagger 2.0: rules", () => {
  it("has nothing to say about a correct document", async () => {
    assert.deepEqual(found(await checkAll({ "api.yaml": SPEC })), []);
  });

  // [what it shows, text, replacement, rule, message, text on the line of the problem]
  const CASES: [string, string, string, string, RegExp, string][] = [
    ["a version without quotes", 'swagger: "2.0"', "swagger: 2.0", "swagger2/required-fields", /^"swagger" must be a string$/, "swagger:"],
    ["no paths", "\npaths:\n", "\nx-paths:\n", "swagger2/required-fields", /^Missing required field "paths"$/, "swagger:"],
    ["an unknown scheme", "  - key: []", "  - kye: []", "swagger2/security-schemes-defined", /^Security scheme "kye" is not defined in securityDefinitions$/, "kye: []"],
    ["a field that isn't there", "    authorizationUrl: https://acme.io/auth\n", "", "swagger2/schema-valid", /securityDefinitions\.login: missing required property "authorizationUrl"/, "    type: oauth2"],
    ["an unknown flow", "flow: accessCode", "flow: authorizationCode", "swagger2/schema-valid", /login\.flow: must be one of: "implicit", "password", "application", "accessCode"$/, "flow:"],
    ["an unknown kind of security", "type: oauth2", "type: http", "swagger2/schema-valid", /login\.type: must be one of: "basic", "apiKey", "oauth2"$/, "type: http"],
    ["an unknown place", "in: query", "in: cookie", "swagger2/schema-valid", /parameters\[0\]\.in: must be one of: "query", "header", "path", "formData", "body"$/, "in: cookie"],
    ["a parameter without a type", "          type: file\n", "", "swagger2/schema-valid", /parameters\[1\]: missing required property "type"$/, "- name: photo"],
    ["OpenAPI 3's schema in a parameter", "          type: file\n", "          schema: { type: file }\n", "swagger2/schema-valid", /parameters\[1\]\.schema: property "schema" is not allowed$/, "schema: { type: file }"],
    ["an array without items", '          items:\n            type: string\n            enum: [name, size]\n', "", "swagger2/schema-valid", /an array needs "items"/, "- name: fields"],
    ["multi in a header", "in: query\n          description: Which fields\n          type: array\n          items:\n            type: string\n            enum: [name, size]\n          collectionFormat: csv", "in: header\n          description: Which fields\n          type: array\n          items:\n            type: string\n            enum: [name, size]\n          collectionFormat: multi", "swagger2/schema-valid", /collectionFormat: must be one of: "csv", "ssv", "tsv", "pipes"$/, "collectionFormat:"],
    ["OpenAPI 3's nullable", "x-nullable: true", "nullable: true", "swagger2/schema-valid", /definitions\.Pet\.properties\.owner\.nullable: property "nullable" is not allowed$/, "nullable: true"],
    ["a range of codes", '"201":', '"2XX":', "swagger2/response-codes-valid", /^"2XX" is not a valid response code \(use 100–599 or default\)$/, '"2XX":'],
    ["no responses", '      responses:\n        "201":\n          description: Added\n        "404":\n          $ref: "#/responses/NotFound"\n', "", "swagger2/response-codes-valid", /Swagger 2\.0 requires at least one response/, "      operationId: addPhoto"],
    ["a path parameter that isn't required", "    required: true\n    description: Which pet", "    description: Which pet", "swagger2/path-params-declared", /^Path parameter "petId" must be marked "required: true"$/, "    name: petId"],
    ["an undeclared path parameter", "  /pets/{petId}/photo:", "  /pets/{petId}/{photo}:", "swagger2/path-params-declared", /uses \{photo\} but declares no/, "    post:"],
    ["two bodies", "        - name: pet\n", "        - { name: more, in: body, description: d, schema: { type: object } }\n        - name: pet\n", "swagger2/body-parameter-unique", /^Only one body parameter is allowed: "pet" comes after "more"$/, "- name: pet\n"],
    ["a body and a form", "        - name: photo\n", "        - { name: more, in: body, description: d, schema: { type: object } }\n        - name: photo\n", "swagger2/body-parameter-unique", /^Body parameter "more" can't be used together with form parameters such as "photo"$/, "- { name: more"],
    ["a file without its media type", "        - multipart/form-data", "        - application/json", "swagger2/file-parameter-consumes", /^File parameter "photo" needs "consumes" with "multipart\/form-data" \(it has "application\/json"\)$/, "      consumes:"],
    ["a discriminator that isn't required", "required: [kind, name]", "required: [name]", "swagger2/discriminator-property-required", /^Discriminator property "kind" must be listed in "required"$/, "discriminator:"],
    ["a discriminator without a property", "discriminator: kind", "discriminator: sort", "swagger2/discriminator-property-required", /^Discriminator property "sort" must be defined in "properties"/, "discriminator:"],
    ["an example of a response that doesn't match", "application/json: { kind: Cat, name: Tom }", "application/json: { kind: Cat, name: 5 }", "swagger2/examples-valid", /^Example "application\/json" doesn't match its schema at name: must be string/, "application/json: {"],
    ["an example that isn't under a media type", "application/json: { kind: Cat, name: Tom }", "kind: Cat", "swagger2/examples-valid", /^"kind" is not a media type/, "            kind: Cat"],
    ["a null that the schema doesn't allow", "        x-nullable: true\n", "", "swagger2/examples-valid", /at owner: must be string \(got null\)/, "example: { kind"],
    ["no host", "host: api.acme.io\n", "", "apiward/servers-defined", /^The API declares no "host"$/, "swagger:"],
    ["http", "  - https\n", "  - http\n", "apiward/server-https", /can be called with http/, "  - http"],
    ["an unused definition", "definitions:\n", "definitions:\n  Old: { type: string }\n", "apiward/unused-components", /^definitions\.Old is not used by any operation$/, "  Old:"],
    ["an unused parameter", "\nparameters:\n", "\nparameters:\n  Old: { name: old, in: query, type: string, description: d }\n", "apiward/unused-components", /^parameters\.Old is not used/, "  Old:"],
  ];
  for (const [title, from, to, rule, message, line] of CASES) {
    it(`reports ${title}`, async () => {
      const text = edit(from, to);
      const issues = await checkAll({ "api.yaml": text });
      const match = issues.find((i) => i.ruleId === rule && message.test(i.message));
      assert.ok(match, found(issues).join("\n"));
      assert.equal(match.location.range.start.line, lineOf(text, line), match.message);
    });
  }

  it("says each thing once", async () => {
    const once = async (from: string, to: string, rule: string) => assert.equal(found(await checkAll({ "api.yaml": edit(from, to) }), "swagger2/").length, 1, rule);
    await once('swagger: "2.0"', "swagger: 2.0", "required-fields");
    await once("    required: true\n    description: Which pet", "    description: Which pet", "path-params-declared");
    await once("    required: true\n    description: Which pet", "    required: false\n    description: Which pet", "path-params-declared");
    await once("in: query", "in: qeury", "schema-valid");
    await once("flow: accessCode", "flow: acessCode", "schema-valid");
  });

  it("cites a section that exists, and tells how to fix it in terms of 2.0", () => {
    for (const { meta } of openapiPack.compliance("2.0").filter((r) => !r.meta.id.startsWith("apiward/"))) {
      assert.match(meta.id, /^swagger2\//);
      assert.doesNotMatch(`${meta.why} ${meta.howToFix}`, /components[./]/, meta.id);
      assert.ok((meta.howToFix ?? "").length > 20, meta.id);
    }
  });
});

describe("Swagger 2.0: typos and fixes", () => {
  const NAMES = new Set(["paths", "properties", "definitions", "responses", "parameters", "headers", "securityDefinitions", "scopes", "examples"]);
  const fieldsOf = (root: Node) => {
    const out: { key: string; start: number }[] = [];
    const walk = (n: Node, names: boolean) => {
      if (n.kind === "array") for (const x of n.items) walk(x, false);
      if (n.kind !== "object") return;
      for (const e of n.entries) {
        if (!names && e.key.length > 2 && !e.key.startsWith("x-") && e.key !== "swagger") out.push({ key: e.key, start: e.keyRange.start });
        if (names || !["example", "examples", "security"].includes(e.key)) walk(e.value, !names && NAMES.has(e.key) && e.value.kind === "object");
      }
    };
    walk(root, false);
    return out;
  };
  const misspell = (word: string) => {
    const i = Math.floor(word.length / 2) - 1;
    return word[i] === word[i + 1] ? word.slice(0, i) + word.slice(i + 1) : word.slice(0, i) + word[i + 1] + word[i] + word.slice(i + 2);
  };
  const fields = fieldsOf(parseYaml(SPEC, MAIN).doc!.root);

  it("marks every misspelled field on its own line", async () => {
    const before = new Set(found(await checkAll({ "api.yaml": SPEC })));
    const missed: string[] = [];
    for (const { key, start } of fields) {
      const text = SPEC.slice(0, start) + misspell(key) + SPEC.slice(start + key.length);
      const line = SPEC.slice(0, start).split("\n").length;
      const issues = (await checkAll({ "api.yaml": text })).filter((i) => !before.has(`${i.location.range.start.line} ${i.ruleId} ${i.message}`));
      if (!issues.some((i) => i.severity === "error" && i.location.range.start.line === line)) missed.push(`${line}: ${key}`);
    }
    assert.ok(fields.length > 100, String(fields.length));
    assert.deepEqual(missed, []);
  });

  it("repairs a misspelled field, or leaves it, but never changes anything else", async () => {
    const wrong: string[] = [];
    let repaired = 0;
    for (const { key, start } of fields) {
      const bad = misspell(key);
      const text = SPEC.slice(0, start) + bad + SPEC.slice(start + key.length);
      const run = await fixAll(hostOf({ "api.yaml": text }), (host) => check([{ id: "a", entry: MAIN }], { host, packs: [openapiPack], recommended: true }), () => true);
      const after = textOf(run) ?? text;
      if (after === SPEC) repaired++;
      else if (after !== text) wrong.push(`${key}: ${run.fixed.map((f) => f.title).join(", ")}`);
      else if (isClearTypo(bad, key) && closest(bad, [key]).length === 1 && key.length > 6) wrong.push(`${key}: not repaired`);
    }
    assert.deepEqual(wrong, []);
    assert.ok(repaired > fields.length / 2, `${repaired} of ${fields.length}`);
  });

  for (const [title, from, to, expected] of [
    ["puts the version in quotes", 'swagger: "2.0"', "swagger: 2.0", SPEC],
    ["corrects a place", "in: query", "in: qeury", SPEC],
    ["corrects a flow", "flow: accessCode", "flow: acessCode", SPEC],
  ] as const) {
    it(title, async () => {
      const text = edit(from, to);
      const run = await fixAll(hostOf({ "api.yaml": text }), (host) => check([{ id: "a", entry: MAIN }], { host, packs: [openapiPack] }), () => true);
      assert.equal(textOf(run), expected);
    });
  }

  it("declares a path parameter the way 2.0 does", async () => {
    const issues = await checkAll({ "api.yaml": edit("  /pets/{petId}/photo:", "  /pets/{petId}/{photo}:") });
    assert.ok(issues.some((i) => i.message.includes("{photo}")));
    const text = edit("  /pets/{petId}/photo:", "  /pets/{petId}/{no}:");
    const run = await fixAll(hostOf({ "api.yaml": text }), (host) => check([{ id: "a", entry: MAIN }], { host, packs: [openapiPack] }), () => true);
    const after = textOf(run);
    if (after !== undefined) assert.deepEqual(found(await checkAll({ "api.yaml": after }), "swagger2/"), []);
  });
});

const changesOf = async (before: Files, after: Files) => {
  const [b, a] = await Promise.all([before, after].map((f) => openapiPack.assemble(MAIN, hostOf(f))));
  const result = diffApis(b!, a!, openapiPack);
  assert.deepEqual(result.toolErrors, []);
  return result.changes;
};

describe("Swagger 2.0: breaking changes", () => {
  // [text, replacement, kind, class, message, text on its line in the new file]
  const CASES: [string, string, string, string, RegExp, string][] = [
    ["    maximum: 9", "    maximum: 7", "constraint-tightened", "breaking", /^Request property "lives" of schema "Cat" maximum changed from 9 to 7$/, "          lives:"],
    ["maxLength: 40", "maxLength: 20", "constraint-tightened", "breaking", /"name" .*maxLength changed from 40 to 20/, "      name:\n        type: string"],
    ["maxLength: 80", "maxLength: 10", "constraint-tightened", "breaking", /"caption" .*maxLength changed from 80 to 10/, "- name: caption"],
    ["enum: [S, L]", "enum: [S]", "enum-value-removed", "breaking", /"size" .*"L"/, "      size:"],
    ["enum: [name, size]", "enum: [name]", "enum-value-removed", "breaking", /query parameter "fields"/, "          items:"],
    ["collectionFormat: csv", "collectionFormat: multi", "request-parameter-style-changed", "breaking", /^Query parameter "fields" of GET \/pets\/\{petId\} is now sent as `fields=a&fields=b` instead of `fields=a,b`$/, "- name: fields"],
    ["collectionFormat: csv", "collectionFormat: tsv", "request-parameter-style-changed", "breaking", /`fields=a%09b` instead of `fields=a,b`/, "- name: fields"],
    ["          description: A line of text", "          required: true\n          description: A line of text", "property-became-required", "breaking", /"caption"/, "- name: caption"],
    ["    type: string\nresponses:", "    type: integer\nresponses:", "type-changed", "breaking", /petId|Path parameter/, "  PetId:"],
    ["              type: integer\n              format: int32", "              type: string\n              format: int32", "type-changed", "breaking", /[Rr]esponse header X-Rate/, "X-Rate:"],
    ["produces:\n  - application/json", "produces:\n  - application/xml", "media-type-removed", "breaking", /Media type application\/json was removed from the 200 response of GET/, "\"200\":"],
    ["        - multipart/form-data", "        - application/x-www-form-urlencoded", "media-type-removed", "breaking", /multipart\/form-data was removed/, "- name: photo"],
    ["    in: header\n    name: X-Key", "    in: query\n    name: X-Key", "security-scheme-changed", "breaking", /in changed from header to query/, "  key:\n    type"],
    ["flow: accessCode\n    authorizationUrl: https://acme.io/auth\n    tokenUrl: https://acme.io/token", "flow: application\n    tokenUrl: https://acme.io/token", "security-scheme-changed", "breaking", /the authorizationCode flow was removed/, "  login:\n"],
    ["- login: [read]", "- login: [read, write]", "security-scopes-added", "breaking", /now requires the login scopes write/, "    get:"],
    ["x-nullable: true", "x-nullable: false", "nullable-removed", "breaking", /"owner" .*no longer be null/, "owner:"],
    ["discriminator: kind", "discriminator: name", "discriminator-changed", "risky", /discriminator changed/, "  Pet:"],
  ];
  for (const [from, to, kind, cls, message, line] of CASES) {
    it(`${from.trim().split("\n").at(-1)} → ${to.trim().split("\n").at(-1)}: ${kind}`, async () => {
      const text = edit(from, to);
      const changes = await changesOf({ "api.yaml": SPEC }, { "api.yaml": text });
      const match = changes.find((c) => c.kind === kind && c.class === cls && message.test(c.message));
      assert.ok(match, changes.map((c) => `${c.class} ${c.kind} ${c.message}`).join("\n"));
      const at = match.after?.start.line ?? 0;
      assert.equal(at, lineOf(text, line), `${match.message}: line ${at} is "${text.split("\n")[at - 1]}"`);
    });
  }

  it("marks a removed operation, body and response where they were", async () => {
    const part = SPEC.slice(SPEC.indexOf("    put:\n"), SPEC.indexOf("  /pets/{petId}/photo:"));
    const [removed] = await changesOf({ "api.yaml": SPEC }, { "api.yaml": edit(part, "") });
    assert.equal(removed?.kind, "operation-removed");
    assert.equal(removed.before?.start.line, lineOf(SPEC, "    put:"));
    const body = SPEC.slice(SPEC.indexOf("        - name: pet\n"), SPEC.indexOf('      responses:\n        "204":'));
    const gone = (await changesOf({ "api.yaml": SPEC }, { "api.yaml": edit(body, "") })).find((c) => c.kind === "request-body-removed");
    assert.equal(gone?.before?.start.line, lineOf(SPEC, "        - name: pet\n"));
  });

  it("doesn't count naming the media types as a change", async () => {
    const without = edit("consumes:\n  - application/json\nproduces:\n  - application/json\n", "");
    assert.deepEqual(await changesOf({ "api.yaml": without }, { "api.yaml": SPEC }), []);
    assert.deepEqual(await changesOf({ "api.yaml": SPEC }, { "api.yaml": without }), []);
  });

  it("uses the operation's own parameters instead of those of its path", async () => {
    const moved = edit("    parameters:\n      - $ref: \"#/parameters/PetId\"\n    get:", "    get:").replace("      parameters:\n        - name: fields", '      parameters:\n        - $ref: "#/parameters/PetId"\n        - name: fields').replace("      parameters:\n        - name: pet\n", '      parameters:\n        - $ref: "#/parameters/PetId"\n        - name: pet\n');
    assert.deepEqual(await changesOf({ "api.yaml": SPEC }, { "api.yaml": moved }), []);
  });

  /** The same API in four files. */
  const split = (text: string): Files => {
    const section = (name: string, next: string) => text.slice(text.indexOf(`\n${name}:\n`) + 1, next === "" ? undefined : text.indexOf(`\n${next}:\n`) + 1);
    const [responses, definitions] = [section("responses", "paths"), section("definitions", "")];
    const outdent = (s: string) => s.split("\n").slice(1).map((l) => l.slice(2)).join("\n");
    return {
      "api.yaml": text.replace(responses, "").replace(definitions, "").replaceAll('"#/definitions/', '"./schemas.yaml#/').replaceAll('"#/responses/', '"./shared/responses.yaml#/'),
      "schemas.yaml": outdent(definitions).replaceAll('"#/definitions/', '"#/'),
      "shared/responses.yaml": outdent(responses).replaceAll('"#/definitions/', '"../schemas.yaml#/'),
    };
  };
  it("checks and compares an API in several files like one in a single file", async () => {
    assert.deepEqual(found(await checkAll(split(SPEC)), "swagger2/"), []);
    assert.deepEqual(await changesOf({ "api.yaml": SPEC }, split(SPEC)), []);
    assert.deepEqual(await changesOf(split(SPEC), { "api.yaml": SPEC }), []);
    const kinds = (changes: Awaited<ReturnType<typeof changesOf>>) => [...new Set(changes.map((c) => `${c.class} ${c.kind}`))].sort();
    for (const [from, to] of CASES) {
      const text = edit(from, to);
      assert.deepEqual(kinds(await changesOf(split(SPEC), split(text))), kinds(await changesOf({ "api.yaml": SPEC }, { "api.yaml": text })), to);
    }
    const broken = split(edit("        maxLength: 40", "        maxLenght: 40"));
    const [issue] = (await checkAll(broken)).filter((i) => i.ruleId === "swagger2/schema-valid");
    assert.match(issue?.location.uri ?? "", /schemas\.yaml$/);
    const [change] = (await changesOf(split(SPEC), split(edit("maxLength: 40", "maxLength: 20")))).filter((c) => c.class === "breaking");
    assert.match(change?.after?.uri ?? "", /schemas\.yaml$/);
  });

  it("reports a reference that no longer leads anywhere", async () => {
    const changes = await changesOf({ "api.yaml": SPEC }, { "api.yaml": edit('    parameters:\n      - $ref: "#/parameters/PetId"\n    get:', '    parameters:\n      - $ref: "#/parameters/Pet"\n    get:') });
    assert.ok(changes.some((c) => c.kind === "reference-lost"), changes.map((c) => c.message).join("\n"));
  });

  it("finds no change between a document and the OpenAPI 3 one that replaces it, only what really changed", async () => {
    const three = `openapi: 3.0.4
info: { title: Shop, version: "1.4" }
servers: [{ url: https://api.acme.io/v1 }]
security: [{ key: [] }]
paths:
  /pets/{petId}:
    parameters: [{ $ref: "#/components/parameters/PetId" }]
    get:
      operationId: getPet
      security: [{ login: [read] }]
      parameters: [{ name: fields, in: query, explode: false, schema: { type: array, items: { type: string, enum: [name, size] } } }]
      responses:
        "200":
          description: The pet
          headers: { X-Rate: { schema: { type: integer, format: int32 } } }
          content: { application/json: { schema: { $ref: "#/components/schemas/Pet" } } }
        "404": { $ref: "#/components/responses/NotFound" }
    put:
      operationId: putPet
      requestBody: { required: true, content: { application/json: { schema: { $ref: "#/components/schemas/Pet" } } } }
      responses:
        "204": { description: Done }
        "404": { $ref: "#/components/responses/NotFound" }
  /pets/{petId}/photo:
    post:
      operationId: addPhoto
      parameters: [{ $ref: "#/components/parameters/PetId" }]
      requestBody:
        required: true
        content:
          multipart/form-data:
            schema:
              type: object
              required: [photo]
              properties:
                photo: { type: string, format: binary }
                caption: { type: string, maxLength: 80 }
      responses:
        "201": { description: Added }
        "404": { $ref: "#/components/responses/NotFound" }
components:
  parameters:
    PetId: { name: petId, in: path, required: true, schema: { type: string } }
  responses:
    NotFound: { description: No pet, content: { application/json: { schema: { $ref: "#/components/schemas/Problem" } } } }
  securitySchemes:
    key: { type: apiKey, in: header, name: X-Key }
    login: { type: oauth2, flows: { authorizationCode: { authorizationUrl: https://acme.io/auth, tokenUrl: https://acme.io/token, scopes: { read: Read pets } } } }
  schemas:
    Pet:
      type: object
      discriminator: { propertyName: kind }
      required: [kind, name]
      properties:
        kind: { type: string }
        name: { type: string, maxLength: 40 }
        size: { type: string, enum: [S, L] }
        owner: { type: string, nullable: true }
    Cat: { allOf: [{ $ref: "#/components/schemas/Pet" }, { type: object, properties: { lives: { type: integer, maximum: 9 } } }] }
    Problem: { type: object, properties: { title: { type: string } } }
`;
    assert.equal((toValue(parseYaml(three, MAIN).doc!.root) as { openapi: string }).openapi, "3.0.4");
    assert.deepEqual(await changesOf({ "api.yaml": SPEC }, { "api.yaml": three }), []);
    assert.deepEqual(await changesOf({ "api.yaml": three }, { "api.yaml": SPEC }), []);
    // The default of `explode` is the easiest thing to get wrong when moving to OpenAPI 3
    const [change, ...more] = await changesOf({ "api.yaml": SPEC }, { "api.yaml": edit("explode: false, ", "", three) });
    assert.deepEqual([change?.kind, more.length], ["request-parameter-style-changed", 0]);
  });
});

describe("OpenAPI 3: how a parameter is written", () => {
  const spec = (p: string) => `openapi: 3.0.4\ninfo: { title: t, version: "1" }\npaths:\n  /a/{x}:\n    get:\n      parameters:\n        - { name: x, in: path, required: true, ${p} }\n        - { name: q, in: query, ${p} }\n      responses: { "200": { description: ok } }\n`;
  const ARRAY = "schema: { type: array, items: { type: string } }";
  const messages = async (a: string, b: string) => (await changesOf({ "api.yaml": spec(a) }, { "api.yaml": spec(b) })).map((c) => c.message.replace(/ of GET.*is now/, ":"));
  it("compares what is sent, not the words for it", async () => {
    assert.deepEqual(await messages(ARRAY, `explode: false, ${ARRAY}`), ['Query parameter "q": sent as `q=a,b` instead of `q=a&q=b`']);
    assert.deepEqual(await messages(ARRAY, `explode: true, ${ARRAY}`), []);
    assert.deepEqual(await messages("schema: { type: string }", "explode: false, schema: { type: string }"), []);
    assert.deepEqual(await messages("schema: { type: object }", "explode: true, schema: { type: object }"), ['Path parameter "x": sent as `x=1,y=2` instead of `x,1,y,2`']);
  });
});

describe("Swagger 2.0: how a list in a form is written", () => {
  const head = (v: string) => `${v}\ninfo: { title: t, version: "1" }\npaths:\n  /a:\n    post:\n`;
  const two = (format: string, consumes = "application/x-www-form-urlencoded") =>
    `${head('swagger: "2.0"')}      ${consumes === "" ? "" : `consumes: [${consumes}]\n      `}parameters:\n        - { name: ids, in: formData, type: array, items: { type: string }${format} }\n      responses: { "200": { description: ok } }\n`;
  const three = (encoding: string, type = "application/x-www-form-urlencoded") =>
    `${head("openapi: 3.0.4")}      requestBody: { content: { ${type}: { schema: { type: object, properties: { ids: { type: array, items: { type: string } } } }${encoding} } } }\n      responses: { "200": { description: ok } }\n`;
  const CSV = "";
  const MULTI = ", collectionFormat: multi";
  const messages = async (a: string, b: string) => (await changesOf({ "api.yaml": a }, { "api.yaml": b })).map((c) => `${c.class} ${c.message} @${c.after?.start.line}`);

  it("reports a new collectionFormat once, at the parameter", async () => {
    const changed = (line: number) => [`breaking Form field "ids" of POST /a is now sent as \`ids=a&ids=b\` instead of \`ids=a,b\` @${line}`];
    assert.deepEqual(await messages(two(CSV), two(MULTI)), changed(8));
    assert.deepEqual(await messages(two(CSV, ""), two(MULTI, "")), changed(7));
    assert.deepEqual(await messages(two(CSV, "multipart/form-data, application/x-www-form-urlencoded"), two(MULTI, "multipart/form-data, application/x-www-form-urlencoded")), changed(8));
    assert.deepEqual(await messages(two(CSV), two(", collectionFormat: csv")), []);
  });

  it("finds a list whose encoding was forgotten in the move to OpenAPI 3", async () => {
    assert.equal((await messages(two(CSV), three(""))).length, 1);
    assert.equal((await messages(two(CSV, ""), three(""))).length, 1);
    assert.deepEqual(await messages(two(CSV), three(", encoding: { ids: { explode: false } }")), []);
    assert.deepEqual(await messages(two(MULTI), three("")), []);
  });

  it("is silent about what OpenAPI 3.0 has no words for", async () => {
    assert.deepEqual(await messages(two(CSV, "multipart/form-data"), three("", "multipart/form-data")), []);
    assert.deepEqual(await messages(two(", collectionFormat: tsv"), three("")), []);
  });
});
