import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MemoryHost, toolsChangeText } from "@apiward/engine";
import { openapiPack } from "../src/index.ts";

async function sizes(api: object, files: Record<string, object> = {}) {
  const all = { "a.json": { openapi: "3.1.0", info: { title: "A", version: "1" }, ...api }, ...files };
  const graph = await openapiPack.assemble("mem:///a.json", new MemoryHost(Object.fromEntries(Object.entries(all).map(([k, v]) => [`mem:///${k}`, JSON.stringify(v)]))));
  return openapiPack.tools?.(graph, openapiPack.version(graph) ?? "");
}
const tool = (name: string, description: string, inputSchema: object) => JSON.stringify({ name, description, inputSchema }).length;
const object = (properties: object, more: object = {}) => ({ type: "object", properties, ...more });
const TEXT = { type: "string" };

describe("the size of an API as tools", () => {
  it("is that of the JSON", async () => {
    const Order = object({ note: { type: "string", description: 'Say "please"\n' }, next: { $ref: "#/components/schemas/Order" }, kind: { enum: ["a", null, 1.5, true] } }, { example: { note: "x" }, "x-a": 1 });
    const Id = { name: "id", in: "path", required: true, description: "Its number", schema: { type: "integer", description: "Not this one" } };
    const api = {
      paths: {
        "/orders/{id}": {
          parameters: [{ $ref: "#/components/parameters/Id" }, { name: "lang", in: "query", schema: TEXT }],
          put: {
            operationId: "putOrder", summary: "Change it", description: "All of it – now",
            parameters: [{ name: "lang", in: "query", schema: { type: "string", enum: ["de"] } }, { name: "X-Key", in: "header", description: "A key" }, { name: "s", in: "cookie", schema: TEXT }, { name: "Authorization", in: "header", schema: TEXT }],
            requestBody: { required: true, content: { "text/plain": { schema: TEXT }, "application/json": { schema: { $ref: "#/components/schemas/Order" } } } },
            responses: { 200: { description: "Not counted" } },
          },
          get: { responses: {} },
        },
      },
      components: { parameters: { Id }, schemas: { Order } },
    };
    const id = { type: "integer", description: "Its number" };
    const { example: _e, "x-a": _x, ...schema } = Order as Record<string, unknown>;
    const order = JSON.parse(JSON.stringify(schema).replace("#/components/schemas/Order", "#/$defs/Order"));
    const put = tool("putOrder", "Change it\n\nAll of it – now", object({ lang: { type: "string", enum: ["de"] }, "X-Key": { description: "A key" }, id, body: { $ref: "#/$defs/Order" } }, { required: ["id", "body"], $defs: { Order: order } }));
    const get = tool("GET /orders/{id}", "", object({ id, lang: TEXT }, { required: ["id"] }));
    assert.deepEqual(await sizes(api), { characters: put + get, tools: [{ name: "putOrder", operation: "PUT /orders/{id}", characters: put }, { name: "GET /orders/{id}", operation: "GET /orders/{id}", characters: get }] });
  });
  it("counts a shared schema once in each tool, also from another file", async () => {
    const body = { requestBody: { content: { "application/json": { schema: object({ a: { $ref: "b.json#/B" }, b: { $ref: "b.json#/B" } }) } } }, responses: {} };
    const B = object({ long: { description: "x".repeat(500) } });
    const found = await sizes({ paths: { "/a": { post: body }, "/b": { post: body } } }, { "b.json": { B } });
    const one = tool("POST /a", "", object({ body: object({ a: { $ref: "#/$defs/B" }, b: { $ref: "#/$defs/B" } }) }, { $defs: { B } }));
    assert.deepEqual(found?.tools.map((t) => t.characters), [one, one]);
  });
  it("leaves out readOnly properties, as requests shouldn't have them", async () => {
    const put = (Thing: object, openapi = "3.1.0") => sizes({ openapi, paths: { "/a": { put: { requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/Thing" } } } }, responses: {} } } }, components: { schemas: { Thing, Id: { type: "string", readOnly: true, description: "By the server" }, Plain: TEXT } } });
    const size = async (...args: Parameters<typeof put>) => (await put(...args))?.characters;
    const plain = await size(object({ name: TEXT }, { required: ["name"] }));
    const made = { type: "string", readOnly: true, description: "When the server made it" };
    assert.equal(await size(object({ name: TEXT, made, id: { $ref: "#/components/schemas/Id" } }, { required: ["id", "name", "made"] })), plain);
    assert.equal(await size(object({ made }, { required: ["made"] })), await size(object({})));
    // One that is called readOnly, one that isn't, and one next to a reference, which doesn't count before OpenAPI 3.1
    assert.equal(await size(object({ readOnly: TEXT })), await size(object({ writeOnl: TEXT })));
    assert.equal(await size(object({ made: { ...made, readOnly: false } })), (await size(object({ made: { ...made, readOnly: null } })) ?? 0) + 1);
    const beside = object({ p: { $ref: "#/components/schemas/Plain", readOnly: true } });
    assert.equal(await size(beside), await size(object({})));
    assert.equal(await size(beside, "3.0.3"), await size(object({ p: { $ref: "#/components/schemas/Plain" } }), "3.0.3"));
  });
  it("reads Swagger 2.0, and ignores what is next to a reference before OpenAPI 3.1", async () => {
    const parameters = [{ name: "a", in: "query", type: "string", description: "A", required: true }, { name: "b", in: "body", schema: { $ref: "#/definitions/B", description: "Not this one" } }, { name: "f", in: "formData", type: "string" }];
    const found = await sizes({ openapi: undefined, swagger: "2.0", paths: { "/a": { post: { operationId: "x", parameters, responses: {} } } }, definitions: { B: TEXT } });
    assert.equal(found?.characters, tool("x", "", object({ a: { type: "string", description: "A" }, body: { $ref: "#/$defs/B" }, f: TEXT }, { required: ["a"], $defs: { B: TEXT } })));
  });
  it("copes with an API without operations, and with references that lead nowhere", async () => {
    assert.deepEqual(await sizes({ paths: {} }), { characters: 0, tools: [] });
    assert.deepEqual(await sizes({}), { characters: 0, tools: [] });
    const lost = await sizes({ paths: { "/a": { get: { parameters: [{ $ref: "#/nowhere" }, { name: "q", in: "query", schema: { $ref: "#/nowhere" } }], responses: {} } } } });
    assert.deepEqual([lost?.tools.length, lost?.missing], [1, 2]);
  });
  it("tells a change in words", () => {
    const text = (a: number, b: number, c = 2, d = 2) => toolsChangeText({ before: { characters: a, operations: c }, after: { characters: b, operations: d } });
    assert.equal(text(12_345, 13_900, 9, 11), "9 → 11 operations, 12,345 → 13,900 characters (+13%)");
    assert.equal(text(1000, 999), "2 operations, 1,000 → 999 characters (less than 1%)");
    assert.equal(text(0, 50, 0, 1), "0 → 1 operation, 0 → 50 characters");
    assert.equal(text(5, 5), undefined);
    assert.equal(toolsChangeText({ after: { characters: 1, operations: 1 } }), "too large to measure");
  });
});
