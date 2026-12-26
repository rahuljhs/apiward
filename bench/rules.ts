// What a team's own rules may cost: 20 rules translated from public Spectral rulesets, on GitHub's spec.
// Not a test, because tests run beside each other, and then this measures the others too.
//
//   node bench/rules.ts [--budget 300]
import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import { NodeHost } from "../packages/cli/src/node-host.ts";
import { check, type Rule } from "../packages/engine/src/index.ts";
import { openapiPack } from "../packages/format-openapi/src/index.ts";
import { customRules } from "./custom-rules.ts";
import { median } from "./stopwatch.ts";

const { values } = parseArgs({ options: { budget: { type: "string", default: "300" } } });
const budget = Number(values.budget);
if (!(budget > 0)) throw new Error("--budget is a number of milliseconds");
const spec = new URL("specs/github.json", import.meta.url);
if (!existsSync(spec)) {
  console.error('✖ github: missing; run "npm run bench:fetch" first');
  process.exit(1);
}

const { all: rules, twenty } = await customRules();

const run = async (some: readonly Rule[]) => {
  const start = performance.now();
  const { issues } = await check([{ id: "github", entry: spec.href }], { host: new NodeHost(), packs: [openapiPack], rules: some });
  if (issues.some((i) => i.ruleId === "apiward/rule-crashed")) throw new Error("a rule crashed, so its time says nothing");
  return performance.now() - start;
};
await run([]); // the first is slower: the code isn't compiled yet
await run(twenty);
const [without, having, all]: [number[], number[], number[]] = [[], [], []];
// In turns, so that a slow moment of the computer doesn't count for one side only
for (let i = 0; i < 5; i++) {
  without.push(await run([]));
  having.push(await run(twenty));
}
for (let i = 0; i < 3; i++) all.push(await run(rules));

const base = median(without);
const added = median(having) - base;
const ok = added < budget;
console.log(`github: ${base.toFixed(0)} ms without rules · 20 rules add ${added.toFixed(0)} ms (budget < ${budget} ms) ${ok ? "✔" : "✖"} · all ${rules.length} rules add ${(median(all) - base).toFixed(0)} ms`);
if (!ok) {
  console.error("\n✖ Custom rules are over their budget");
  process.exitCode = 1;
}
