import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { check, HostError, type Host } from "../src/index.ts";
import { compileRules } from "../src/custom/index.ts";
import { openapiPack } from "../../format-openapi/src/index.ts";

async function run(files: Record<string, unknown>, rule: Record<string, unknown>): Promise<string[]> {
  const host: Host = {
    async readText(uri) {
      const f = files[uri.replace("mem:///", "")];
      if (f === undefined) throw new HostError("not-found", uri);
      return typeof f === "string" ? f : JSON.stringify(f);
    },
  };
  const { rules, errors } = compileRules({ "t/r": { message: "{{error}}", ...rule } }, { baseUri: "mem:///", formats: ["openapi"] });
  assert.deepEqual(errors, []);
  const res = await check([{ id: "a", entry: "mem:///api.json" }], { host, packs: [openapiPack], rules });
  return res.issues.filter((i) => i.ruleId === "t/r").map((i) => `${i.location.uri.replace("mem:///", "")}#${i.location.pointer}`).sort();
}

const base = { openapi: "3.1.0", info: { title: "T", version: "1" } };
const split = {
  "api.json": {
    ...base,
    paths: { "/a": { $ref: "a.json" }, "/b": { get: { responses: { "400": { $ref: "#/components/responses/Bad" }, "404": { $ref: "#/components/responses/Bad" } } } } },
    components: { responses: { Bad: { description: "bad" } }, schemas: { Node: { type: "object", properties: { next: { $ref: "#/components/schemas/Node" }, v: { type: "string" } } } } },
  },
  "a.json": { get: { responses: { "200": { description: "ok" } } } },
};

describe("custom rules see through $ref", () => {
  it("into other files", async () => {
    assert.deepEqual(await run(split, { given: "$.paths[*].get", then: { field: "summary", function: "truthy" } }), ["a.json#/get", "api.json#/paths/~1b/get"]);
  });
  it("reporting a shared component once", async () => {
    assert.deepEqual(await run(split, { given: "$.paths[*][*].responses[?key(@) >= '400']", then: { field: "content", function: "truthy" } }), ["api.json#/components/responses/Bad"]);
  });
  it("not with resolved: false", async () => {
    assert.deepEqual(await run(split, { resolved: false, given: "$.paths[*].get", then: { field: "summary", function: "truthy" } }), ["api.json#/paths/~1b/get"]);
    assert.equal((await run(split, { resolved: false, given: "$..['$ref']", then: { function: "undefined" } })).length, 4);
  });
  it("and still finds the references themselves by name", async () => {
    // The same with and without following them: a rule can be about where they lead
    for (const given of ["$..['$ref']", "$..['$ref','nothing']"]) assert.equal((await run(split, { given, then: { function: "undefined" } })).length, 4, given);
    assert.deepEqual(await run(split, { given: "$.paths[?@..['$ref']]", then: { function: "undefined" } }), await run(split, { given: "$.paths[?@['$ref'] || @.*.*.*['$ref']]", then: { function: "undefined" } }));
  });
  it("taking the first of a name that is there twice", async () => {
    const twice = { "api.json": '{"openapi":"3.0.3","info":{"title":"a","version":"1","x":{"n":1,"n":2}},"paths":{}}' };
    // Two at the same place would be one finding, so this counts them
    for (const given of ["$.info[?count(@..n) == 1]", "$.info[?count(@.n) == 1]"]) assert.equal((await run(twice, { given, then: { function: "undefined" } })).length, 1, given);
  });
  it("and end on recursive schemas", async () => {
    assert.deepEqual(await run(split, { given: "$..[?@.type == 'string']", then: { function: "undefined" } }), ["api.json#/components/schemas/Node/properties/v"]);
    const schema = { type: "object", additionalProperties: { $ref: "#" } };
    assert.equal((await run(split, { given: "$.components.schemas.Node", then: { function: "schema", schema } })).length, 1); // "type" is a string
  });
  it("in schema checks, reporting inside the target", async () => {
    const schema = { properties: { responses: { additionalProperties: { required: ["content"] } } } };
    assert.deepEqual(await run(split, { given: "$.paths['/b'].get", then: { function: "schema", schema } }), ["api.json#/components/responses/Bad"]);
  });
  it("and skip plain values that have no fields", async () => {
    const files = { "api.json": { ...base, paths: { "/a": { summary: "text", get: { summary: "s", responses: {} } } } } };
    assert.deepEqual(await run(files, { given: "$.paths[*][*]", then: { field: "summary", function: "truthy" } }), []);
  });
  it("key() and type() in filters", async () => {
    assert.deepEqual(await run(split, { given: "$.paths[?match(key(@), '/b')]", then: { function: "undefined" } }), ["api.json#/paths/~1b"]);
    assert.deepEqual(await run(split, { given: "$.info[?type(@) == 'string' && key(@) != 'title']", then: { function: "undefined" } }), ["api.json#/info/version"]);
  });
});
