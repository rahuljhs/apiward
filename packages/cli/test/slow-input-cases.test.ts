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
      ["very long texts", each(300, (i) => [`/a${i}`, post]), { s: { type: "object", properties: each(50, (i) => [`p${i}`, { type: "string", minLength: 9000, maxLength: 9999 }]) } }],
    ];
    for (const [what, paths, schemas] of inputs) {
      const parameters = Object.fromEntries(names(300).map((n) => [n, parameter(n)]));
      const graph = await openapiPack.assemble("mem:///a.json", new MemoryHost({ "mem:///a.json": JSON.stringify({ openapi: "3.1.0", info: { title: "A", version: "1" }, paths, components: { schemas, parameters } }) }));
      const start = cpuTime();
      let characters = 0;
      for (const o of openapiPack.cases!(graph, "3.1.0", 1).operations) {
        const { cases, skipped } = o.make();
        assert.ok(cases.length > 0 || skipped.length > 0, "nothing is left out without a word");
        for (const { request } of cases) characters += request.body.length + request.query.length;
      }
      const ms = cpuTime() - start;
      assert.ok(ms < 12_000, `${what}: ${ms.toFixed(0)} ms`);
      assert.ok(characters < 30_000_000, `${what}: ${characters} characters`);
    }
  });
});
