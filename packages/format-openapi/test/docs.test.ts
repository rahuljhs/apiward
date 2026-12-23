import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MemoryHost, type ApiDocs } from "@apiward/engine";
import { openapiPack } from "../src/index.ts";

async function docs(spec: object, more: Record<string, object> = {}): Promise<ApiDocs> {
  const uri = "file:///api.json";
  const graph = await openapiPack.assemble(uri, new MemoryHost({ [uri]: JSON.stringify(spec), ...Object.fromEntries(Object.entries(more).map(([k, v]) => [`file:///${k}`, JSON.stringify(v)])) }));
  return (openapiPack.docs as NonNullable<typeof openapiPack.docs>)(graph, openapiPack.version(graph) as string);
}
const info = { title: "Shop", version: "1" };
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

  it("puts allOf together, and names choices and nulls", async () => {
    const s = await shown({ $ref: "#/components/schemas/Dog" }, { Pet: pet, Dog: { allOf: [{ $ref: "#/components/schemas/Pet" }, { properties: { size: { enum: ["s", "l"] } }, required: ["size"] }] } });
    assert.equal(s?.type, "Dog");
    assert.deepEqual(s?.properties?.map((p) => [p.name, p.required]), [["id", true], ["name", false], ["size", true]]);
    assert.deepEqual(s?.properties?.[2]?.schema.values, ['"s"', '"l"']);
    const choice = await shown({ oneOf: [{ $ref: "#/components/schemas/Pet" }, { type: "string" }, { type: "null" }] }, { Pet: pet });
    assert.deepEqual([choice?.type, choice?.variants?.how, choice?.variants?.list.map((v) => v.type)], ["one of several or null", "One of", ["Pet", "string"]]);
    assert.equal((await shown({ type: "array", items: { type: "array", items: { type: "string", nullable: true } } }, {}, "3.0.3"))?.type, "array of array of string or null");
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
    const start = performance.now();
    const s = await shown({ $ref: "#/components/schemas/S0" }, schemas);
    assert.ok(performance.now() - start < 5000, `${performance.now() - start} ms`);
    assert.ok(JSON.stringify(s).length < 5_000_000, String(JSON.stringify(s).length));
    let deep: object = { type: "string" };
    for (let i = 0; i < 900; i++) deep = { type: "array", items: deep };
    assert.match((await shown(deep))?.type ?? "", /^array of array/);
  });
});
