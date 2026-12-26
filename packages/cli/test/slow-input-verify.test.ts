import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { check, MemoryHost } from "@apiward/engine";
import { readRecording } from "../src/verify/recorded.ts";
import { loadTrafficApi, sortTraffic, type TrafficApi } from "../src/verify/apis.ts";
import { MB, quick } from "./slow-input.ts";

describe("text made to be slow: recorded traffic", () => {
  it("recorded traffic: thousands of requests with new problems each, and bodies that are hard to read", async () => {
    const schema = { type: "object", additionalProperties: false, properties: { a: { enum: [" (got 1".repeat(20_000)] }, next: { $ref: "#/components/schemas/S" } } };
    const paths = Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [`/p${i}/{id}`, { get: { responses: { 200: { description: "", content: { "application/json": { schema: { $ref: "#/components/schemas/S" } } } } } } }]));
    const host = new MemoryHost({ "mem:///a.json": JSON.stringify({ openapi: "3.1.0", info: { title: "A", version: "1" }, paths, components: { schemas: { S: schema } } }) });
    const line = (i: number, body: string) => `{"request":{"method":"GET","url":"/p${i % 1000}/${i}"},"response":{"status":200,"headers":{"content-type":"application/json","x-${i}":"1"},"body":${JSON.stringify(body)}}}`;
    const text = [...Array.from({ length: 5000 }, (_, i) => line(i, `{"k${i}":1,"a":2}`)), line(0, "[".repeat(200_000)), line(0, `${'{"next":'.repeat(5000)}{}${"}".repeat(5000)}`), line(0, `{${Array.from({ length: 50_000 }, (_, i) => `"x${i}":1`).join(",")}}`)].join("\n");
    const api = (await loadTrafficApi({ id: "a", entry: "mem:///a.json" }, host)) as TrafficApi;
    const { exchanges } = quick("read", () => readRecording(new TextEncoder().encode(text), "t"));
    assert.equal(quick("compare", () => sortTraffic(exchanges, [api], undefined), 5000), 0);
    assert.ok(quick("issues", () => api.check.issues({ api: "a", format: "openapi", context: "dev" })).length < 7000);
    assert.ok(api.check.summary().notListed > 3000);
  });

  it("recorded traffic: a request with a very long name that looks like a message", async () => {
    const operation = { requestBody: { content: { "application/json": { schema: { type: "object", additionalProperties: { type: "integer" } } } } }, responses: { 200: { description: "" } } };
    const host = new MemoryHost({ "mem:///a.json": JSON.stringify({ openapi: "3.1.0", info: { title: "A", version: "1" }, paths: { "/p": { post: operation } } }) });
    const api = (await loadTrafficApi({ id: "a", entry: "mem:///a.json" }, host)) as TrafficApi;
    const body = JSON.stringify({ [': property "'.repeat(50_000)]: "x" });
    const { exchanges } = readRecording(new TextEncoder().encode(JSON.stringify({ request: { method: "POST", url: "/p", headers: { "content-type": "application/json" }, body }, response: { status: 200 } })), "t");
    assert.equal(quick("compare", () => sortTraffic(exchanges, [api], undefined)), 0);
    assert.equal(api.check.issues({ api: "a", format: "openapi", context: "dev" })[0]?.message.slice(0, 80), "POST /p accepts a wrong request: The body at /*: must be integer (got string); i");
  });

  it("recorded GraphQL: queries, variables, answers and schemas that are made to take long", async () => {
    const each = (n: number, f: (i: number) => string, by = " ") => Array.from({ length: n }, (_, i) => f(i)).join(by);
    const wide = 5000;
    const schema = `type Query { a: A, i: I, list: [A!]!, u: U, f(in: In, wide: Wide): Int, g(s: String): Int, l: ${"[".repeat(900)}Int${"]".repeat(900)}, e: [E], t(v: [Tagged]): Int }\nenum E { ${"A".repeat(MB)} }\ninput Tagged ${"@d ".repeat(20_000)} { x: Int }\ntype A { a: A, b: A, x: Int, i: I }\ninterface I { x: Int }\nunion U = ${each(wide, (i) => `T${i}`, " | ")}
      ${each(wide, (i) => `type T${i} implements I { x: Int, i: I, u: U }`, "\n")}\ninput In { in: In, list: [In], x: Int }\ninput Wide { ${each(wide, (i) => `f${i}: Int!`)} }`;
    const host = new MemoryHost({ "mem:///a.graphql": schema });
    const n = 20_000;
    const nest = (depth: number, inside: string) => `${'{"a":'.repeat(depth)}${inside}${"}".repeat(depth)}`;
    const chain = (fields: (i: number) => string) => `{ ...F0 } ${each(n, (i) => `fragment F${i} on ${i === 0 ? "Query" : "A"} { ${fields(i + 1)} }`)} fragment F${n} on A { x }`;
    const tried: Record<string, [query: string, data: string, variables?: string]> = {
      "each fragment spreads the next twice": [chain((i) => `a { ...F${i} ...F${i} }`), nest(n, '{"x":1}')],
      "each fragment has the next in two fields": [`{ ...F0 } fragment F0 on Query { a { ...F1 } } ${each(n - 1, (i) => `fragment F${i + 1} on A { a { ...F${i + 2} } b { ...F${i + 2} } }`)} fragment F${n} on A { x }`, nest(n, '{"x":1}')],
      "fragments without fields that spread the next twice": [`{ a { ...F1 } } ${each(n, (i) => `fragment F${i + 1} on A { ...F${i + 2} ... @skip(if: $no) { ...F${i + 2} } }`)} fragment F${n + 1} on A { x }`, '{"a":{"x":1}}'],
      "a circle of fragments": [`{ a { ...F0 } } ${each(n, (i) => `fragment F${i} on A { a { ...F${(i + 1) % n} } ...F${(i + 1) % n} }`)}`, nest(n, "null")],
      "all fragments at each level": [`{ a { ...G0 } } fragment Big on A { ${each(n, (i) => `x${i}: x`)} } ${each(n, (i) => `fragment G${i} on A { a { ...G${i + 1} ...Big } }`)} fragment G${n} on A { x }`, nest(n, "null")],
      "deep selections": [`${"{ a ".repeat(200_000)}${"}".repeat(200_000)}`, "{}"],
      "deep values": [`{ f(in: ${"[".repeat(200_000)}) }`, "{}"],
      "deep variables": ["query($v: In) { f(in: $v) }", '{"f":1}', `{"v":${'{"in":'.repeat(3000)}{"x":"x"}${"}".repeat(3000)}}`],
      "very many aliases": [`{ ${each(100_000, (i) => `a${i}: a { x }`)} }`, `{${each(100_000, (i) => `"a${i}":{"x":"1"}`, ",")}}`],
      "one name very often": [`{ ${each(100_000, () => "a { x }")} }`, '{"a":{"x":1}}'],
      "a huge list": ["{ list { x a { x } } }", `{"list":[${each(300_000, () => '{"x":"1"}', ",")}]}`],
      "a list of nulls": ["{ list { x } }", `{"list":[${each(500_000, () => "null", ",")}]}`],
      "a fragment for each type of a union": [`{ u { __typename ${each(wide, (i) => `... on T${i} { x }`)} } i { u: x ... on U { x } ${each(wide, () => "... on I { x }")} } }`, `{"u":{"__typename":"T7","x":1},"i":{"u":1}}`],
      "many objects without what they need": ["query($v: [Wide]) { f(wide: $v) }", '{"f":1}', `{"v":[${each(100_000, () => "{}", ",")}]}`],
      "many directives at each level": [`{ a { ...F } } fragment F on A { a { ...F } x ${"@include(if: true) ".repeat(100_000)} }`, nest(n, "null")],
      "a directive with many arguments at each level": [`{ a { ...F } } fragment F on A { a { ...F } x @include(${each(100_000, (i) => `a${i}: 1`)}) }`, nest(n, "null")],
      "a text with many empty lines": [`{ g(s: """${"\n".repeat(400_000)}""") }`, '{"g":1}'],
      "a type with many lists": [`{ l }`, `{"l":[${each(100_000, () => "1", ",")}]}`],
      "a long enum value": [`{ e }`, `{"e":[${each(50_000, () => "1", ",")}]}`],
      "an input with many directives": [`query($v: [Tagged]) { t(v: $v) }`, '{"t":1}', `{"v":[${each(100_000, () => "{}", ",")}]}`],
      "a long name": [`{ ${"a".repeat(MB)}(${"b".repeat(MB)}: 1) }`, "{}"],
    };
    const api = (await loadTrafficApi({ id: "a", entry: "mem:///a.graphql" }, host)) as TrafficApi;
    for (const [what, [query, data, variables]] of Object.entries(tried)) {
      const exchange = { at: "line 1", method: "POST", path: "/graphql", query: "", headers: {}, body: `{"query":${JSON.stringify(query)}${variables === undefined ? "" : `,"variables":${variables}`}}`, status: 200, answerHeaders: {}, answerBody: `{"data":${data}}` };
      quick(what, () => sortTraffic([exchange], [api], undefined), 3000);
    }
    const errors = `{"data":{"list":[]},"errors":[${each(50_000, (i) => `{"message":"","path":["list",${i},"a"]}`, ",")}]}`;
    const small = { at: "line 2", method: "POST", path: "/graphql", query: "", headers: {}, body: JSON.stringify({ query: "{ list { x } }" }), status: 200, answerHeaders: {}, answerBody: '{"data":{"list":[{"x":true}]}}' };
    quick("errors", () => sortTraffic([{ ...small, answerBody: errors }], [api], undefined));
    // Those that took too long don't keep others from being compared
    quick("many small ones", () => sortTraffic(Array.from({ length: 5000 }, () => small), [api], undefined), 3000);
    const { unchecked, requests } = api.check.summary();
    assert.deepEqual([requests, unchecked["requests that take too long to compare"], unchecked["queries that are nested too deeply"]], [Object.keys(tried).length + 5000, 7, 2]);
    assert.ok(quick("issues", () => api.check.issues({ api: "a", format: "graphql", context: "dev" })).some((i) => /^Query\.list must be|^A\.x must be Int, and an answer has a boolean \(5,000 times/.test(i.message)));
  });
});
