import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { check, MemoryHost } from "@apiward/engine";
import { openapiPack } from "../src/index.ts";
import { unportable } from "../src/rules/patterns.ts";
import { cpuTime } from "../../engine/test/cpu-time.ts";

const BAD = "^([0-9]+$";
/** What rules say about an API, as "rule pointer: message". */
async function found(api: object, only: RegExp, options: { recommended?: boolean; optional?: string[] } = {}): Promise<string[]> {
  const host = new MemoryHost({ "mem:///a.json": JSON.stringify(api) });
  const result = await check([{ id: "a", entry: "mem:///a.json" }], { host, packs: [openapiPack], ...options });
  return result.issues.filter((i) => only.test(i.ruleId)).map((i) => `${i.ruleId} ${i.location.pointer}: ${i.message}`);
}
const three = (version: string, schema: object) => ({ openapi: version, info: { title: "A", version: "1" }, paths: {}, components: { schemas: { New: schema } } });

describe("patterns that aren't regular expressions", () => {
  const all = /pattern-valid|examples-valid|crashed/;

  it("are found with and without an example, which isn't blamed", async () => {
    for (const [version, prefix] of [["3.0.3", "oas3.0"], ["3.1.0", "oas3.1"], ["3.2.0", "oas3.2"]] as const) {
      for (const more of [{}, { example: "12" }]) {
        assert.deepEqual(await found(three(version, { type: "object", properties: { code: { type: "string", pattern: BAD, ...more } } }), all), [
          `${prefix}/pattern-valid /components/schemas/New/properties/code/pattern: pattern isn't a valid regular expression: Unterminated group`,
        ]);
      }
    }
  });

  it("don't keep the rest of the schema from being checked", async () => {
    const issues = await found(three("3.1.0", { type: "string", pattern: BAD, maxLength: 1, example: "12" }), all);
    assert.equal(issues.length, 2);
    assert.match(issues.join("\n"), /examples-valid .*at most 1 characters/);
  });

  it("are found in patternProperties, whose properties are then all allowed", async () => {
    const schema = { type: "object", patternProperties: { "x(": { type: "string" } }, additionalProperties: false, example: { a: 1 } };
    assert.deepEqual(await found(three("3.1.0", schema), all), ["oas3.1/pattern-valid /components/schemas/New/patternProperties/x(: pattern isn't a valid regular expression: Unterminated group"]);
  });

  it("are found where Swagger 2.0 has them", async () => {
    const s = { type: "string", pattern: BAD };
    const api = { swagger: "2.0", info: { title: "A", version: "1" }, definitions: { D: s }, paths: { "/a": { get: { parameters: [{ name: "q", in: "query", ...s }, { name: "l", in: "query", type: "array", items: s }], responses: { 200: { description: "OK", headers: { H: s } } } } } } };
    assert.deepEqual((await found(api, all)).map((i) => i.split(": ")[0]).sort(), [
      "swagger2/pattern-valid /definitions/D/pattern",
      "swagger2/pattern-valid /paths/~1a/get/parameters/0/pattern",
      "swagger2/pattern-valid /paths/~1a/get/parameters/1/items/pattern",
      "swagger2/pattern-valid /paths/~1a/get/responses/200/headers/H/pattern",
    ]);
  });

  it("aren't a problem when they are fine, or are no patterns", async () => {
    const fine = { type: "object", properties: { pattern: { type: "string" }, code: { type: "string", pattern: "^\\Z\\-[a-z]{2}$" } }, example: { pattern: "(" }, "x-more": { pattern: "(" } };
    assert.deepEqual(await found(three("3.1.0", fine), all), []);
  });
});

