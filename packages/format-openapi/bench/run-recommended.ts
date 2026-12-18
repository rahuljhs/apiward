// Runs the apiward:recommended rules on spec files and prints findings per rule.
// Usage: node packages/format-openapi/bench/run-recommended.ts <spec>... [--show <rule>] [--samples N]
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { check, HostError, type Host } from "@apiward/engine";
import { openapiPack } from "../src/index.ts";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { show: { type: "string" }, samples: { type: "string", default: "8" }, json: { type: "boolean" } },
});

const host: Host = {
  async readText(uri) {
    try {
      return await readFile(new URL(uri), "utf8");
    } catch {
      throw new HostError("not-found", uri);
    }
  },
};

const totals = new Map<string, number>();
const perSpec: Record<string, Record<string, number>> = {};
for (const file of positionals) {
  const entry = pathToFileURL(file).href;
  const name = file.split("/").pop() ?? file;
  const t0 = performance.now();
  const base = await check([{ id: name, entry }], { host, packs: [openapiPack] });
  const t1 = performance.now();
  const withRec = await check([{ id: name, entry }], { host, packs: [openapiPack], recommended: true });
  const t2 = performance.now();
  const counts: Record<string, number> = {};
  for (const i of withRec.issues) {
    if (!i.ruleId.startsWith("apiward/") || i.ruleId === "apiward/yaml-ambiguous-scalar") continue;
    counts[i.ruleId] = (counts[i.ruleId] ?? 0) + 1;
    totals.set(i.ruleId, (totals.get(i.ruleId) ?? 0) + 1);
  }
  perSpec[name] = counts;
  const crashes = withRec.issues.filter((i) => i.ruleId === "apiward/rule-crashed");
  console.log(
    `${name.padEnd(48)} base ${(t1 - t0).toFixed(0).padStart(5)} ms  +rec ${(t2 - t1).toFixed(0).padStart(5)} ms  ${Object.values(counts).reduce((a, b) => a + b, 0)} findings${crashes.length ? `  CRASHES: ${crashes.map((c) => c.message).join("; ")}` : ""}`,
  );
  if (values.show) {
    const shown = withRec.issues.filter((i) => i.ruleId === values.show).slice(0, Number(values.samples));
    for (const i of shown) console.log(`    ${i.location.range.start.line}:${i.location.range.start.column} ${i.location.pointer}  ${i.message}`);
  }
}
console.log("\nrule totals:");
for (const [rule, n] of [...totals].sort((a, b) => b[1] - a[1])) {
  const specs = Object.values(perSpec).filter((c) => (c[rule] ?? 0) > 0).length;
  console.log(`  ${rule.padEnd(42)} ${String(n).padStart(7)}  in ${specs}/${positionals.length} specs`);
}
if (values.json) console.log(JSON.stringify(perSpec, null, 1));
