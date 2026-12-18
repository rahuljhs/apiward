// Real-world conformance smoke test (FR-SC, Phase 3 "conformance corpus").
//
//   node scripts/corpus.ts fetch          download pinned specs into vendor/openapi-corpus/specs/ (gitignored)
//   node scripts/corpus.ts [run] [--json] [--only <name>]   check every spec and summarize
//
// Fails (exit 1) on a crashed rule, a tool error, or a syntax error in a spec
// that other parsers accept: those are Apiward bugs, not findings.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { check } from "@apiward/engine";
import { openapiPack } from "@apiward/format-openapi";
import { NodeHost } from "../packages/cli/src/node-host.ts";

interface SpecEntry {
  name: string;
  file: string;
  url: string;
  sha256: string;
  openapi: string;
  bytes: number;
}

const corpusDir = fileURLToPath(new URL("../vendor/openapi-corpus/", import.meta.url));
const specsDir = `${corpusDir}specs/`;
const { specs } = JSON.parse(readFileSync(`${corpusDir}manifest.json`, "utf8")) as { specs: SpecEntry[] };
const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

const args = process.argv.slice(2);
const command = args[0] === "fetch" || args[0] === "run" ? args.shift() : "run";
const asJson = args.includes("--json");
const only = args.includes("--only") ? args[args.indexOf("--only") + 1] : undefined;

if (command === "fetch") await fetchAll();
else await runAll();

async function fetchAll(): Promise<void> {
  mkdirSync(specsDir, { recursive: true });
  let failed = 0;
  let downloaded = 0;
  const queue = specs.filter((s) => !(existsSync(specsDir + s.file) && sha256(readFileSync(specsDir + s.file)) === s.sha256));
  const worker = async () => {
    for (let s = queue.shift(); s !== undefined; s = queue.shift()) {
      const res = await fetch(s.url);
      if (!res.ok) {
        console.error(`✖ ${s.name}: HTTP ${res.status}`);
        failed++;
        continue;
      }
      const data = new Uint8Array(await res.arrayBuffer());
      if (sha256(data) !== s.sha256) {
        console.error(`✖ ${s.name}: sha256 mismatch`);
        failed++;
        continue;
      }
      writeFileSync(specsDir + s.file, data);
      downloaded++;
    }
  };
  await Promise.all(Array.from({ length: 8 }, worker));
  console.log(`${downloaded} downloaded, ${specs.length - downloaded - failed} already present, ${failed} failed`);
  if (failed > 0) process.exitCode = 1;
}

interface Row {
  name: string;
  openapi: string;
  mb: number;
  ms: number;
  errors: number;
  warnings: number;
  infos: number;
  crashes: string[];
  toolErrors: string[];
  syntax: string[];
  unsupported: boolean;
}

async function runAll(): Promise<void> {
  const host = new NodeHost();
  const rows: Row[] = [];
  const perRule = new Map<string, number>();
  const missing = specs.filter((s) => !existsSync(specsDir + s.file));
  if (missing.length > 0) {
    console.error(`${missing.length} specs missing; run: node scripts/corpus.ts fetch`);
    process.exitCode = 1;
    return;
  }
  for (const s of specs) {
    if (only !== undefined && s.name !== only) continue;
    const start = performance.now();
    const result = await check([{ id: s.name, entry: pathToFileURL(specsDir + s.file).href }], { host, packs: [openapiPack] });
    const ms = performance.now() - start;
    const api = result.apis[0];
    const row: Row = {
      name: s.name,
      openapi: s.openapi,
      mb: s.bytes / 1e6,
      ms,
      errors: 0,
      warnings: 0,
      infos: 0,
      crashes: [],
      toolErrors: [...(api?.toolErrors ?? [])],
      syntax: [],
      unsupported: false,
    };
    for (const i of result.issues) {
      perRule.set(i.ruleId, (perRule.get(i.ruleId) ?? 0) + 1);
      if (i.ruleId === "apiward/rule-crashed") row.crashes.push(i.message);
      else if (i.ruleId === "apiward/unsupported-version") row.unsupported = true;
      else if (i.category === "syntax") row.syntax.push(`${i.ruleId} ${i.location.range.start.line}:${i.location.range.start.column} ${i.message}`);
      if (i.severity === "error") row.errors++;
      else if (i.severity === "warn") row.warnings++;
      else row.infos++;
    }
    rows.push(row);
  }

  const bugs = rows.filter((r) => r.crashes.length > 0 || r.toolErrors.length > 0 || r.syntax.length > 0);
  const total = rows.reduce((t, r) => t + r.ms, 0);
  const summary = {
    specs: rows.length,
    clean: rows.filter((r) => r.errors === 0 && r.warnings === 0).length,
    withErrors: rows.filter((r) => r.errors > 0 && !r.unsupported).length,
    unsupported: rows.filter((r) => r.unsupported).map((r) => `${r.name} (${r.openapi})`),
    crashes: rows.reduce((n, r) => n + r.crashes.length, 0),
    totalMs: Math.round(total),
    slowest: rows.toSorted((a, b) => b.ms - a.ms).slice(0, 5).map((r) => `${r.name} ${r.mb.toFixed(1)} MB ${Math.round(r.ms)} ms`),
    perRule: Object.fromEntries([...perRule].sort((a, b) => b[1] - a[1])),
    bugs: bugs.map((r) => ({ name: r.name, crashes: r.crashes, toolErrors: r.toolErrors, syntax: r.syntax.slice(0, 3) })),
  };

  if (asJson) {
    console.log(JSON.stringify({ summary, rows }, null, 2));
  } else {
    console.log(`${summary.specs} specs in ${(total / 1000).toFixed(1)} s · ${summary.clean} clean · ${summary.withErrors} with errors · ${summary.unsupported.length} unsupported version`);
    console.log(`slowest: ${summary.slowest.join(" · ")}`);
    console.log("findings per rule:");
    for (const [rule, n] of Object.entries(summary.perRule)) console.log(`  ${String(n).padStart(6)}  ${rule}`);
    for (const b of summary.bugs) console.log(`✖ ${b.name}: ${[...b.crashes, ...b.toolErrors, ...b.syntax].join(" | ")}`);
    console.log(bugs.length === 0 ? "✔ no crashes, tool errors or syntax errors" : `✖ ${bugs.length} specs hit Apiward bugs`);
  }
  if (bugs.length > 0) process.exitCode = 1;
}
