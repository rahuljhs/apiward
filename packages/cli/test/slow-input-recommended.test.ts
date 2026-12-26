import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { check, MemoryHost } from "@apiward/engine";
import { openapiPack } from "@apiward/format-openapi";
import { packs } from "../src/runner.ts";

describe("text made to be slow: apiward:recommended", () => {
  it("thousands of schemas that share very large ones, for apiward:recommended", async () => {
    const many = 5000;
    const times = <T>(make: (i: number) => T) => Array.from({ length: many }, (_, i) => make(i));
    const S = (name: string) => ({ $ref: `#/components/schemas/${name}` });
    const schemas = {
      Big: { properties: Object.fromEntries(times((i) => [`x${i}`, { type: "string", default: 5, enum: times((k) => k).slice(0, 5) }])), required: times((i) => `y${i}`) },
      Choice: { required: ["z"], oneOf: times((i) => S(`S${i}`)) },
      ...Object.fromEntries(times((i) => [`S${i}`, { allOf: [S("Big"), S("Choice"), { ...S(`S${(i + 1) % many}`) }, { properties: { [`x${i}`]: { required: ["a"] }, n: { allOf: [S(`S${(i * 7) % many}`), S(`S${(i * 11) % many}`)] } } }] }])),
      ...Object.fromEntries(times((i) => [`T${i}`, { allOf: [S("Big"), { properties: { [`x${i}`]: { required: ["a"] }, n: { allOf: [S(`T${(i * 7) % many}`), S(`T${(i * 11 + 1) % many}`)] } } }] }])),
    };
    const paths = Object.fromEntries(times((i) => [`/a${i}`, { get: { responses: { 200: { description: "", content: { "application/json": { schema: { anyOf: [S(`S${i}`), S(`T${i}`)] } } } }, 429: { description: `rate-limit-${"rate-limit-1,1,".repeat(3)}`, content: { "application/json": { schema: S(`T${i}`) } } } } } }]));
    const host = new MemoryHost({ "mem:///a.json": JSON.stringify({ openapi: "3.1.0", info: { title: "A", version: "1" }, paths, components: { schemas } }) });
    const time = async (more: object) => {
      const start = performance.now();
      const { issues } = await check([{ id: "a", entry: "mem:///a.json" }], { host, packs, ...more });
      assert.deepEqual(issues.filter((i) => i.message.includes("crashed")), []);
      return performance.now() - start;
    };
    const without = await time({});
    const more = (await time({ recommended: true, optional: ["agents"] })) - without;
    assert.ok(more < Math.max(3000, 7 * without), `${more.toFixed(0)} ms more than without the rules (${without.toFixed(0)} ms)`);
  });

  it("thousands of schemas that share a very long list of required names, for apiward:recommended", async () => {
    const many = 8000;
    const times = <T>(make: (i: number) => T) => Array.from({ length: many }, (_, i) => make(i));
    const S = (name: string) => ({ $ref: `#/components/schemas/${name}` });
    const schemas = { Big: { required: times((i) => `y${i}`) }, ...Object.fromEntries(times((i) => [`S${i}`, { allOf: [S("Big"), { description: "x" }] }])) };
    const paths = { "/a": { get: { responses: { 200: { description: "", content: { "application/json": { schema: { anyOf: times((i) => S(`S${i}`)) } } } } } } } };
    const host = new MemoryHost({ "mem:///a.json": JSON.stringify({ openapi: "3.1.0", info: { title: "A", version: "1" }, paths, components: { schemas } }) });
    const time = async (recommended: boolean) => {
      const start = performance.now();
      const { issues } = await check([{ id: "a", entry: "mem:///a.json" }], { host, packs, recommended });
      return { ms: performance.now() - start, issues };
    };
    const without = await time(false);
    const more = await time(true);
    assert.ok(more.issues.some((i) => i.message.startsWith("`required` wasn't checked in all schemas")));
    assert.ok(more.ms - without.ms < Math.max(1500, 7 * without.ms), `${without.ms.toFixed(0)} ms, and ${more.ms.toFixed(0)} ms with the rules`);
  });

  it("circles of lists that are put together, and callbacks inside each other, for apiward:recommended", async () => {
    const S = (name: string) => ({ $ref: `#/components/schemas/${name}` });
    const circle = (letter: string, size: number, make: (next: object) => object) => Object.fromEntries(Array.from({ length: size }, (_, i) => [`${letter}${i}`, make(S(`${letter}${(i + 1) % size}`))]));
    const list = (items: object) => ({ type: "array", items });
    const beside = (next: object) => ({ ...next, title: "x", required: ["a"] });
    const schemas = { ...circle("A", 5000, list), ...circle("B", 5001, list), ...circle("C", 5000, beside), ...circle("D", 5000, (then) => ({ then })), ...circle("E", 10_000, (next) => next) };
    const answer = (schema: object) => ({ description: "", content: { "application/json": { schema } } });
    const deep = 10_000;
    const callbacks = Object.fromEntries(Array.from({ length: deep }, (_, i) => [`c${i}`, { "{$url}": { post: { responses: {}, callbacks: { next: { $ref: `#/components/callbacks/c${(i + 1) % deep}` } } } } }]));
    const all = { A: { allOf: [S("A0"), S("B0")] }, C: S("C0"), D: S("D0"), E: S("E0") };
    const paths = { "/a": { post: { responses: Object.fromEntries(Object.values(all).map((s, i) => [String(200 + i), answer(s)])), callbacks: { c: { $ref: "#/components/callbacks/c0" } } } } };
    const host = new MemoryHost({ "mem:///a.json": JSON.stringify({ openapi: "3.1.0", info: { title: "A", version: "1" }, paths, components: { schemas, callbacks } }) });
    const ids = ["required-property-described", "returned-property-described"].map((r) => `apiward/${r}`);
    const time = async (severity: "off" | "warn") => {
      const start = performance.now();
      const { issues } = await check([{ id: "a", entry: "mem:///a.json" }], { host, packs, recommended: true, overrides: new Map(ids.map((id) => [id, severity])) });
      assert.deepEqual(issues.filter((i) => ids.includes(i.ruleId) && i.message.includes("crashed")), []);
      return performance.now() - start;
    };
    const without = await time("off");
    const more = (await time("warn")) - without;
    assert.ok(more < Math.max(4000, 7 * without), `${more.toFixed(0)} ms more than without the rules (${without.toFixed(0)} ms)`);
  });

  it("thousands of references to one that has a very large object beside it", async () => {
    const wide = { $ref: "#/components/schemas/T", ...Object.fromEntries(Array.from({ length: 100_000 }, (_, i) => [`x-${i}`, 0])) };
    const properties = Object.fromEntries(Array.from({ length: 10_000 }, (_, i) => [`p${i}`, { $ref: "#/components/schemas/N" }]));
    const text = JSON.stringify({ openapi: "3.1.0", info: { title: "A", version: "1" }, paths: { "/a": { get: { responses: { 200: { description: "", content: { "application/json": { schema: { properties } } } } } } } }, components: { schemas: { N: wide, T: { type: "string" } } } });
    const start = performance.now();
    const { issues } = await check([{ id: "a", entry: "mem:///a.json" }], { host: new MemoryHost({ "mem:///a.json": text }), packs: [openapiPack], recommended: true });
    const ms = performance.now() - start;
    assert.ok(!issues.some((i) => i.message.includes("crashed")));
    assert.ok(ms < 3000, `${ms.toFixed(0)} ms`);
  });
});
