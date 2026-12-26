import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { diffApis, MemoryHost } from "@apiward/engine";
import { openapiPack } from "@apiward/format-openapi";
import { cpuTime } from "./slow-input.ts";

describe("text made to be slow: what thousands of operations share", () => {
  it("security, servers, callbacks and anchors that thousands of operations share", async () => {
    const each = <T>(n: number, make: (i: number) => T) => Array.from({ length: n }, (_, i) => make(i));
    const api = (n: number, operation: (i: number) => object, rest: object = {}) =>
      JSON.stringify({ openapi: "3.1.0", info: { title: "A", version: "1" }, ...rest, paths: Object.fromEntries(each(n, (i) => [`/p${i}`, { post: { responses: { 200: { description: "OK" } }, ...operation(i) } }])) });
    const scopes = (prefix: string) => ({ security: each(20_000, (i) => ({ o: [`${prefix}${i}`] })) });
    const servers = (n: number, prefix: string) => ({ servers: each(n, (i) => ({ url: `https://${prefix}${i}.example` })) });
    const callback = (n: number, type: string) => ({ components: { callbacks: { c: Object.fromEntries(each(n, (i) => [`{$request.query.u${i}}`, { post: { requestBody: { content: { "application/json": { schema: { type } } } } } }])) } } });
    const answers = (n: number, type: string) => ({ components: { callbacks: { c: { "{$request.query.u}": { post: { responses: Object.fromEntries(each(n, (i) => [`x${i}`, { description: "", content: { a: { schema: { type } } } }])) } } } } } });
    const leadsTo = (schema: object) => ({ requestBody: { content: { "application/json": { schema } } } });
    const shares = (i: number, more: object) => leadsTo({ type: "object", title: String(i), ...more, allOf: [{ $ref: "#/components/schemas/U" }] });
    const union = (key: string, variant: object) => ({ components: { schemas: { U: { [key]: each(20_000, () => variant) } } } });
    const titled = (type: string) => ({ components: { schemas: { U: { oneOf: each(3000, (i) => ({ title: "T", type, maxLength: i })) } } } });
    const statuses = (prefix: string) => JSON.stringify({ openapi: "3.1.0", info: { title: "A", version: "1" }, webhooks: { w: { post: { responses: Object.fromEntries(each(40_000, (i) => [`${prefix}${i}XX`, { description: "" }])) } } } });
    const madeUp = { type: each(20_000, (i) => `t${i}`) };
    const deep = (type: string) => api(1, () => leadsTo(each(200, () => 0).reduce<object>((variant) => ({ oneOf: [variant, { type: "boolean" }] }), { type, description: "x".repeat(2_000_000) })));
    const twoUnions = (title: string) => api(400, (i) => leadsTo({ title: title + String(i), allOf: [{ $ref: "#/components/schemas/U" }] }), { components: { schemas: { U: { allOf: [{ oneOf: [{ properties: Object.fromEntries(each(30_000, (i) => [`p${i}`, { type: "string" }])) }, { type: "string" }] }, { anyOf: [{ type: "object" }, { type: "string" }] }] } } } });
    const equal = (type: string) => api(1, () => leadsTo({ type: ["string", "integer"], oneOf: each(2000, () => ({ title: "T", type, description: "x".repeat(5000) })) }));
    const called = () => ({ callbacks: { c: { $ref: "#/components/callbacks/c" } } });
    const dynamic = (type: string) => ({ components: { schemas: Object.fromEntries(each(5000, (i) => [`S${i}`, { $dynamicAnchor: "n", type, title: String(i) }])) } });
    const leads = (i: number) => ({ requestBody: { content: { "application/json": { schema: { $dynamicRef: "#n", title: String(i) } } } } });
    const variables = (n: number) => ({ servers: [{ url: "https://{v}.example", variables: { v: { default: "a", enum: each(n, (i) => `e${i}`) } } }] });
    const many = (type: string) => api(1, () => ({ requestBody: { content: { "application/json": { schema: { $ref: "#b1" } } } } }), { components: { schemas: { S: each(900, () => 0).reduce<object>((not) => ({ not }), { $defs: Object.fromEntries(each(30_000, (i) => [`d${i}`, { $anchor: `b${i}`, type }])) }) } } });
    const long = { servers: [{ url: `https://a.example/${"a".repeat(9900)}{v}`, variables: { v: { default: "a", enum: each(300_000, String) } } }] };
    const manyPlaces = (type: string) => api(1, () => ({ requestBody: { content: { "application/json": { schema: { $dynamicRef: "#n" } } } } }), { components: { schemas: { ...Object.fromEntries(each(150_000, (i) => [`S${i}`, { $dynamicAnchor: "n" }])), S0: { $dynamicAnchor: "n", type } } } });
    const cases: Record<string, [before: string, after: string, error?: RegExp]> = {
      "alternatives under security": [api(1, () => ({}), scopes("a")), api(1, () => ({}), scopes("b")), /too many alternatives under security/],
      "the same alternatives": [api(5000, () => ({}), scopes("a")), api(5000, () => ({}), scopes("a"))],
      "other alternatives for thousands": [api(5000, () => ({}), scopes("a")), api(5000, () => ({}), { security: [{ o: [] }] }), /too many alternatives under security/],
      servers: [api(5000, () => ({}), servers(5000, "a")), api(5000, () => servers(1, "b"), servers(5000, "a")), /too many servers/],
      "a callback without changes": [api(5000, called, callback(5000, "string")), api(5000, called, callback(5000, "string"))],
      "a callback with changes": [api(5000, called, callback(5000, "string")), api(5000, called, callback(5000, "integer")), /too many callbacks/],
      "answers to a callback with changes": [api(5000, called, answers(5000, "string")), api(5000, called, answers(5000, "integer")), /too many callbacks/],
      "statuses of receivers that all look like a range": [statuses("a"), statuses("b")],
      "a oneOf of very many types": [api(1, () => leadsTo({ type: "object" })), api(1, () => leadsTo({ type: "object", allOf: [{ oneOf: each(40_000, (i) => ({ type: `t${i}` })) }] }))],
      "one variant with very many types, again and again": [api(1, () => leadsTo({ type: "string" })), api(1, () => leadsTo({ oneOf: [{ type: "string" }, ...each(20_000, () => ({ $ref: "#/components/schemas/M" }))] }), { components: { schemas: { M: { type: ["string", ...each(20_000, (i) => `t${i}`)] } } } })],
      "made-up types that thousands of operations share": [api(5000, (i) => shares(i, {}), { components: { schemas: { U: madeUp } } }), api(5000, (i) => shares(i, { minProperties: 1 }), { components: { schemas: { U: madeUp } } })],
      "values that thousands of operations share": [api(5000, (i) => shares(i, {}), { components: { schemas: { U: { enum: madeUp.type } } } }), api(5000, (i) => shares(i, { minProperties: 1 }), { components: { schemas: { U: { enum: madeUp.type } } } }), /too many different variants/],
      "a oneOf in a oneOf in a oneOf, around a long text": [deep("string"), deep("integer")],
      "two unions that hundreds of operations share, with a long variant": [twoUnions("A"), twoUnions("B")],
      "the same, and one property of it changes": [twoUnions("A"), twoUnions("B").replace('"p7":{"type":"string"}', '"p7":{"type":"integer"}')],
      "thousands of equal long variants": [equal("string"), equal("integer")],
      "a oneOf that thousands of operations share": [api(2000, (i) => shares(i, {}), union("oneOf", { type: "string" })), api(2000, (i) => shares(i, { minProperties: 1 }), union("oneOf", { type: "integer" })), /too many different variants/],
      "a oneOf with very many other variants": [api(1, (i) => shares(i, {}), titled("string")), api(1, (i) => shares(i, {}), titled("integer")), /too many different variants/],
      "a new anyOf that thousands of operations share": [api(2000, (i) => leadsTo({ type: "object", title: String(i) })), api(2000, (i) => shares(i, {}), union("anyOf", { required: ["a"] })), /too many different variants/],
      "dynamic anchors": [api(5000, leads, dynamic("string")), api(5000, leads, dynamic("integer")), /too many/],
      "server variables": [api(1, () => ({}), variables(100_000)), api(1, () => ({}), variables(100_000))],
      "server variables that repeat a long text": [api(1, () => ({}), { servers: [{ url: "{v}".repeat(20_000), variables: { v: { default: "x".repeat(100_000) } } }] }), api(1, () => ({}))],
      "server variables with too many values": [api(1, () => ({}), { servers: [{ url: `https://{v}.example/${"{w}".repeat(5000)}`, variables: { v: { default: "a", enum: each(5000, String) } } }] }), api(1, () => ({})), /too many servers/],
      "server variables in a long address": [api(1, () => ({}), long), api(1, () => ({})), /too many servers/],
      "a server with very many variables": [api(1, () => ({}), { servers: [{ url: each(100_000, (i) => `{a${i}}`).join("") }] }), api(1, () => ({}), servers(1, "b"))],
      "a server with very many variables to fit in": [api(1, () => ({}), { servers: [{ url: `https://${"a".repeat(9000)}` }] }), api(1, () => ({}), { servers: [{ url: each(5000, (i) => `{a${i}}`).join("a") }] }), /too many servers/],
      "many values that thousands of operations share": [api(5000, () => ({}), variables(100_000)), api(5000, () => servers(1, "b"), variables(100_000)), /too many servers/],
      "one dynamic anchor for very many": [manyPlaces("string"), manyPlaces("integer")],
      "many anchors deep inside": [many("string"), many("integer")],
      "an anchor deep inside": [api(1, () => ({ requestBody: { content: { "application/json": { schema: { $ref: "#n" } } } } }), { components: { schemas: { S: each(900, () => 0).reduce<object>((not) => ({ not }), { $anchor: "n" }) } } }), api(1, () => ({}))],
    };
    for (const [what, [before, after, error]] of Object.entries(cases)) {
      const host = new MemoryHost({ "mem:///a.json": before, "mem:///b.json": after });
      const start = cpuTime();
      const { toolErrors } = diffApis(await openapiPack.assemble("mem:///a.json", host), await openapiPack.assemble("mem:///b.json", host), openapiPack);
      const ms = cpuTime() - start;
      if (process.env["SHOW"]) console.log(what, Math.round(ms), toolErrors.join());
      if (error === undefined) assert.deepEqual(toolErrors, [], what);
      else assert.match(toolErrors.join(), error, what);
      // The slowest ones compare 400,000 pairs before they give up: 2 seconds, and up to 11 on GitHub, where other tests run at the same time
      assert.ok(ms < 20_000, `${what}: ${ms.toFixed(0)} ms`);
    }
  });
});
