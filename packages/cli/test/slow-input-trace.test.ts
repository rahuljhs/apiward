import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { check, diffApis, MemoryHost, Tracer } from "@apiward/engine";
import { openapiPack } from "@apiward/format-openapi";
import { MB, quick } from "./slow-input.ts";

describe("text made to be slow: traces", () => {
  it("traces through long chains, dense circles, and what thousands of operations share", async () => {
    const each = <T>(n: number, make: (i: number) => T) => Array.from({ length: n }, (_, i) => make(i));
    const map = (n: number, name: string, make: (i: number) => unknown) => Object.fromEntries(each(n, (i) => [`${name}${i}`, make(i)]));
    const ref = (i: number, part = "") => ({ $ref: `#/components/schemas/S${i}${part}` });
    const answer = (schema: object) => ({ responses: { 200: { description: "OK", content: { "application/json": { schema } } } } });
    const paths = (n: number, schema: (i: number) => object) => map(n, "/p", (i) => ({ get: answer(schema(i)) }));
    const schemas = (n: number, make: (i: number) => object) => ({ schemas: map(n, "S", (i) => ({ maxLength: "x", ...make(i) })) });
    const deep = (n: number): object => each(n, () => 0).reduce<object>((x) => ({ items: x }), { $ref: "#/components/schemas/S0" });
    const shapes: Record<string, [paths: object, components: object, changes?: false]> = {
      "thousands of references to one schema": [paths(10_000, () => ({ anyOf: each(10, () => ref(0)) })), schemas(1, () => ({}))],
      "a long chain": [paths(100, () => ref(0)), schemas(20_000, (i) => (i < 19_999 ? { items: ref(i + 1) } : {}))],
      "a long circle that all operations enter elsewhere": [paths(10_000, (i) => ref(i)), schemas(10_000, (i) => ({ items: ref((i + 1) % 10_000) }))],
      "a dense circle": [paths(5000, (i) => ref(i % 400)), schemas(400, () => ({ anyOf: each(400, (i) => ref(i)) }))],
      "definitions inside each other": [paths(500, (i) => ref(0, "/items".repeat(i))), schemas(1, () => deep(900))],
      "deep references": [paths(1, () => ref(0)), schemas(1, () => each(900, () => 0).reduce<object>((x) => ({ items: x }), { anyOf: each(20_000, () => ref(0)) })), false],
      "a parameter that thousands of operations have, and that leads to thousands of schemas": [
        map(3000, "/p", () => ({ get: { ...answer({}), parameters: [{ $ref: "#/components/parameters/P" }] } })),
        { parameters: { P: { name: "p", in: "query", schema: { maxLength: "x", properties: map(2000, "q", (i) => ref(i)) } } }, ...schemas(2000, () => ({})) },
      ],
      "a path item with thousands of operations for thousands of paths": [map(5000, "/p", () => ({ $ref: "#/components/pathItems/I" })), { pathItems: { I: { additionalOperations: map(5000, "M", () => answer(ref(0))) } }, ...schemas(1, () => ({})) }, false],
      "a chain of path items": [map(3000, "/p", (i) => (i === 0 ? { get: answer(ref(0)) } : { $ref: `#/paths/~1p${i - 1}` })), schemas(1, () => ({}))],
    };
    for (const [what, [paths, components, compared]] of Object.entries(shapes)) {
      const text = JSON.stringify({ openapi: "3.2.0", info: { title: "A", version: "1" }, paths, components });
      const host = new MemoryHost({ "mem:///a.json": text, "mem:///b.json": text.replaceAll('"maxLength":"x"', '"maxLength":5') });
      const [a, b] = [await openapiPack.assemble("mem:///a.json", host), await openapiPack.assemble("mem:///b.json", host)];
      // As `check` does, for a finding in each schema
      const began = performance.now();
      const [size, count] = quick(what, () => {
        const tracer = Tracer.for(a, openapiPack, "3.2.0", (doc) => doc.uri) as Tracer;
        const doc = a.entry as NonNullable<typeof a.entry>;
        const traces = Object.keys((components as { schemas: object }).schemas).flatMap((name) => tracer.trace({ doc, pointer: ["components", "schemas", name, "maxLength"] }) ?? []);
        return [JSON.stringify(traces).length, traces.length];
      }, 5000);
      if (process.env["SHOW"]) console.log(what, Math.round(performance.now() - began), { size, count });
      assert.ok(count > 0, what);
      assert.ok(size < 30 * MB, `${what}: ${size} characters`);
      if (compared === false) continue;
      const [plain, traced] = [false, true].map((trace) => {
        const start = performance.now();
        diffApis(a, b, openapiPack, { trace });
        return performance.now() - start;
      }) as [number, number];
      if (process.env["SHOW"]) console.log(what, { size, count, plain, traced });
      assert.ok(traced < plain * 2 + 5000, `${what}: ${plain.toFixed(0)} ms, and ${traced.toFixed(0)} ms with traces`);
    }
  });
});
