// Performance budgets (NFR-PERF-1/2): each spec is checked in a fresh process
// so time and peak memory are measured cold, as a CI run would see them.
// Then where that time goes, by stage, and the same for `diff`: medians of several runs, without a budget.
//
//   node bench/run.ts [--runs 5]
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { changed } from "./changed.ts";
import type { StageRun } from "./stages.ts";
import { median } from "./stopwatch.ts";

interface SpecEntry {
  name: string;
  budget: { ms: number; mb: number };
}

interface Measurement {
  ms: number;
  mb: number;
  issues: number;
  nodes: number;
}

const benchDir = fileURLToPath(new URL(".", import.meta.url));

if (process.argv[2] === "--child") {
  // Child mode: measure one spec and print JSON.
  const path = process.argv[3] as string;
  const mode = process.argv[4];
  const start = performance.now();
  if (mode === "baseline") {
    JSON.parse(readFileSync(path, "utf8"));
    const ms = performance.now() - start;
    console.log(JSON.stringify({ ms, mb: process.resourceUsage().maxRSS / 1024, issues: 0, nodes: 0 }));
  } else {
    const { check } = await import("@apiward/engine");
    const { openapiPack } = await import("@apiward/format-openapi");
    const { NodeHost } = await import("../packages/cli/src/node-host.ts");
    const result = await check([{ id: "bench", entry: pathToFileURL(path).href }], { host: new NodeHost(), packs: [openapiPack] });
    const ms = performance.now() - start;
    const api = result.apis[0];
    if (api && api.toolErrors.length > 0) throw new Error(api.toolErrors.join("; "));
    console.log(
      JSON.stringify({ ms, mb: process.resourceUsage().maxRSS / 1024, issues: result.issues.length, nodes: api?.stats.nodesVisited ?? 0 }),
    );
  }
} else {
  const { values } = parseArgs({ options: { runs: { type: "string", default: "5" } } });
  const runs = Number(values.runs);
  if (!Number.isInteger(runs) || runs < 1) throw new Error("--runs is a whole number from 1");
  const { specs } = JSON.parse(readFileSync(`${benchDir}specs.json`, "utf8")) as { specs: SpecEntry[] };
  const child = (script: string, ...args: string[]): unknown => {
    const r = spawnSync(process.execPath, [`${benchDir}${script}`, ...args], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(`benchmark child failed for ${args.join(" ")}:\n${r.stderr}`);
    return JSON.parse(r.stdout.trim().split("\n").pop() as string);
  };
  const measure = (path: string, mode: string) => child("run.ts", "--child", path, mode) as Measurement;
  const print = (rows: readonly string[][]) => {
    const widths = rows[0]!.map((_, c) => Math.max(...rows.map((r) => (r[c] ?? "").length)));
    for (const r of rows) console.log(r.map((cell, c) => cell.padEnd(widths[c] ?? 0)).join("  ").trimEnd());
  };
  const megabytes = (path: string) => `${(readFileSync(path).length / 1e6).toFixed(1)} MB`;

  const rows: string[][] = [["spec", "size", "JSON.parse", "apiward check", "peak memory", "budget", "nodes", "issues", ""]];
  const measured: { readonly name: string; readonly path: string }[] = [];
  let breached = false;
  for (const spec of specs) {
    const path = `${benchDir}specs/${spec.name}.json`;
    if (!existsSync(path)) {
      console.error(`✖ ${spec.name}: missing ${path}; run "npm run bench:fetch" first`);
      process.exitCode = 1;
      continue;
    }
    measured.push({ name: spec.name, path });
    const base = measure(path, "baseline");
    const m = measure(path, "check");
    const ok = m.ms < spec.budget.ms && m.mb < spec.budget.mb;
    if (!ok) breached = true;
    rows.push([
      spec.name,
      megabytes(path),
      `${base.ms.toFixed(0)} ms`,
      `${m.ms.toFixed(0)} ms`,
      `${m.mb.toFixed(0)} MB`,
      `< ${spec.budget.ms} ms, < ${spec.budget.mb} MB`,
      String(m.nodes),
      String(m.issues),
      ok ? "✔" : "✖ over budget",
    ]);
  }
  print(rows);
  if (breached) {
    console.error("\n✖ Performance budget exceeded (NFR-PERF-1/2)");
    process.exitCode = 1;
  }

  // Fresh processes again, in turns, so that a slow moment of the computer doesn't count for one kind of run only
  const folder = mkdtempSync(join(tmpdir(), "apiward-bench-"));
  try {
    const all = measured.map(({ name, path }) => {
      const next = join(folder, `${name}.json`);
      writeFileSync(next, JSON.stringify(changed(JSON.parse(readFileSync(path, "utf8"))), null, 2));
      const [check, recommended, custom, diff]: [StageRun[], StageRun[], StageRun[], StageRun[]] = [[], [], [], []];
      for (let i = 0; i < runs; i++) {
        check.push(child("stages.ts", "check", path) as StageRun);
        recommended.push(child("stages.ts", "recommended", path) as StageRun);
        custom.push(child("stages.ts", "custom", path) as StageRun);
        diff.push(child("stages.ts", "diff", path, next) as StageRun);
      }
      return { name, size: megabytes(path), nextSize: megabytes(next), check, recommended, custom, diff };
    });

    const summary = (times: readonly number[]) => {
      const [middle, least, most] = [median(times), Math.min(...times), Math.max(...times)].map((n) => (Math.abs(n) < 9.95 ? n.toFixed(1) : n.toFixed(0)));
      return `${middle} (${least} to ${most})`;
    };
    const time = (run: StageRun, stage: string) => run.ms[stage] ?? 0;
    const total = (run: StageRun) => Object.values(run.ms).reduce((sum, ms) => sum + ms, 0);
    const added = (more: readonly StageRun[], base: readonly StageRun[]) => summary(more.map((run, i) => time(run, "rules") - time(base[i] as StageRun, "rules")));
    const stages = (names: Readonly<Record<string, string>>, of: (spec: (typeof all)[number]) => readonly StageRun[]) => [
      ...Object.entries(names).map(([stage, name]) => [`  ${name}`, ...all.map((spec) => summary(of(spec).map((run) => time(run, stage))))]),
      ["  together", ...all.map((spec) => summary(of(spec).map(total)))],
    ];
    if (all.length > 0) {
      console.log(`\nWhere the time goes, in ms: the median of ${runs} cold runs (fastest to slowest). No budgets.\n`);
      print([
        ["apiward check", ...all.map((spec) => `${spec.name}, ${spec.size}`)],
        ...stages({ load: "load Apiward", read: "read the file", parse: "parse", assemble: "references and graph", rules: "compliance and schemas", issues: "waivers and order", report: "report" }, (spec) => spec.check),
        ["more in the same walk, with"],
        ["  recommended rules", ...all.map((spec) => added(spec.recommended, spec.check))],
        ["  20 custom rules", ...all.map((spec) => added(spec.custom, spec.check))],
        [],
        ["apiward diff", ...all.map((spec) => `${spec.name}, ${spec.size} and ${spec.nextSize}, ${spec.diff[0]?.found} changes`)],
        ...stages({ load: "load Apiward", read: "read both files", parse: "parse both", assemble: "references and graphs", compare: "compare", classify: "classify and locate", report: "report" }, (spec) => spec.diff),
      ]);
    }
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}
