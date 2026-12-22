import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseRange } from "../../engine/src/project/semver.ts";
import { check, MemoryHost } from "@apiward/engine";
import { findPrefixes } from "@apiward/format-openapi";
import { normalizeTemplate } from "../../format-openapi/src/diff/catalog.ts";
import { packs } from "../src/runner.ts";

/** Text built to make regular expressions backtrack. Each is read in about the time it takes to read it (code scanning alerts). */
const MB = 1_000_000;
const quick = (what: string, run: () => unknown) => {
  const start = performance.now();
  run();
  const ms = performance.now() - start;
  assert.ok(ms < 1000, `${what}: ${ms.toFixed(0)} ms`);
};

describe("text made to be slow", () => {
  it("is recognised (or not) at once by every format", () => {
    for (const text of ['""'.repeat(MB / 2), '"""'.repeat(MB / 3), "#\n".repeat(MB / 2), " ".repeat(MB), "{".repeat(MB)])
      for (const pack of packs) quick(`${pack.id} ${JSON.stringify(text.slice(0, 6))}…`, () => pack.detect(`mem:///${"?".repeat(MB)}`, text));
  });

  it("thousands of Kong plugins for thousands of routes", async () => {
    const many = 5000;
    const header = { name: "X", in: "header", required: true, schema: { enum: Array.from({ length: 1000 }, (_, i) => String(i)) } };
    const paths = Object.fromEntries(Array.from({ length: many }, (_, i) => [`/p${i}`, { get: { responses: { 200: { description: "OK" } }, ...(i < 5 ? { parameters: [header, { ...header, name: "Y" }, { ...header, name: "Z" }] } : {}) } }]));
    const api = { openapi: "3.0.3", info: { title: "A", version: "1" }, servers: [{ url: "https://a.internal" }], security: [{ k: [] }], paths };
    const plugins = Array.from({ length: many }, (_, i) => ({ name: `key-auth-${i}`, route: `a_p${i % 2 === 0 ? i : `${i}x`}_get${i % 7 === 0 ? "_0" : ""}` }));
    const host = new MemoryHost({ "mem:///a.json": JSON.stringify(api), "mem:///k.json": JSON.stringify({ plugins }) });
    const time = async (companions: string[]) => {
      const start = performance.now();
      await check([{ id: "a", entry: "mem:///a.json", companions }], { host, packs, optional: ["kong"] });
      return performance.now() - start;
    };
    const without = await time([]);
    const ms = (await time(["mem:///k.json"])) - without;
    assert.ok(ms < 1500, `${ms.toFixed(0)} ms more than without the file (${without.toFixed(0)} ms)`);
  });

  it("paths, ranges and base paths too", () => {
    quick("template", () => normalizeTemplate("{".repeat(MB)));
    quick("prefixes", () => findPrefixes([`/${"{".repeat(MB)}`], ["/a"]));
    quick("range", () => parseRange(`${" ".repeat(MB)}x`));
    for (const text of ['"\\'.repeat(MB / 2), '"'.repeat(MB), `${'"""'.repeat(MB / 3)}${"#".repeat(MB)}`])
      for (const pack of packs) quick(`${pack.id} file role`, () => pack.fileRole?.(text));
  });
});
