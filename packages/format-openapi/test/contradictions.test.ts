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
const json = (schema: object) => ({ content: { "application/json": { schema } } });
const response = (schema: object, components: object = {}) => ({ paths: { "/a": { get: { responses: { 200: { description: "", ...json(schema) } } } } }, components: { schemas: components } });
const request = (schema: object, components: object = {}) => ({ paths: { "/a": { post: { requestBody: json(schema), responses: {} } } }, components: { schemas: components } });
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const needs = (...required: string[]) => ({ type: "object", required });
const has = (...names: string[]) => ({ properties: Object.fromEntries(names.map((n) => [n, { type: "string" }])) });

describe("apiward/required-property-described", () => {
  const RULES = ["required-property-described", "returned-property-described"] as const;
  const names = async (api: object, version?: string) => (await Promise.all(RULES.map((r) => found(r, api, version)))).flat().map((m) => m.replace(/^(\w+) .*?: "(.*?)".*$/, "$1 $2"));
  const inBoth = async (schema: object, components?: object) => [await names(request(schema, components)), await names(response(schema, components))];

  it("reports a name that no property has, more strictly in requests", async () => {
    const page = { ...needs("items", "next_cursor"), ...has("items") };
    assert.deepEqual(await found(RULES[0], request(page)), ['warn /paths/~1a/post/requestBody/content/application~1json/schema/required/1: "next_cursor" is required, but no property describes it']);
    assert.deepEqual(await found(RULES[1], response(page)), ['info /paths/~1a/get/responses/200/content/application~1json/schema/required/1: "next_cursor" is required, but no property describes it']);
    for (const version of ["3.0.3", "3.2.0"]) assert.deepEqual(await names(response(page), version), ["info next_cursor"]);
    assert.deepEqual(await names({ paths: { "/a": { post: { parameters: [{ name: "b", in: "body", schema: page }], responses: { 200: { description: "", schema: page } } } } } }, "2.0"), ["warn next_cursor", "info next_cursor"]);
  });
  it("reports a schema that requests and responses share once", async () => {
    const both = { paths: { "/a": { post: { requestBody: json(ref("A")), responses: { 200: { description: "", ...json(ref("A")) } } } } }, components: { schemas: { A: needs("x") } } };
    assert.deepEqual(await names(both), ["warn x"]);
  });
  it("turns it around for webhooks and callbacks", async () => {
    const hook = { post: { requestBody: json(needs("sent")), responses: { 200: { description: "", ...json(needs("answered")) } } } };
    assert.deepEqual(await names({ webhooks: { a: hook } }), ["warn answered", "info sent"]);
    assert.deepEqual(await names({ paths: { "/a": { post: { responses: {}, callbacks: { done: { "{$request.body#/url}": hook } } } } } }), ["warn answered", "info sent"]);
  });
  it("goes by where a component is used, whatever comes first", async () => {
    const hook = { a: { post: { requestBody: { $ref: "#/components/requestBodies/H" } } } };
    const components = { requestBodies: { H: json(needs("sent")) } };
    for (const api of [{ components, webhooks: hook }, { webhooks: hook, components }]) assert.deepEqual(await names(api), ["info sent"]);
    assert.deepEqual(await names({ components, webhooks: hook, paths: { "/b": { post: { requestBody: { $ref: "#/components/requestBodies/H" }, responses: {} } } } }), ["warn sent"]);
  });
  it("looks inside where a part can't be read, or has very many variants", async () => {
    const child = { properties: { child: needs("x") }, required: ["y"] };
    assert.deepEqual(await names(request({ ...child, allOf: [{ $ref: "https://example.com/a.json" }] })), ["warn x"]);
    assert.deepEqual(await names(request({ ...child, oneOf: Array.from({ length: 300 }, (_, i) => has(`a${i}`)) })), ["warn x", "warn y"]);
  });
  it("looks into properties, lists and maps", async () => {
    for (const schema of [{ properties: { a: needs("x") } }, { type: "array", items: needs("x") }, { type: "object", additionalProperties: needs("x") }, { properties: { a: { type: "array", items: { anyOf: [needs("x"), { type: "null" }] } } } }]) assert.deepEqual(await inBoth(schema), [["warn x"], ["info x"]], JSON.stringify(schema));
  });
  it("puts allOf, oneOf and anyOf together first", async () => {
    for (const schema of [
      { allOf: [has("x"), needs("x")] },
      { ...has("x"), allOf: [needs("x")] },
      { ...needs("x"), allOf: [ref("X")] },
      { ...needs("x"), allOf: [{ allOf: [ref("X")] }] },
      { ...has("x", "y"), anyOf: [needs("x"), needs("y")] },
      { ...needs("x"), oneOf: [ref("X"), has("x", "y")] },
      { oneOf: [has("x")], anyOf: [needs("x")] },
      { ...needs("x"), if: has("x"), then: needs("x") },
      ref("Beside"),
      ref("ToBeside"),
      { ...ref("X"), required: ["x"] },
      { allOf: [{ properties: { a: ref("X") } }, { properties: { a: needs("x") } }] },
      { allOf: [{ items: ref("X") }, { items: needs("x") }] },
    ]) assert.deepEqual(await inBoth(schema, { X: has("x"), Need: needs("x"), Beside: { ...ref("Need"), ...has("x") }, ToBeside: ref("Beside") }), [[], []], JSON.stringify(schema));
    assert.deepEqual(await names(response({ allOf: [has("x"), needs("x", "y")] })), ["info y"]);
    assert.deepEqual(await names(response({ oneOf: [has("x"), needs("x")] })), ["info x"], "each has to describe its own");
    assert.deepEqual(await names(response(ref("A"), { A: ref("B"), B: { ...ref("X"), required: ["gone"] }, X: has("x") })), ["info gone"], "what is next to a second $ref");
    // Before 3.1, nothing next to a $ref counts
    assert.deepEqual(await names(response({ ...ref("X"), required: ["y"] }, { X: has("x") }), "3.0.3"), []);
  });
  it("says in which schema a part is missing something", async () => {
    const components = { Base: needs("kind"), Cat: { allOf: [ref("Base"), has("kind")] }, Dog: { allOf: [ref("Base"), has("bark")] } };
    assert.deepEqual(await found(RULES[1], response({ oneOf: [ref("Cat"), ref("Dog")] }, components)), ['info /components/schemas/Base/required/0: "kind" is required, but no property describes it (in "Dog")']);
    assert.deepEqual(await names(response(ref("Cat"), components)), [], "Base and Dog aren't used by themselves");
  });
  it("leaves clear typos to likely-typo, unless that is off", async () => {
    const api = request({ ...needs("details"), ...has("detail") });
    const with_ = async (typos: "warn" | "off") => {
      const host = new MemoryHost({ "mem:///a.json": JSON.stringify({ openapi: "3.1.0", info: { title: "A", version: "1" }, ...api }) });
      const { issues } = await check([{ id: "a", entry: "mem:///a.json" }], { host, packs: [openapiPack], recommended: true, overrides: new Map([["apiward/likely-typo", typos]]) });
      return issues.filter((i) => i.message.includes("details")).map((i) => `${i.ruleId}: ${i.message}`);
    };
    assert.deepEqual(await with_("warn"), ['apiward/likely-typo: "details" is required, but there is no property with this name; did you mean "detail"?']);
    assert.deepEqual(await with_("off"), ['apiward/required-property-described: "details" is required, but no property describes it; did you mean "detail"?']);
  });
  it("leaves out extensions of responses and callbacks, and not headers", async () => {
    const answer = { description: "", ...json(needs("x")) };
    const post = (more: object) => ({ paths: { "/a": { post: { responses: {}, ...more } } } });
    assert.deepEqual(await names(post({ responses: { "x-old": answer }, callbacks: { "x-old": { "{$request.body#/url}": { post: { requestBody: json(needs("x")), responses: {} } } } } })), []);
    assert.deepEqual(await names(post({ responses: { 200: { description: "", headers: { "X-A": json(needs("x")) } } } })), ["info x"]);
  });
  it("leaves out names that something else describes, and what isn't about values", async () => {
    for (const schema of [
      { ...needs("x"), additionalProperties: { type: "string" } },
      { ...needs("x"), patternProperties: { "^x": {} } },
      { ...needs("x"), allOf: [{ $ref: "https://example.com/a.json" }] },
      { ...has("x"), not: needs("y") },
      { ...has("x"), if: needs("y"), then: needs("x") },
      { "x-old": needs("x") },
      { type: "string", required: ["x"] },
      { $ref: "#/components/schemas/A" },
    ]) assert.deepEqual(await inBoth(schema, { A: ref("B"), B: ref("A") }), [[], []], JSON.stringify(schema));
    assert.deepEqual(await names({ components: { schemas: { Unused: needs("x") } } }), []);
    for (const more of [true, false, {}]) assert.deepEqual(await names(response({ ...needs("x"), additionalProperties: more })), ["info x"]);
  });
});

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
    for (const type of ["array", "string", "integer"]) assert.equal((await at({ type, default: {} })).length, 1, `{} isn't ${type}`);
    assert.deepEqual(await at({ anyOf: [{ type: "string" }, needs("a")], default: {} }), []);
    const parts = { type: "object", required: ["id", "name"], properties: { id: { type: "string", readOnly: true }, name: { type: "string" } } };
    assert.deepEqual(await found("default-valid", request({ ...parts, default: { name: "x" } })), []);
    assert.equal((await at({ ...parts, default: { id: "x" } })).length, 1);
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
  it("tells very large numbers apart", async () => {
    const host = new MemoryHost({ "mem:///a.json": '{ "openapi": "3.1.0", "info": { "title": "A", "version": "1" }, "components": { "schemas": { "A": { "enum": [9007199254740992, 9007199254740993, [9007199254740993], [9007199254740992], 9007199254740993] } } } }' });
    const { issues } = await check([{ id: "a", entry: "mem:///a.json" }], { host, packs: [openapiPack], recommended: true });
    assert.deepEqual(issues.filter((i) => i.ruleId.endsWith("/enum-values-valid")).map((i) => i.location.pointer), ["/components/schemas/A/enum/4"]);
  });

  const at = async (schema: object, version?: string) => (await found("enum-values-valid", { components: { schemas: { A: schema } } }, version)).map((m) => m.replace("info /components/schemas/A/enum/", ""));

  it("reports single values that do nothing", async () => {
    assert.deepEqual(await at({ type: "string", enum: ["OPEN", "DONE", "DONE"] }), ['2: "DONE" is in the enum more than once']);
    assert.deepEqual(await at({ type: "string", enum: ["OPEN", 5, 6] }), ["1: 5 is in the enum, but isn't string (and 1 more)"]);
    assert.deepEqual(await at({ type: "string", enum: ["OPEN", null] }, "3.0.3"), ["1: null is in the enum, but isn't string"]);
    assert.deepEqual(await at({ type: "string", nullable: true, enum: ["OPEN", null] }), ["1: null is in the enum, but isn't string"], "nullable does nothing from 3.1 on");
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
