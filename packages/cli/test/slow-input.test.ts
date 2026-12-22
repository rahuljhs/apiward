import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseRange } from "../../engine/src/project/semver.ts";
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

  it("paths, ranges and base paths too", () => {
    quick("template", () => normalizeTemplate("{".repeat(MB)));
    quick("prefixes", () => findPrefixes([`/${"{".repeat(MB)}`], ["/a"]));
    quick("range", () => parseRange(`${" ".repeat(MB)}x`));
    for (const text of ['"\\'.repeat(MB / 2), '"'.repeat(MB), `${'"""'.repeat(MB / 3)}${"#".repeat(MB)}`])
      for (const pack of packs) quick(`${pack.id} file role`, () => pack.fileRole?.(text));
  });
});
