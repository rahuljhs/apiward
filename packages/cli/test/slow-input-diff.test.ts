import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { diffApis, MemoryHost } from "@apiward/engine";
import { openapiPack } from "@apiward/format-openapi";
import { MB, quick } from "./slow-input.ts";

describe("text made to be slow: changes", () => {
  it("changed values that are huge or deep, in a schema that thousands of operations share", async () => {
    const each = <T>(n: number, make: (i: number) => T) => Array.from({ length: n }, (_, i) => make(i));
    const deep = (n: number, inside: unknown) => each(n, () => 0).reduce<unknown>((x) => [x], inside);
    // In a shared parameter, a change is reported for each operation
    const api = (n: number, schema: object) =>
      JSON.stringify({ openapi: "3.1.0", info: { title: "A", version: "1" }, paths: Object.fromEntries(each(n, (i) => [`/p${i}`, { get: { parameters: [{ $ref: "#/components/parameters/P" }], responses: { 200: { description: "OK" } } } }])), components: { parameters: { P: { name: "p", in: "query", schema } } } });
    const shapes: Record<string, [operations: number, make: (x: string) => object, withDetails: boolean]> = {
      "a default just below the limit": [5000, (x) => ({ default: x.repeat(4900) }), true],
      "a huge default": [200, (x) => ({ default: Object.fromEntries(each(50_000, (i) => [`${x}${i}`, i])) }), false],
      "a deep default": [5000, (x) => ({ default: deep(400, x) }), false],
      "a huge pattern": [1000, (x) => ({ pattern: x.repeat(500_000) }), false],
      "a long enum with all values changed": [20, (x) => ({ enum: each(10_000, (i) => `${x}${i}`) }), true],
      "an enum of huge values": [1000, (x) => ({ enum: each(5, (i) => `${x}${i}`.repeat(50_000)) }), false],
    };
    for (const [what, [n, make, withDetails]] of Object.entries(shapes)) {
      const host = new MemoryHost({ "mem:///a.json": api(n, make("a")), "mem:///b.json": api(n, make("b")) });
      const [before, after] = [await openapiPack.assemble("mem:///a.json", host), await openapiPack.assemble("mem:///b.json", host)];
      const start = performance.now();
      const { changes, toolErrors } = quick(what, () => diffApis(before, after, openapiPack), 5000);
      if (process.env["SHOW"]) console.log(what, Math.round(performance.now() - start));
      assert.deepEqual(toolErrors, [], what);
      assert.ok(changes.length >= n, what);
      const details = changes.flatMap((c) => c.details ?? []);
      assert.equal(details.length > 0, withDetails, what);
      const size = details.reduce((sum, d) => sum + [d.before, d.after].reduce<number>((n, v) => n + (JSON.stringify(v)?.length ?? 0), 0), 0);
      assert.ok(size <= 2 * MB, `${what}: ${size} characters`);
      // The first changes are the ones that keep theirs
      assert.ok(changes.slice(0, details.length).every((c) => c.details !== undefined), what);
    }
  });

  it("changed descriptions: a long one that became thousands, and schemas that all meet each other", async () => {
    const load = (api: object) => openapiPack.assemble("mem:///a.json", new MemoryHost({ "mem:///a.json": JSON.stringify({ openapi: "3.1.0", info: { title: "A", version: "1" }, ...api }) }));
    const paths = (response: (i: number) => object) => Object.fromEntries(Array.from({ length: 3000 }, (_, i) => [`/a${i}`, { get: { responses: { 200: response(i) } } }]));
    const [was, is] = [await load({ paths: paths(() => ({ $ref: "#/components/responses/r" })), components: { responses: { r: { description: "x ".repeat(MB / 2) } } } }), await load({ paths: paths((i) => ({ description: `${i}` })) })];
    const { changes } = quick("long", () => diffApis(was, is, openapiPack, { descriptions: true }));
    const texts = changes.filter((c) => c.text !== undefined);
    assert.equal(texts.length, 3000);
    assert.ok(texts.every((c) => (c.text?.before?.length ?? 0) <= 10_001 && c.message.length < 500));

    // Each level refers twice to the next one, by other names in the two versions
    const levels = (n: number, text: string) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`s${i}`, { description: text, properties: { a: { $ref: `#/components/schemas/s${(i + 1) % n}` }, b: { $ref: `#/components/schemas/s${(i + 2) % n}` } } }]));
    const api = (n: number, text: string) => load({ paths: { "/a": { get: { responses: { 200: { description: "", content: { "application/json": { schema: { $ref: "#/components/schemas/s0" } } } } } } } }, components: { schemas: levels(n, text) } });
    const [b, a] = [await api(101, "x"), await api(100, "x")];
    quick("pairs", () => diffApis(b, a, openapiPack, { descriptions: true }));
    const [d, c] = [await api(161, "x".repeat(5000)), await api(160, "y".repeat(5000))];
    const found = quick("texts", () => diffApis(d, c, openapiPack, { descriptions: true }), 3000); // up to the limit, which takes a while
    assert.deepEqual([found.toolErrors, found.changes.map((x) => x.message)], [[], ["Too many summaries and descriptions changed, or can be compared with each other, so none of them are listed"]]);
    // Long texts that only differ at their end, and in each schema
    const ends = (n: number, text: string) => load({ paths: { "/a": { get: { responses: { 200: { description: "", content: { "application/json": { schema: { $ref: "#/components/schemas/s0" } } } } } } } }, components: { schemas: Object.fromEntries(Object.entries(levels(n, "")).map(([k, v]) => [k, { ...v, description: `${"x".repeat(40_000)}${text}${k}` }])) } });
    const [g, h] = [await ends(101, "a"), await ends(100, "b")];
    quick("ends", () => diffApis(g, h, openapiPack, { descriptions: true }));

    // A long chain of schemas that aren't components
    const chain = (n: number, t: string) => load({ paths: { "/a": { get: { responses: { 200: { description: "", content: { "application/json": { schema: { $ref: "#/x-s/s0" } } } } } } } }, "x-s": Object.fromEntries(Array.from({ length: n }, (_, i) => [`s${i}`, { description: t, properties: { next: i + 1 < n ? { $ref: `#/x-s/s${i + 1}` } : {} } }])) });
    const [e, f] = [await chain(6000, "x"), await chain(6000, "y")];
    const { changes: all } = quick("chain", () => diffApis(e, f, openapiPack, { descriptions: true }));
    assert.equal(all.length, 6000);
    assert.ok(all.every((x) => x.message.length < 200));
  });
});