describe("patterns that not every language has", () => {
  it("are recognised", () => {
    for (const [pattern, what] of [
      ["^(?!0+$)[0-9]{1,5}$", "a lookahead"], ["a(?=b)", "a lookahead"], ["(?<=a)b", "a lookbehind"], ["(?<!a)b", "a lookbehind"], ["(a)\\1", "a back reference"], ["(?<n>a)\\k<n>", "a back reference"], ["[(](?=a)", "a lookahead"], ["\\\\(?!a)", "a lookahead"],
      ["^[a-z]+$", undefined], ["(?:a|b)", undefined], ["(?<name>a)", undefined], ["[(?=]", undefined], ["\\(?=a", undefined], ["[\\]\\1(?!]", undefined], ["\\\\1", undefined], ["\\d{1,2}\\0", undefined], ["(", undefined], ["\\", undefined], ["(?", undefined],
    ] as const) assert.equal(unportable(pattern), what, pattern);
  });

  it("are a recommendation, once for each", async () => {
    const only = /pattern/;
    const api = three("3.1.0", { type: "object", properties: { a: { type: "string", pattern: "^(?!0+$)[0-9]+$" }, b: { type: "string", pattern: "(?!a" } } });
    assert.deepEqual(await found(api, only, { recommended: true }), [
      "apiward/pattern-portable /components/schemas/New/properties/a/pattern: pattern uses a lookahead, which not every language has",
      "oas3.1/pattern-valid /components/schemas/New/properties/b/pattern: pattern isn't a valid regular expression: Unterminated group",
    ]);
    assert.deepEqual((await found(api, only)).length, 1);
  });

  it("are read in linear time", () => {
    const start = cpuTime();
    for (const part of ["(", "[", "\\", "(?", "(?<", "\\k", "[]"]) unportable(part.repeat(500_000));
    assert.ok(cpuTime() - start < 1000);
  });
});

describe("apiward:agents", () => {
  const op = (operationId?: string) => ({ ...(operationId !== undefined ? { operationId } : {}), responses: { 200: { description: "OK" } } });
  const names = async (more: object, optional = ["agents"]) => (await found({ ...three("3.1.0", {}), ...more }, /^agents\/operation-id/, { optional })).map((i) => i.replace("agents/operation-id-is-tool-name ", ""));

  it("finds operationIds that can't be the name of a tool, if it is asked to", async () => {
    const paths = { "/a": { get: op("things.add one/now"), post: op("add_Thing-2"), put: op("a".repeat(64)), patch: op("a".repeat(65)), delete: op() } };
    assert.deepEqual(await names({ paths }), [
      "/paths/~1a/get/operationId: operationId \"things.add one/now\" can't be the name of a tool: it has other characters than letters, digits, '_' and '-'",
      `/paths/~1a/patch/operationId: operationId "${"a".repeat(65)}" can't be the name of a tool: it has 65 characters, and 64 is a common limit`,
    ]);
    assert.deepEqual(await names({ paths }, []), []);
  });

  it("leaves out what the API calls itself", async () => {
    const callbacks = { done: { "{$request.body#/url}": { post: op("a.b") } } };
    assert.deepEqual(await names({ webhooks: { new: { post: op("c.d") } }, paths: { "/a": { get: { ...op("fine"), callbacks } } } }), []);
  });

  it("follows references to operations in other files", async () => {
    const host = new MemoryHost({ "mem:///a.json": JSON.stringify({ ...three("3.1.0", {}), paths: { "/a": { get: { $ref: "get.json" } } } }), "mem:///get.json": JSON.stringify(op("a.b")) });
    const { issues } = await check([{ id: "a", entry: "mem:///a.json" }], { host, packs: [openapiPack], optional: ["agents"] });
    assert.deepEqual(issues.filter((i) => i.ruleId.startsWith("agents/")).map((i) => `${i.location.uri}#${i.location.pointer}`), ["mem:///get.json#/operationId"]);
  });

  it("knows additionalOperations only in OpenAPI 3.2", async () => {
    for (const [version, n] of [["3.1.0", 0], ["3.2.0", 1]] as const) {
      const api = { ...three(version, {}), paths: { "/a": { additionalOperations: { COPY: op("a.b") } } } };
      assert.equal((await found(api, /^agents\//, { optional: ["agents"] })).length, n, version);
    }
  });

  it("looks at what paths lead to, in any order", async () => {
    const parts = { components: { pathItems: { New: { post: op("thing.created") } } }, webhooks: { new: { $ref: "#/components/pathItems/New" } } };
    const paths = { "/new": { $ref: "#/components/pathItems/New" }, "/again": { $ref: "#/components/pathItems/New" } };
    for (const order of [["components", "webhooks", "paths"], ["webhooks", "paths", "components"], ["paths", "components", "webhooks"]]) {
      const of = (all: object) => Object.fromEntries(order.map((k) => [k, (all as Record<string, unknown>)[k]]));
      const host = (api: object) => found({ openapi: "3.1.0", info: { title: "A", version: "1" }, ...api }, /^agents\//, { optional: ["agents"] });
      assert.deepEqual(await host(of({ ...parts, paths: {} })), [], order.join());
      assert.equal((await host(of({ ...parts, paths }))).length, 1, order.join());
    }
  });
});
