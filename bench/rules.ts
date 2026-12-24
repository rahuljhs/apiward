// What a team's own rules may cost: 20 rules translated from public Spectral rulesets, on GitHub's spec.
// Not a test, because tests run beside each other, and then this measures the others too.
//
//   node bench/rules.ts [--budget 300]
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { NodeHost } from "../packages/cli/src/node-host.ts";
import { compileRules } from "../packages/engine/src/custom/index.ts";
import { check, parseYaml } from "../packages/engine/src/index.ts";
import { openapiPack } from "../packages/format-openapi/src/index.ts";

const { values } = parseArgs({ options: { budget: { type: "string", default: "300" } } });
const budget = Number(values.budget);
if (!(budget > 0)) throw new Error("--budget is a number of milliseconds");
const spec = new URL("specs/github.json", import.meta.url);
if (!existsSync(spec)) {
  console.error('✖ github: missing; run "npm run bench:fetch" first');
  process.exit(1);
}

const file = new URL("../packages/engine/test/fixtures/custom/translated-rulesets.yaml", import.meta.url);
const root = parseYaml(readFileSync(fileURLToPath(file), "utf8"), file.href).doc!.root;
const node = root.kind === "object" ? root.entries.find((e) => e.key === "rules")!.value : root;
const { rules, errors } = await compileRules(node, { baseUri: file.href, formats: ["openapi"] });
if (errors.length > 0) throw new Error(errors.map((e) => e.message).join("; "));

const run = async (some: typeof rules) => {
  const start = performance.now();
  const { issues } = await check([{ id: "github", entry: spec.href }], { host: new NodeHost(), packs: [openapiPack], rules: some });
  if (issues.some((i) => i.ruleId === "apiward/rule-crashed")) throw new Error("a rule crashed, so its time says nothing");
  return performance.now() - start;
};
const middle = (times: number[]) => times.toSorted((a, b) => a - b)[times.length >> 1] as number;

// These two flag about 52,000 properties: their cost is that of reporting
const FLOOD = new Set(["azure/property-description", "azure/property-names-convention"]);
const twenty = rules.filter((r) => !FLOOD.has(r.meta.id)).slice(0, 20);
if (twenty.length !== 20) throw new Error(`there are ${twenty.length} rules, not 20`);
await run([]); // the first is slower: the code isn't compiled yet
await run(twenty);
const [without, having, all]: [number[], number[], number[]] = [[], [], []];
// In turns, so that a slow moment of the computer doesn't count for one side only
for (let i = 0; i < 5; i++) {
  without.push(await run([]));
  having.push(await run(twenty));
}
for (let i = 0; i < 3; i++) all.push(await run(rules));

const base = middle(without);
const added = middle(having) - base;
const ok = added < budget;
console.log(`github: ${base.toFixed(0)} ms without rules · 20 rules add ${added.toFixed(0)} ms (budget < ${budget} ms) ${ok ? "✔" : "✖"} · all ${rules.length} rules add ${(middle(all) - base).toFixed(0)} ms`);
if (!ok) {
  console.error("\n✖ Custom rules are over their budget");
  process.exitCode = 1;
}
