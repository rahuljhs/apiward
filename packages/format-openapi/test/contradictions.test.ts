import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { check, MemoryHost } from "@apiward/engine";
import { openapiPack } from "../src/index.ts";

/** Schemas that contradict themselves: what each rule reports, as "severity pointer: message". */
async function found(rule: string, api: object, version = "3.1.0"): Promise<string[]> {
  const head = version === "2.0" ? { swagger: "2.0" } : { openapi: version };
  const host = new MemoryHost({ "mem:///a.json": JSON.stringify({ ...head, info: { title: "A", version: "1" }, paths: {}, ...api }) });
  const { issues } = await check([{ id: "a", entry: "mem:///a.json" }], { host, packs: [openapiPack], recommended: true });
  assert.deepEqual(issues.filter((i) => i.message.includes("crashed")), []);
  return issues.filter((i) => i.ruleId.endsWith(`/${rule}`)).map((i) => `${i.severity} ${i.location.pointer}: ${i.message}`);
}
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });

describe("default-valid", () => {
  const at = (schema: object, version?: string) => found("default-valid", { components: { schemas: { A: schema } } }, version);

  it("reports a default that its schema doesn't allow, once", async () => {
    assert.deepEqual(await at({ type: "integer", maximum: 50, default: 100 }), ["warn /components/schemas/A/default: Default doesn't match its schema: must be <= 50 (got 100)"]);
    assert.deepEqual(await at({ type: "string", enum: ["true", "false"], default: true }, "3.0.3"), ["warn /components/schemas/A/default: Default doesn't match its schema: must be string (got boolean)"]);
    assert.deepEqual((await at({ type: "array", items: { type: "string" }, default: ["a", 1] })).map((m) => m.split(":")[0]), ["warn /components/schemas/A/default/1"]);
    assert.equal((await found("default-valid", { components: { schemas: { A: { allOf: [ref("B")], default: 1 }, B: { type: "string" } } } })).length, 1);
  });
  it("takes one that it allows", async () => {
    for (const schema of [{ type: "integer", default: 5 }, { default: "a" }, { type: "object", required: ["a"], default: {} }, { properties: { default: { type: "string" } } }]) assert.deepEqual(await at(schema), [], JSON.stringify(schema));
    assert.deepEqual(await at({ type: "string", nullable: true, default: null }, "3.0.3"), []);
  });
  it("looks at parameters and headers of Swagger 2.0", async () => {
    const parameters = [{ name: "a", in: "query", required: true, type: "integer", default: "x" }, { name: "b", in: "query", type: "array", items: { type: "string", enum: ["a"], default: "b" } }, { name: "c", in: "query", type: "string", default: "c" }];
    const api = { paths: { "/a": { get: { parameters, responses: { 200: { description: "", headers: { "X-A": { type: "integer", default: "x" } } } } } } } };
    assert.deepEqual((await found("default-valid", api, "2.0")).map((m) => m.split(": ")[0]), ["warn /paths/~1a/get/parameters/0/default", "warn /paths/~1a/get/parameters/1/items/default", "warn /paths/~1a/get/responses/200/headers/X-A/default"]);
  });
});

describe("apiward/schema-satisfiable", () => {
  const at = async (schema: object, version?: string) => (await found("schema-satisfiable", { components: { schemas: { A: schema } } }, version)).map((m) => m.replace(/^warn .*?: /, ""));

  it("reports limits that leave nothing", async () => {
    const cases: [object, string, string?][] = [
      [{ type: "integer", minimum: 10, maximum: 5 }, "No number is allowed here: minimum (10) is above maximum (5)"],
      [{ minLength: 8, maxLength: 4 }, "No text is allowed here: minLength (8) is above maxLength (4)"],
      [{ type: ["array", "null"], minItems: 2, maxItems: 1 }, "No list is allowed here: minItems (2) is above maxItems (1)"],
      [{ type: "object", minProperties: 2, maxProperties: 1 }, "No object is allowed here: minProperties (2) is above maxProperties (1)"],
      [{ exclusiveMinimum: 5, maximum: 5 }, "No number is allowed here: exclusiveMinimum and maximum are both 5, which is itself not allowed"],
      [{ minimum: 0, exclusiveMinimum: 7, maximum: 5 }, "No number is allowed here: exclusiveMinimum (7) is above maximum (5)"],
      [{ type: "number", minimum: 5, maximum: 5, exclusiveMinimum: true }, "No number is allowed here: minimum and maximum are both 5, which is itself not allowed", "3.0.3"],
    ];
    for (const [schema, message, version] of cases) assert.deepEqual(await at(schema, version), [message], JSON.stringify(schema));
  });
  it("reports an enum or a const that the type doesn't allow", async () => {
    assert.deepEqual(await at({ type: "string", enum: [1, 2] }), ["No value is allowed here: enum has none that is string"]);
    assert.deepEqual(await at({ type: ["string", "null"], const: 5 }), ["No value is allowed here: const isn't string or null"]);
  });
  it("takes what leaves something", async () => {
    for (const schema of [{ minimum: 5, maximum: 5 }, { type: "string", minimum: 10, maximum: 5 }, { type: "string", enum: ["a", 1] }, { enum: [1, "a"] }, { type: "integer", enum: [1.0] }, { type: "number", enum: [1] }, { enum: [] }]) assert.deepEqual(await at(schema), [], JSON.stringify(schema));
    assert.deepEqual(await at({ type: "string", nullable: true, enum: [null] }, "3.0.3"), []);
  });
  it("looks at the parameters of Swagger 2.0", async () => {
    const parameters = [{ name: "a", in: "query", type: "integer", minimum: 5, maximum: 1 }, { name: "f", in: "formData", type: "file" }];
    assert.equal((await found("schema-satisfiable", { paths: { "/a": { get: { parameters, responses: {} } } } }, "2.0")).length, 1);
  });
});

describe("apiward/enum-values-valid", () => {
  const at = async (schema: object, version?: string) => (await found("enum-values-valid", { components: { schemas: { A: schema } } }, version)).map((m) => m.replace("info /components/schemas/A/enum/", ""));

  it("reports single values that do nothing", async () => {
    assert.deepEqual(await at({ type: "string", enum: ["OPEN", "DONE", "DONE"] }), ['2: "DONE" is in the enum more than once']);
    assert.deepEqual(await at({ type: "string", enum: ["OPEN", 5, 6] }), ["1: 5 is in the enum, but isn't string (and 1 more)"]);
    assert.deepEqual(await at({ type: "string", enum: ["OPEN", null] }, "3.0.3"), ["1: null is in the enum, but isn't string"]);
    assert.deepEqual(await at({ enum: [{ a: 1 }, { a: 1 }] }), ["1: an object is in the enum more than once"]);
  });
  it("takes null where it is allowed, and values that only look the same", async () => {
    assert.deepEqual(await at({ type: "string", nullable: true, enum: ["OPEN", null] }, "3.0.3"), []);
    assert.deepEqual(await at({ type: ["string", "null"], enum: ["OPEN", null] }), []);
    assert.deepEqual(await at({ enum: ["1", 1, true, "true"] }), []);
    assert.deepEqual(await at({ type: "string", enum: [1, 2] }), [], "schema-satisfiable reports it");
  });
  it("leaves repeated values of Swagger 2.0 to schema-valid", async () => {
    const api = { definitions: { A: { type: "string", enum: ["a", "a"] } } };
    assert.deepEqual([(await found("enum-values-valid", api, "2.0")).length, (await found("schema-valid", api, "2.0")).length], [0, 1]);
  });
});
