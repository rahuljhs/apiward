// Breaking-change detection on real revision pairs of large public specs (FR-BC-1/2, NFR-PERF).
// Downloads pinned revisions into bench/specs/ (gitignored), verifies sha256, diffs each pair and
// prints counts, timings and a sample of breaking changes to spot-check.
//
//   node scripts/diff-corpus.ts            # all pairs
//   node scripts/diff-corpus.ts github     # one pair; add --all to print every breaking change
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { diffApis, type Host } from "@apiward/engine";
import { openapiChangeCatalog } from "../packages/format-openapi/src/diff/catalog.ts";
import { openapiPack } from "../packages/format-openapi/src/index.ts";

interface Revision {
  readonly url: string;
  readonly sha256: string;
}

interface Pair {
  readonly name: string;
  readonly before: Revision;
  readonly after: Revision;
  readonly budgetMs: number;
}

const GH = "https://raw.githubusercontent.com/github/rest-api-description";
const GH_FILE = "descriptions/api.github.com/api.github.com.json";
const STRIPE = "https://raw.githubusercontent.com/stripe/openapi";

const PAIRS: readonly Pair[] = [
  {
    name: "github",
    // 2026-09-12 → 2026-12-17
    before: { url: `${GH}/e16cc2584c6d32e8cd4d461759e1475e79327d6c/${GH_FILE}`, sha256: "4340ac8202faa2cfe78eee40e0ff38fd08375ed6ed8507bfc43f720f0ee6df95" },
    after: { url: `${GH}/81c2315b3b752923384c3353459dba3721d09191/${GH_FILE}`, sha256: "c6a9be5da106f8ccedfac5cec05f3a42fa4b37f8b5a47d1a55732e9eabbe5edc" },
    budgetMs: 3000,
  },
  {
    name: "stripe",
    // 2026-03-17 → 2026-09-29
    before: { url: `${STRIPE}/cfe95bf4b8074b8d8957b8ed9b10988e4fa0d9c3/openapi/spec3.json`, sha256: "28f3e5b3965b3fd9cdb28d813f80a8607c2f44af3f267b8e9fa1f6cdf579d113" },
    after: { url: `${STRIPE}/bcfd59f49dcac84a84d63d304c62793dff6e5916/openapi/spec3.json`, sha256: "7cff4cc46d0654101a36a3302f7544640f5f73e4f3cad6f264f0e23c19fa1776" },
    budgetMs: 3000,
  },
];

const dir = fileURLToPath(new URL("../bench/specs/", import.meta.url));
mkdirSync(dir, { recursive: true });
const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

async function fetchPinned(name: string, rev: Revision): Promise<string | undefined> {
  const path = `${dir}${name}.json`;
  if (existsSync(path) && (rev.sha256 === "" || sha256(readFileSync(path)) === rev.sha256)) return path;
  const res = await fetch(rev.url);
  if (!res.ok) {
    console.error(`✖ ${name}: HTTP ${res.status} for ${rev.url}`);
    return undefined;
  }
  const data = new Uint8Array(await res.arrayBuffer());
  const actual = sha256(data);
  if (rev.sha256 !== "" && actual !== rev.sha256) {
    console.error(`✖ ${name}: sha256 mismatch (expected ${rev.sha256}, got ${actual})`);
    return undefined;
  }
  if (rev.sha256 === "") console.log(`  ${name}: sha256 ${actual} (pin this)`);
  writeFileSync(path, data);
  return path;
}

const host: Host = { readText: (uri) => readFile(new URL(uri), "utf8") };
const pack = { ...openapiPack, diff: openapiChangeCatalog };
const only = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const printAll = process.argv.includes("--all");
let failed = false;

for (const pair of PAIRS) {
  if (only.length > 0 && !only.includes(pair.name)) continue;
  const b = await fetchPinned(`diff-${pair.name}-before`, pair.before);
  const a = await fetchPinned(`diff-${pair.name}-after`, pair.after);
  if (b === undefined || a === undefined) {
    failed = true;
    continue;
  }
  const t0 = performance.now();
  const before = await pack.assemble(pathToFileURL(b).href, host);
  const after = await pack.assemble(pathToFileURL(a).href, host);
  const t1 = performance.now();
  const result = diffApis(before, after, pack);
  const t2 = performance.now();
  const total = t2 - t0;
  const byKind = new Map<string, number>();
  for (const c of result.changes) byKind.set(`${c.class} ${c.kind}`, (byKind.get(`${c.class} ${c.kind}`) ?? 0) + 1);
  const ok = total <= pair.budgetMs && result.toolErrors.length === 0;
  if (!ok) failed = true;
  const s = result.summary;
  console.log(
    `${ok ? "✔" : "✖"} ${pair.name}: ${s.breaking} breaking, ${s.risky} risky, ${s.safe} safe · parse+assemble ${Math.round(t1 - t0)} ms, diff ${Math.round(t2 - t1)} ms (budget ${pair.budgetMs} ms)`,
  );
  for (const e of result.toolErrors) console.log(`  tool error: ${e}`);
  for (const [k, n] of [...byKind].sort((x, y) => y[1] - x[1])) console.log(`    ${String(n).padStart(6)}  ${k}`);
  const breaking = result.changes.filter((c) => c.class === "breaking");
  const sample = printAll ? breaking : breaking.filter((_, i) => i % Math.max(1, Math.floor(breaking.length / 12)) === 0).slice(0, 12);
  if (sample.length > 0) console.log(`  ${printAll ? "all" : "sample of"} breaking changes:`);
  for (const c of sample) console.log(`    - [${c.kind}] ${c.message}  (${c.after?.pointer ?? c.before?.pointer})`);
}
if (failed) process.exitCode = 1;
