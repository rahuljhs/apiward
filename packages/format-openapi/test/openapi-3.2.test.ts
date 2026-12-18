import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { check, compileRules, diffApis, MemoryHost } from "@apiward/engine";
import { openapiPack } from "../src/index.ts";

const HEAD = "openapi: 3.2.0\ninfo: { title: T, version: 1.0.0 }\n";

/** [rule, pointer] of every finding, or of errors only. */
async function issues(files: Record<string, string>, options: { recommended?: boolean } = {}) {
  const host = new MemoryHost(Object.fromEntries(Object.entries(files).map(([k, v]) => [`file:///${k}`, v])));
  const result = await check([{ id: "t", entry: "file:///api.yaml" }], { host, packs: [openapiPack], recommended: options.recommended ?? false });
  return result.issues.map((i) => ({ rule: i.ruleId, at: i.location.pointer, message: i.message }));
}
const pairs = (list: Awaited<ReturnType<typeof issues>>) => list.map((i) => [i.rule, i.at]);

/** "breaking operation-removed GET /a" for every change. */
async function changes(before: string, after: string): Promise<string[]> {
  const host = new MemoryHost({ "file:///a/api.yaml": before, "file:///b/api.yaml": after });
  const r = diffApis(await openapiPack.assemble("file:///a/api.yaml", host), await openapiPack.assemble("file:///b/api.yaml", host), openapiPack);
  assert.deepEqual(r.toolErrors, []);
  return r.changes.map((c) => `${c.class} ${c.kind} ${c.subject}`);
}

/** One description that uses what 3.2 added. */
const EVERYTHING = `openapi: 3.2.1
$self: https://api.example.com/books
info: { title: Books, version: 1.0.0, description: Books, contact: { name: Team }, license: { name: MIT } }
servers: [{ url: "https://api.example.org", name: production }]
security: [{ key: [] }]
tags:
  - { name: catalog, summary: Catalog, kind: nav }
  - { name: books, parent: catalog, kind: nav }
paths:
  /books:
    query:
      operationId: searchBooks
      summary: Search
      tags: [books]
      requestBody: { content: { application/json: { $ref: "#/components/mediaTypes/Book" } } }
      responses:
        "200":
          summary: Found
          content:
            application/jsonl:
              itemSchema: { $ref: "https://api.example.com/books#/components/schemas/Book" }
              examples: { two: { dataValue: [{ id: 1, kind: novel }, { id: 2 }], serializedValue: "{}\\n{}" } }
            multipart/mixed:
              itemSchema: { type: object }
              itemEncoding: { contentType: application/json }
        "404": { description: None }
    additionalOperations:
      COPY:
        operationId: copyBooks
        summary: Copy
        tags: [books]
        security: [{ "#/components/securitySchemes/device": [] }]
        parameters:
          - { name: q, in: querystring, description: Filter, content: { application/x-www-form-urlencoded: { schema: { type: object, properties: { a: { type: string } } }, encoding: { a: { style: form } } } } }
          - { name: session, in: cookie, style: cookie, description: Session, schema: { type: string } }
        responses: { "204": { summary: Copied }, "400": { summary: Bad } }
components:
  mediaTypes:
    Book: { schema: { $ref: "#/components/schemas/Book" } }
  schemas:
    Book:
      type: object
      example: { id: 1 }
      properties:
        id: { type: integer, xml: { nodeType: attribute } }
        kind: { type: string }
      discriminator: { propertyName: kind, mapping: { novel: Novel }, defaultMapping: Other }
      oneOf: [{ $ref: "#/components/schemas/Novel" }, { $ref: "#/components/schemas/Other" }]
    Novel: { type: object, example: { kind: novel }, required: [kind], properties: { kind: { const: novel } } }
    Other: { type: object, example: {}, properties: { kind: { not: { const: novel } } } }
  securitySchemes:
    key: { type: apiKey, in: header, name: X-Key, deprecated: true }
    device:
      type: oauth2
      oauth2MetadataUrl: https://auth.example.com/.well-known
      flows: { deviceAuthorization: { deviceAuthorizationUrl: https://auth.example.com/device, tokenUrl: https://auth.example.com/token, scopes: {} } }
`;

