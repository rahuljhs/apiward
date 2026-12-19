import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { UpgradePlan } from "@apiward/format-openapi";

const s = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const PLACES = 5;

export function formatUpgrade(name: string, plan: UpgradePlan, options: { readonly dryRun: boolean; readonly display: (uri: string) => string }): string {
  const { upgrade, diff } = plan;
  const { display } = options;
  const files = upgrade.files.length === 1 ? "" : ` in ${s(upgrade.files.length, "file")}`;
  const lines = [`${options.dryRun ? "Would upgrade" : "✔ Upgraded"} ${name} from ${plan.from} to ${plan.to}${files}`];
  for (const f of upgrade.files) if (!f.kept) lines.push(`  ⚠ The comments in ${display(f.uri)} could not be kept`);
  const list = (places: readonly string[]) => places.slice(0, PLACES).map((p) => `      ${p}`).concat(places.length > PLACES ? [`      and ${places.length - PLACES} more`] : []);
  if (upgrade.remarks.length > 0) {
    lines.push("", "  Have a look at these:");
    for (const r of upgrade.remarks) lines.push(`    ${r.text}.`, ...list(r.places.map((p) => `${display(p.uri)}:${p.line}`)));
  }
  if (plan.newErrors.length > 0) {
    lines.push("", `  ✖ ${s(plan.newErrors.length, "error")} that ${plan.newErrors.length === 1 ? "wasn't" : "weren't"} there before:`);
    lines.push(...list(plan.newErrors.map((i) => `${display(i.location.uri)}:${i.location.range.start.line}  ${i.message}  (${i.ruleId})`)));
  }
  if (plan.errorsBefore > 0) lines.push("", `  The file already had ${s(plan.errorsBefore, "error")} before the upgrade; "apiward check" shows them.`);
  const changes = diff.changes.filter((c) => c.class !== "safe");
  lines.push("", changes.length === 0 && diff.toolErrors.length === 0 ? "  Compared with before: nothing changes for clients." : `  ⚠ Compared with before, ${diff.toolErrors[0] ?? `${s(changes.length, "thing")} changed for clients`}:`);
  if (changes.length > 0) lines.push(...list([...new Set(changes.map((c) => c.message))]));
  return `${lines.join("\n")}\n`;
}

/** Relative `$ref`s would lead elsewhere from another folder. */
export function canMove(plan: UpgradePlan, entry: string, output: string): boolean {
  return plan.upgrade.after.documents.size === 1 || dirname(fileURLToPath(entry)) === dirname(output);
}
