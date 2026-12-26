import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MemoryHost } from "@apiward/engine";
import { openapiPack } from "@apiward/format-openapi";
import { cpuTime } from "./slow-input.ts";

describe("text made to be slow: test cases", () => {
  it("large and circular bodies, thousands of parameters, and what thousands of operations share", async () => {
    const each = (n: number, make: (i: number) => [string, unknown]) => Object.fromEntries(Array.from({ length: n }, (_, i) => make(i)));
    const names = (n: number) => Array.from({ length: n }, (_, i) => `p${i}`);
    const responses = { 200: { description: "" } };
    const ref = { $ref: "#/components/schemas/s" };
    const post = { post: { requestBody: { required: true, content: { "application/json": { schema: ref } } }, responses } };
    const number = { type: "integer", minimum: 1 };
    const parameter = (name: string) => ({ name, in: "query", required: true, schema: number });
    const wide = (n: number) => ({ type: "object", required: names(n), properties: each(n, (i) => [`p${i}`, number]) });
    const inputs: [string, object, object][] = [
      ["one body with 20,000 fields", { "/a": post }, { s: wide(20_000) }],
      ["2000 operations share a body with 2000 fields", each(2000, (i) => [`/a${i}`, post]), { s: wide(2000) }],
      ["fields that lead back", { "/a": post }, { s: { type: "object", properties: each(200, (i) => [`p${i}`, ref]) } }],
      ["5000 parameters", { "/a": { get: { parameters: names(5000).map(parameter), responses } } }, {}],
      ["1000 operations share 300 parameters", each(1000, (i) => [`/a${i}`, { get: { parameters: names(300).map((n) => ({ $ref: `#/components/parameters/${n}` })), responses } }]), {}],
      ["variants in variants", { "/a": post }, { s: { oneOf: Array.from({ length: 300 }, () => ({ type: "object", required: ["x"], properties: { x: { oneOf: Array.from({ length: 300 }, (_, k) => ({ type: "string", maxLength: k + 1, pattern: `^(a*)*b${k}` })) } } })) } }],
      ["a very long list of values", each(500, (i) => [`/a${i}`, post]), { s: { type: "object", required: ["e"], properties: { e: { enum: names(50_000) } } } }],
      ["a very long list of numbers", { "/a": post }, { s: { type: "object", required: ["e"], properties: { e: { enum: Array.from({ length: 200_000 }, (_, i) => i) } } } }],
      ["a very long list in an example", { "/a": { get: { parameters: [{ name: "q", in: "query", required: true, schema: { type: "array", items: { type: "integer" } }, example: Array.from({ length: 200_000 }, (_, i) => i) }], responses } } }, {}],
      ["5000 paths that can all be the same", each(5000, (i) => [`/{a${i}}/{b}/c`, { get: { responses } }]), {}],
      ["thousands of media types", { "/a": { post: { requestBody: { content: each(5000, (i) => [`application/v${i}+json`, { schema: { type: "object", properties: { a: number } } }]) }, responses } } }, {}],
      ["2000 operations share fields that lead back", each(2000, (i) => [`/a${i}`, post]), { s: { type: "object", properties: each(200, (i) => [`p${i}`, ref]) } }],
      ["fields without cases that lead back", { "/a": post }, { s: { properties: each(100, (i) => [`p${i}`, { anyOf: [{}, ref] }]) } }],
      ["very long texts", each(300, (i) => [`/a${i}`, post]), { s: { type: "object", properties: each(50, (i) => [`p${i}`, { type: "string", minLength: 9000, maxLength: 9999 }]) } }],
    ];
    for (const [what, paths, schemas] of inputs) {
      const parameters = Object.fromEntries(names(300).map((n) => [n, parameter(n)]));
      const graph = await openapiPack.assemble("mem:///a.json", new MemoryHost({ "mem:///a.json": JSON.stringify({ openapi: "3.1.0", info: { title: "A", version: "1" }, paths, components: { schemas, parameters } }) }));
      const start = cpuTime();
      let [characters, left] = [0, 0];
      for (const o of openapiPack.cases!(graph, "3.1.0", 1).operations) {
        const { cases, skipped } = o.make();
        assert.ok(cases.length > 0 || skipped.length > 0, "nothing is left out without a word");
        left += skipped.length;
        for (const { request } of cases) characters += request.body.length + request.query.length;
      }
      const ms = cpuTime() - start;
      assert.ok(ms < 12_000, `${what}: ${ms.toFixed(0)} ms`);
      assert.ok(characters < 30_000_000, `${what}: ${characters} characters`);
      assert.ok(left < 500_000, `${what}: ${left} left out`);
      if (process.env["SHOW"]) console.log(what, ms.toFixed(0), "ms", characters, left);
    }
  });
});
