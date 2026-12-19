import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { checkApi, diffApis, type DiffResult, type Host, type Issue } from "@apiward/engine";
import { openapiPack, upgradeOpenApi, upgradesFrom, type Upgrade } from "@apiward/format-openapi";

export interface UpgradePlan {
  readonly upgrade: Upgrade;
  readonly from: string;
  readonly to: string;
  /** Errors that the file had already, and those that are there only after the upgrade. */
  readonly errorsBefore: number;
  readonly newErrors: readonly Issue[];
  readonly diff: DiffResult;
}

/** Why an API can't be upgraded, or that it doesn't need to be. */
export interface NoUpgrade {
  readonly reason: string;
  readonly failed: boolean;
}

/** Upgrade one API without writing it, and compare the result with what was there. */
export async function planUpgrade(entry: string, disk: Host, wanted: string | undefined): Promise<UpgradePlan | NoUpgrade> {
  const no = (reason: string, failed = true): NoUpgrade => ({ reason, failed });
  let text: string;
  try {
    text = await disk.readText(entry);
  } catch {
    return no("file not found");
  }
  if (openapiPack.detect(entry, text) <= 0.5) return no("not an OpenAPI description");
  const graph = await openapiPack.assemble(entry, disk);
  const unread = graph.diagnostics.find((d) => (d.severity ?? "error") === "error");
  if (unread !== undefined) return no(`can't be read: ${unread.message} (apiward check shows where)`);
  const from = openapiPack.version(graph);
  if (from === undefined) return no("doesn't say which version of OpenAPI it uses");
  const possible = upgradesFrom(from);
  const to = wanted ?? possible[0];
  if (to === undefined || from.startsWith(to)) return no(`is OpenAPI ${from} already`, false);
  if (!possible.includes(to)) return no(`is OpenAPI ${from}${possible.length > 0 ? `, which can be upgraded to ${possible.join(" or ")}` : ""}, not to ${to}`);

  const upgrade = await upgradeOpenApi(entry, disk, to);
  const changed = new Map(upgrade.files.map((f) => [f.uri, f.after]));
  const host: Host = { readText: async (uri) => changed.get(uri) ?? disk.readText(uri) };
  const errors = async (h: Host) => (await checkApi({ id: "api", entry }, { host: h, packs: [openapiPack] })).issues.filter((i) => i.severity === "error");
  const [was, is] = [await errors(disk), await errors(host)];
  const rule = (i: Issue) => i.ruleId.replace(/^.*\//, "");
  const left = new Map<string, number>();
  for (const i of was) left.set(rule(i), (left.get(rule(i)) ?? 0) + 1);
  const count = (id: string, list: readonly Issue[]) => list.filter((i) => rule(i) === id).length;
  const messages = new Set(was.map((i) => i.message));
  // Places move, so errors are matched by rule, and then by what they say
  const newErrors = [...new Set(is.map(rule))].flatMap((id) => {
    const more = count(id, is) - count(id, was);
    if (more <= 0) return [];
    const here = is.filter((i) => rule(i) === id);
    return [...here.filter((i) => !messages.has(i.message)), ...here.filter((i) => messages.has(i.message))].slice(0, more);
  });
  return { upgrade, from, to: openapiPack.version(upgrade.after) ?? to, errorsBefore: was.length, newErrors, diff: diffApis(upgrade.before, upgrade.after, openapiPack) };
}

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
