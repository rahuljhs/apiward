// Compares Apiward's breaking-change verdicts with oasdiff's on its case registry (vendored data).
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { diffApis, parseYaml, toValue, type Host } from "@apiward/engine";
import { openapiChangeCatalog } from "../src/diff/catalog.ts";
import { openapiPack } from "../src/index.ts";

const CASES = new URL("../../../vendor/oasdiff-cases/cases/", import.meta.url);
const DIFFERENCES = JSON.parse(readFileSync(new URL("./fixtures/diff/oasdiff-differences.json", import.meta.url), "utf8")) as {
  cases: Record<string, { oasdiff: string; apiward: string; reason: string }>;
};

const host: Host = { readText: (uri) => readFile(new URL(uri), "utf8") };
const pack = { ...openapiPack, diff: openapiChangeCatalog };

interface CaseFile {
  description: string;
  options?: unknown;
  changes?: { id: string; level: string }[];
}

function cases(): string[] {
  const out: string[] = [];
  for (const group of readdirSync(CASES, { withFileTypes: true })) {
    if (!group.isDirectory()) continue;
    for (const c of readdirSync(new URL(`${group.name}/`, CASES), { withFileTypes: true })) {
      if (c.isDirectory() && existsSync(new URL(`${group.name}/${c.name}/case.yaml`, CASES))) out.push(`${group.name}/${c.name}`);
    }
  }
  return out.sort();
}

describe("oasdiff case registry (breaking or not)", () => {
  const all = cases();

  it("has the vendored cases", () => {
    assert.ok(all.length >= 600, `found ${all.length} cases`);
  });

  let agree = 0;
  let compared = 0;
  for (const id of all) {
    const dir = new URL(`${id}/`, CASES);
    const spec = toValue(parseYaml(readFileSync(new URL("case.yaml", dir), "utf8"), "mem:///case.yaml").doc!.root) as CaseFile;
    if (spec.options !== undefined) continue; // needs oasdiff options or several files per side
    it(id, async () => {
      const before = await pack.assemble(pathToFileURL(new URL("base.yaml", dir).pathname).href, host);
      const after = await pack.assemble(pathToFileURL(new URL("revision.yaml", dir).pathname).href, host);
      const result = diffApis(before, after, pack);
      assert.deepEqual(result.toolErrors, []);
      const theirs = (spec.changes ?? []).some((c) => c.level === "error");
      const ours = result.summary.breaking > 0;
      compared++;
      const known = DIFFERENCES.cases[id];
      if (known === undefined) {
        const detail = result.changes.map((c) => `${c.class} ${c.kind}: ${c.message}`).join("\n");
        assert.equal(ours, theirs, `${spec.description}\noasdiff: ${(spec.changes ?? []).map((c) => `${c.level} ${c.id}`).join(", ")}\napiward:\n${detail}`);
        agree++;
      } else {
        assert.notEqual(ours, theirs, `${id} now agrees with oasdiff: remove it from oasdiff-differences.json`);
      }
    });
  }

  it("agrees on at least 85% of the cases it compares", () => {
    if (compared === 0) return;
    assert.ok(agree / compared >= 0.85, `${agree}/${compared}`);
  });
});

describe("properties of the diff, on every vendored spec", () => {
  /** The same value with every object's keys in the opposite order. */
  const reversed = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(reversed)
      : typeof v === "object" && v !== null
        ? Object.fromEntries(Object.entries(v).reverse().map(([k, x]) => [k, reversed(x)]))
        : v;

  it("a spec has no changes compared with itself, or with its keys reordered", async () => {
    let checked = 0;
    const failures: string[] = [];
    for (const id of cases()) {
      for (const name of ["base.yaml", "revision.yaml"]) {
        const url = new URL(`${id}/${name}`, CASES);
        if (!existsSync(url)) continue;
        const doc = parseYaml(readFileSync(url, "utf8"), url.href).doc;
        if (doc === undefined) continue;
        const reordered = JSON.stringify(reversed(toValue(doc.root)));
        const other: Host = { readText: async (uri) => (uri === url.href ? reordered : host.readText(uri)) };
        const spec = await pack.assemble(url.href, host);
        for (const [what, again] of [["itself", await pack.assemble(url.href, host)], ["reordered", await pack.assemble(url.href, other)]] as const) {
          const { changes } = diffApis(spec, again, pack);
          if (changes.length > 0) failures.push(`${id}/${name} vs ${what}: ${changes[0]?.message}`);
        }
        checked++;
      }
    }
    assert.ok(checked >= 1000, `checked ${checked} specs`);
    assert.deepEqual(failures, []);
  });
});
