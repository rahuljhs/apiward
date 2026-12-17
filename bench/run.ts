// Performance budgets (NFR-PERF-1/2): each spec is checked in a fresh process
// so time and peak memory are measured cold, as a CI run would see them.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

interface SpecEntry {
  name: string;
  budget: { ms: number; mb: number };
}

interface Measurement {
  ms: number;
  mb: number;
  parseMs: number;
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
    console.log(JSON.stringify({ ms, mb: process.resourceUsage().maxRSS / 1024, parseMs: ms, issues: 0, nodes: 0 }));
  } else {
    const { check } = await import("@apiward/engine");
    const { openapiPack } = await import("@apiward/format-openapi");
    const { NodeHost } = await import("../packages/cli/src/node-host.ts");
    const result = await check([{ id: "bench", entry: pathToFileURL(path).href }], { host: new NodeHost(), packs: [openapiPack] });
    const ms = performance.now() - start;
    const api = result.apis[0];
    if (api && api.toolErrors.length > 0) throw new Error(api.toolErrors.join("; "));
    console.log(
      JSON.stringify({ ms, mb: process.resourceUsage().maxRSS / 1024, parseMs: 0, issues: result.issues.length, nodes: api?.stats.nodesVisited ?? 0 }),
    );
  }
} else {
  const { specs } = JSON.parse(readFileSync(`${benchDir}specs.json`, "utf8")) as { specs: SpecEntry[] };
  const measure = (path: string, mode: string): Measurement => {
    const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "--child", path, mode], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(`benchmark child failed for ${path}:\n${r.stderr}`);
    return JSON.parse(r.stdout.trim().split("\n").pop() as string) as Measurement;
  };

  const rows: string[][] = [["spec", "size", "JSON.parse", "apiward check", "peak memory", "budget", "nodes", "issues", ""]];
  let breached = false;
  for (const spec of specs) {
    const path = `${benchDir}specs/${spec.name}.json`;
    if (!existsSync(path)) {
      console.error(`✖ ${spec.name}: missing ${path}; run "npm run bench:fetch" first`);
      process.exitCode = 1;
      continue;
    }
    const size = `${(readFileSync(path).length / 1e6).toFixed(1)} MB`;
    const base = measure(path, "baseline");
    const m = measure(path, "check");
    const ok = m.ms < spec.budget.ms && m.mb < spec.budget.mb;
    if (!ok) breached = true;
    rows.push([
      spec.name,
      size,
      `${base.ms.toFixed(0)} ms`,
      `${m.ms.toFixed(0)} ms`,
      `${m.mb.toFixed(0)} MB`,
      `< ${spec.budget.ms} ms, < ${spec.budget.mb} MB`,
      String(m.nodes),
      String(m.issues),
      ok ? "✔" : "✖ over budget",
    ]);
  }
  const widths = rows[0]!.map((_, c) => Math.max(...rows.map((r) => (r[c] ?? "").length)));
  for (const r of rows) console.log(r.map((cell, c) => cell.padEnd(widths[c] ?? 0)).join("  ").trimEnd());
  if (breached) {
    console.error("\n✖ Performance budget exceeded (NFR-PERF-1/2)");
    process.exitCode = 1;
  }
}
