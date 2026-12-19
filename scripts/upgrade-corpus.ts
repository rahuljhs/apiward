// Upgrades every real spec of the corpus and checks the result: no new errors, nothing that
// changes for clients, and comments kept.
//
//   node scripts/upgrade-corpus.ts [--only <name>] [--part 1/4]
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { MemoryHost } from "@apiward/engine";
import { upgradesFrom } from "@apiward/format-openapi";
import { planUpgrade } from "../packages/cli/src/upgrade.ts";

const dir = fileURLToPath(new URL("../vendor/openapi-corpus/", import.meta.url));
const { specs } = JSON.parse(readFileSync(`${dir}manifest.json`, "utf8")) as { specs: { name: string; file: string; openapi: string; bytes: number }[] };
const option = (name: string) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined);
const only = option("--only");
const [part = 1, parts = 1] = (option("--part") ?? "1/1").split("/").map(Number);

/** What a later version is stricter about. The mistake was there before, and only a person knows the answer. */
const STRICTER = new Set(["oas3.1/server-variables-valid", "oas3.2/server-variables-valid", "oas3.2/discriminator-default-mapping"]);

let count = 0;
let problems = 0;
let ms = 0;
for (const [i, spec] of [...specs].sort((a, b) => b.bytes - a.bytes).entries()) {
  if ((only !== undefined && spec.name !== only) || i % parts !== part - 1 || upgradesFrom(spec.openapi).length === 0) continue;
  if (!existsSync(`${dir}specs/${spec.file}`)) throw new Error(`${spec.file} is missing; run: node scripts/corpus.ts fetch`);
  const uri = `file:///${spec.file}`;
  let text = readFileSync(`${dir}specs/${spec.file}`, "utf8").replace(/^\uFEFF/, "");
  for (const to of upgradesFrom(spec.openapi)) {
    const start = performance.now();
    const plan = await planUpgrade(uri, new MemoryHost({ [uri]: text }), to);
    ms += performance.now() - start;
    const found: string[] = [];
    if ("reason" in plan) found.push(plan.reason);
    else {
      const [file] = plan.upgrade.files;
      if (file?.kept !== true) found.push("comments lost");
      for (const e of plan.newErrors) if (!STRICTER.has(e.ruleId)) found.push(`new error: ${e.ruleId} ${e.location.pointer} ${e.message}`);
      // In 2.0, a response with examples and no `schema` officially has no content
      for (const c of plan.diff.changes) if (!(plan.from === "2.0" && c.kind === "media-type-added")) found.push(`${c.class}: ${c.message}`);
      text = file?.after ?? text;
    }
    count++;
    problems += found.length;
    if (found.length > 0) console.error(`✖ ${spec.name} to ${to}: ${found.length}\n${found.slice(0, 5).map((f) => `    ${f.slice(0, 300)}`).join("\n")}`);
  }
}
console.log(`${problems === 0 ? "✔" : "✖"} ${count} upgrades in ${(ms / 1000).toFixed(1)} s (with checks), ${problems} problems`);
if (problems > 0) process.exitCode = 1;