describe("OpenAPI 3.2: check", () => {
  it("accepts everything new, also with the recommended rules", async () => {
    assert.deepEqual(await issues({ "api.yaml": EVERYTHING }, { recommended: true }), []);
  });

  it("sees operations under query and additionalOperations", async () => {
    const found = await issues({
      "api.yaml": `${HEAD}paths:\n  /a/{id}:\n    query: { operationId: x, responses: { "299x": { summary: s } } }\n    additionalOperations:\n      COPY: { operationId: x, responses: { "200": { summary: s } } }\n      POST: { responses: { "200": { summary: s } } }\n`,
    });
    assert.deepEqual(pairs(found).sort(), [
      ["oas3.2/operation-id-unique", "/paths/~1a~1{id}/additionalOperations/COPY/operationId"],
      ["oas3.2/operation-id-unique", "/paths/~1a~1{id}/query/operationId"],
      ["oas3.2/path-params-declared", "/paths/~1a~1{id}/additionalOperations/COPY"],
      ["oas3.2/path-params-declared", "/paths/~1a~1{id}/additionalOperations/POST"],
      ["oas3.2/path-params-declared", "/paths/~1a~1{id}/query"],
      ["oas3.2/response-codes-valid", "/paths/~1a~1{id}/query/responses/299x"],
      ["oas3.2/schema-valid", "/paths/~1a~1{id}/additionalOperations/POST"],
    ]);
    const text = found.map((f) => f.message).join("\n");
    assert.match(text, /COPY \/a\/\{id\} uses \{id\}/);
    assert.match(text, /also used by COPY \/a\/\{id\}/);
    assert.match(text, /methods with a field of their own/);
  });

  it("checks tag parents", async () => {
    const found = await issues({ "api.yaml": `${HEAD}paths: {}\ntags: [{ name: a, parent: b }, { name: b, parent: a }, { name: c, parent: nope }, { name: d, parent: d }, { name: e, parent: a }]\n` });
    assert.deepEqual(pairs(found), [["oas3.2/tag-parent-valid", "/tags/0/parent"], ["oas3.2/tag-parent-valid", "/tags/2/parent"], ["oas3.2/tag-parent-valid", "/tags/3/parent"]]);
  });

  it("checks querystring parameters across a path and its operations", async () => {
    const form = "content: { application/x-www-form-urlencoded: {} }";
    const found = await issues({ "api.yaml": `${HEAD}paths:\n  /a:\n    parameters: [{ name: q, in: querystring, ${form} }]\n    get: { parameters: [{ name: limit, in: query, schema: {} }] }\n    put: { parameters: [{ name: q, in: querystring, ${form} }] }\n    post: { parameters: [{ name: other, in: querystring, ${form} }] }\n` });
    assert.deepEqual(pairs(found), [["oas3.2/querystring-parameter-valid", "/paths/~1a/get/parameters"], ["oas3.2/querystring-parameter-valid", "/paths/~1a/post/parameters"]]);
  });

  it("checks defaultMapping", async () => {
    const schema = (disc: string, required = "") => `${HEAD}components:\n  schemas:\n    P: { type: object, ${required} properties: { k: { type: string } }, discriminator: { propertyName: k${disc} } }\n`;
    assert.deepEqual(pairs(await issues({ "api.yaml": schema("") })), [["oas3.2/discriminator-default-mapping", "/components/schemas/P/discriminator"]]);
    assert.deepEqual(await issues({ "api.yaml": schema("", "required: [k],") }), []);
    assert.deepEqual(await issues({ "api.yaml": schema(", defaultMapping: P") }), []);
    assert.deepEqual(pairs(await issues({ "api.yaml": schema(", defaultMapping: Nope") })), [["oas3.2/discriminator-mapping-valid", "/components/schemas/P/discriminator/defaultMapping"]]);
  });

  it("checks examples: dataValue against schema, and each item against itemSchema", async () => {
    const found = await issues({
      "api.yaml": `${HEAD}paths:\n  /a:\n    get:\n      responses:\n        "200":\n          summary: s\n          content:\n            text/csv: { schema: { type: integer }, examples: { a: { dataValue: x } } }\n            application/jsonl: { itemSchema: { type: integer }, examples: { a: { dataValue: [1, x] } } }\n`,
    });
    const c = "/paths/~1a/get/responses/200/content";
    assert.deepEqual(pairs(found), [["oas3.2/examples-valid", `${c}/text~1csv/examples/a/dataValue`], ["oas3.2/examples-valid", `${c}/application~1jsonl/examples/a/dataValue/1`]]);
  });

  it("applies encoding to responses, but prefixEncoding and itemEncoding only to multipart", async () => {
    const found = await issues({
      "api.yaml": `${HEAD}paths:\n  /a:\n    get:\n      responses:\n        "200":\n          summary: s\n          content:\n            multipart/form-data: { schema: { properties: { a: {} } }, encoding: { a: {}, b: {} } }\n            application/json: { encoding: { a: {} } }\n            application/jsonl: { itemEncoding: {} }\n`,
    });
    assert.deepEqual(pairs(found).map(([r, p]) => [r, p?.split("/content/")[1]]), [
      ["oas3.2/encoding-keys-defined", "multipart~1form-data/encoding/b"],
      ["oas3.2/encoding-ignored", "application~1json/encoding"],
      ["oas3.2/encoding-ignored", "application~1jsonl/itemEncoding"],
    ]);
  });

  it("resolves references through $self, and still by file", async () => {
    const files = {
      "api.yaml": `openapi: 3.2.0\n$self: https://example.com/apis/main\ninfo: { title: T, version: 1.0.0 }\ncomponents:\n  schemas:\n    A: { $ref: "shared.yaml#/components/schemas/S" }\n    B: { $ref: "https://example.com/apis/shared#/components/schemas/S" }\n    C: { $ref: "https://example.com/apis/main#/components/schemas/Nope" }\n    D: { $ref: "missing.yaml" }\n    E: { $ref: "https://elsewhere.example/x" }\n`,
      "shared.yaml": `openapi: 3.2.0\n$self: shared\ninfo: { title: S, version: 1.0.0 }\ncomponents: { schemas: { S: { type: string } } }\n`,
    };
    const found = await issues({ ...files, "shared.yaml": files["shared.yaml"].replace("$self: shared", "$self: https://example.com/apis/shared") });
    assert.deepEqual(pairs(found).sort(), [
      ["apiward/remote-ref-unchecked", "/components/schemas/E/$ref"],
      ["oas3.2/ref-resolvable", "/components/schemas/C/$ref"],
      ["oas3.2/ref-resolvable", "/components/schemas/D/$ref"],
    ]);
  });

  it("finds files next to the document by their published address", async () => {
    const main = (refs: string[], self = "https://example.com/apis/v1/main") =>
      `openapi: 3.2.0\n$self: ${self}\ninfo: { title: T, version: 1.0.0 }\ncomponents:\n  schemas:\n${refs.map((r, i) => `    S${i}: { $ref: "${r}" }\n`).join("")}`;
    const part = (self = "") => `openapi: 3.2.0\n${self}info: { title: S, version: 1.0.0 }\ncomponents: { schemas: { S: { type: string } } }\n`;
    const S = "#/components/schemas/S";
    // With and without extension, with and without its own $self, up a folder, relative, and through another published file
    assert.deepEqual(
      await issues({
        "api.yaml": main([`https://example.com/apis/v1/a${S}`, `https://example.com/apis/v1/sub/b.yaml${S}`, `a${S}`, `https://example.com/apis/v1/chain${S}0`]),
        "a.yaml": part("$self: https://example.com/apis/v1/a\n"),
        "sub/b.yaml": part(),
        "chain.json": JSON.stringify({ openapi: "3.2.0", $self: "https://example.com/apis/v1/chain", info: { title: "C", version: "1" }, components: { schemas: { S0: { $ref: `sub/c${S}` } } } }),
        "sub/c.yaml": part(),
      }),
      [],
    );
    // Mistakes in a file found this way are reported, and so is a missing part of it
    assert.deepEqual(pairs(await issues({ "api.yaml": main([`https://example.com/apis/v1/a${S}`, "https://example.com/apis/v1/a#/nope"]), "a.yaml": part().replace("string", "strin") })).map(([r]) => r).sort(), ["oas3.2/ref-resolvable", "oas3.2/schema-valid"]);
    // Another host, no such file, and a file that says it is something else: not checked
    const unchecked = await issues({ "api.yaml": main([`https://other.example/apis/v1/a${S}`, `https://example.com/apis/v1/none${S}`, `https://example.com/apis/v1/a${S}`]), "a.yaml": part("$self: https://example.com/other\n") });
    assert.deepEqual(pairs(unchecked), [0, 1, 2].map((i) => ["apiward/remote-ref-unchecked", `/components/schemas/S${i}/$ref`]));
  });

  it("finds security schemes by URI, also in another file", async () => {
    const found = await issues({
      "api.yaml": `${HEAD}paths: {}\nsecurity: [{ "auth.yaml#/components/securitySchemes/k": [] }, { "auth.yaml#/nope": [] }, { "https://elsewhere.example/x#/k": [] }]\n`,
      "auth.yaml": `${HEAD}components: { securitySchemes: { k: { type: http, scheme: basic } } }\n`,
    });
    assert.deepEqual(pairs(found), [["oas3.2/security-schemes-defined", "/security/1/auth.yaml#~1nope"]]);
  });

  it("a custom rule's method filter matches additional methods in any case", async () => {
    const { rules, errors } = compileRules(
      { "acme/x": { message: "found {{property}}", given: { type: "Operation", method: ["copy", "query"] }, then: { field: "tags", function: "truthy" } } },
      { baseUri: "file:///", formats: ["openapi"] },
    );
    assert.deepEqual(errors, []);
    const host = new MemoryHost({ "file:///api.yaml": `${HEAD}paths: { /a: { get: {}, query: {}, additionalOperations: { COPY: {}, MOVE: {} } } }\n` });
    const result = await check([{ id: "t", entry: "file:///api.yaml" }], { host, packs: [openapiPack], rules });
    assert.deepEqual(result.issues.filter((i) => i.ruleId === "acme/x").map((i) => i.location.pointer), ["/paths/~1a/query", "/paths/~1a/additionalOperations/COPY"]);
  });

  it("rejects 3.2 fields in 3.1", async () => {
    const found = await issues({ "api.yaml": `openapi: 3.1.0\ninfo: { title: T, version: 1.0.0 }\npaths: { /a: { query: { responses: { "200": { description: d } } } } }\n` });
    assert.deepEqual(pairs(found), [["oas3.1/schema-valid", "/paths/~1a/query"]]);
  });
});

