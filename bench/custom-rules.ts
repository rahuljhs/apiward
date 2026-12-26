// A team's own rules, for benchmarks: they are translated from public Spectral rulesets.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { compileRules } from "../packages/engine/src/custom/index.ts";
import { parseYaml, type Rule } from "../packages/engine/src/index.ts";

// These two flag about 52,000 properties: their cost is that of reporting
const FLOOD = new Set(["azure/property-description", "azure/property-names-convention"]);

/** All of them, and the 20 that benchmarks use. */
export async function customRules(): Promise<{ readonly all: readonly Rule[]; readonly twenty: readonly Rule[] }> {
  const file = new URL("../packages/engine/test/fixtures/custom/translated-rulesets.yaml", import.meta.url);
  const root = parseYaml(readFileSync(fileURLToPath(file), "utf8"), file.href).doc!.root;
  const node = root.kind === "object" ? root.entries.find((e) => e.key === "rules")!.value : root;
  const { rules, errors } = await compileRules(node, { baseUri: file.href, formats: ["openapi"] });
  if (errors.length > 0) throw new Error(errors.map((e) => e.message).join("; "));
  const twenty = rules.filter((r) => !FLOOD.has(r.meta.id)).slice(0, 20);
  if (twenty.length !== 20) throw new Error(`there are ${twenty.length} rules, not 20`);
  return { all: rules, twenty };
}