describe("OpenAPI 3.2: diff", () => {
  const api = (paths: string, more = "", version = "3.2.0") => `openapi: ${version}\ninfo: { title: T, version: 1.0.0 }\npaths:\n${paths}${more}`;
  const ok = "responses: { '200': { description: ok } }";

  it("upgrading the version number alone changes nothing", async () => {
    const paths = `  /a: { get: { ${ok} } }\n`;
    assert.deepEqual(await changes(api(paths, "", "3.1.1"), api(paths)), []);
    assert.deepEqual(await changes(EVERYTHING, EVERYTHING), []);
  });

  it("compares query and additionalOperations", async () => {
    assert.deepEqual(
      await changes(api(`  /a: { query: { ${ok} }, additionalOperations: { COPY: { ${ok} }, MOVE: { ${ok} } } }\n`), api(`  /a: { additionalOperations: { COPY: { parameters: [{ name: to, in: header, required: true, schema: {} }], ${ok} } } }\n`)),
      ["breaking request-parameter-required-added COPY /a header to", "breaking operation-removed MOVE /a", "breaking operation-removed QUERY /a"],
    );
  });

  const response = (type: string, media: string, version = "3.2.0") => api(`  /a: { get: { responses: { "200": { description: ok, content: { ${type}: ${media} } } } } }\n`, "", version);
  const event = (props: string) => `{ type: object, required: [id], properties: { ${props} } }`;

  it("compares itemSchema", async () => {
    assert.deepEqual(await changes(response("text/event-stream", `{ itemSchema: ${event("id: { type: string }")} }`), response("text/event-stream", `{ itemSchema: ${event("id: { type: integer }")} }`)), ["breaking type-changed GET /a response 200 text/event-stream id"]);
  });

  it("moving a stream's schema to itemSchema is not a change, a different item is", async () => {
    const item = event("id: { type: string }");
    for (const before of [item, `{ type: array, items: ${item} }`]) {
      assert.deepEqual(await changes(response("application/jsonl", `{ schema: ${before} }`, "3.1.0"), response("application/jsonl", `{ itemSchema: ${item} }`)), []);
    }
    assert.deepEqual(await changes(response("application/jsonl", `{ schema: ${item} }`, "3.1.0"), response("application/jsonl", `{ itemSchema: ${event("id: { type: integer }")} }`)), ["breaking type-changed GET /a response 200 application/jsonl id"]);
  });

  it("follows shared media types", async () => {
    const shared = (type: string) => response("application/json", '{ $ref: "#/components/mediaTypes/M" }') + `components: { mediaTypes: { M: { schema: ${event(`id: { type: ${type} }`)} } } }\n`;
    assert.deepEqual(await changes(response("application/json", `{ schema: ${event("id: { type: string }")} }`), shared("string")), []);
    assert.deepEqual(await changes(shared("string"), shared("integer")), ["breaking type-changed GET /a response 200 application/json id"]);
  });

  it("a querystring parameter's name doesn't matter, its content does", async () => {
    const qs = (name: string, type: string) => api(`  /a: { get: { parameters: [{ name: ${name}, in: querystring, content: { application/json: { schema: { type: ${type} } } } }], ${ok} } }\n`);
    assert.deepEqual(await changes(qs("a", "object"), qs("b", "object")), []);
    assert.deepEqual(await changes(qs("a", "object"), qs("a", "array")), ["breaking type-changed GET /a querystring a"]);
  });

  describe("query parameters and an equivalent querystring form", () => {
    const op = (params: string) => api(`  /a: { get: { parameters: [${params}], ${ok} } }\n`);
    const query = (name: string, type: string, more = "") => `{ name: ${name}, in: query, schema: ${type}${more} }`;
    const form = (props: string, o: { required?: string; given?: boolean; encoding?: string; more?: string } = {}) =>
      `{ name: q, in: querystring, required: ${o.given ?? false}, content: { application/x-www-form-urlencoded: { schema: { type: object, required: [${o.required ?? ""}], properties: { ${props} }${o.more ?? ""} }${o.encoding ? `, encoding: ${o.encoding}` : ""} } } }`;
    const int = "{ type: integer }";
    const list = "{ type: array, items: { type: string } }";
    const both = async (a: string, b: string) => [await changes(op(a), op(b)), await changes(op(b), op(a))];

    it("are the same", async () => {
      assert.deepEqual(await both(`${query("a", int)}, ${query("b", list)}`, form(`a: ${int}, b: ${list}`)), [[], []]);
      assert.deepEqual(await both(query("a", int, ", required: true"), form(`a: ${int}`, { required: "a", given: true })), [[], []]);
      assert.deepEqual(await both(query("b", list, ", explode: false"), form(`b: ${list}`, { encoding: "{ b: { explode: false } }" })), [[], []]);
    });

    it("show real differences one by one", async () => {
      assert.deepEqual(await changes(op(`${query("a", int)}, ${query("gone", int)}`), op(form(`a: { type: string }, c: ${int}`, { required: "c" }))), [
        "breaking type-changed GET /a query a",
        "breaking request-parameter-required-added GET /a query c",
        "risky request-parameter-removed GET /a query gone",
      ]);
    });

    it("a property required only within an optional form", async () => {
      assert.deepEqual(await changes(op(`${query("a", int)}, ${query("b", int)}`), op(form(`a: ${int}, b: ${int}`, { required: "a" }))), ["breaking request-parameter-became-required GET /a query a"]);
      assert.deepEqual(await changes(op(query("a", int)), op(form(`a: ${int}`, { required: "a" }))), []);
      assert.deepEqual(await changes(op(form(`a: ${int}, b: ${int}`, { required: "a" })), op(`${query("a", int, ", required: true")}, ${query("b", int)}`)), ["breaking request-parameter-became-required GET /a query a"]);
    });

    it("stay a removal when the URL may look different", async () => {
      const object = "{ type: object, properties: { x: { type: string } } }";
      for (const [before, after] of [
        [query("b", list), form(`b: ${list}`, { encoding: "{ b: { explode: false } }" })],
        [query("o", object), form(`o: ${object}`)],
        [query("a", "{}"), form("a: {}")],
        [query("a", int), form(`a: ${int}`, { encoding: "{ a: { contentType: application/json } }" })],
        [query("a", int), form(`a: ${int}`, { more: ", minProperties: 1" })],
        [query("a", int), form(`a: ${int}`, { given: true })],
        [query("a", int), `{ name: q, in: querystring, content: { application/json: { schema: { type: object, properties: { a: ${int} } } } } }`],
      ] as const) {
        assert.ok((await changes(op(before), op(after))).some((c) => c.includes("request-parameter-removed")), after);
      }
    });
  });

  it("a security scheme by name or by URI is the same; adding defaultMapping is not a change", async () => {
    const sec = (name: string) => api(`  /a: { get: { security: [{ "${name}": [] }], ${ok} } }\n`, "components: { securitySchemes: { k: { type: http, scheme: basic } } }\n");
    assert.deepEqual(await changes(sec("k"), sec("#/components/securitySchemes/k")), []);
    const disc = (extra: string) => response("application/json", `{ schema: { type: object, discriminator: { propertyName: k${extra} }, properties: { k: { type: string } } } }`);
    assert.deepEqual(await changes(disc(""), disc(", defaultMapping: X")), []);
    assert.deepEqual(await changes(disc(", defaultMapping: Y"), disc(", defaultMapping: X")), ["risky discriminator-changed GET /a response 200 application/json"]);
  });
});
