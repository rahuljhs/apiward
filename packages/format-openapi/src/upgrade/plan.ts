import { checkApi, diffApis, type DiffResult, type Host, type Issue } from "@apiward/engine";
import { openapiPack } from "../pack.ts";
import { wholeVersion } from "../version.ts";
import { upgradeOpenApi, upgradesFrom, type Upgrade } from "./index.ts";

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
  /** What stands in the way: the text can't be read, Apiward doesn't know its version, or there is no such upgrade. */
  readonly kind: "unreadable" | "unsupported" | "impossible";
}

/** Upgrade one API without writing it, and compare the result with what was there. */
export async function planUpgrade(entry: string, disk: Host, wanted: string | undefined): Promise<UpgradePlan | NoUpgrade> {
  const no = (reason: string, kind: NoUpgrade["kind"] = "unreadable", failed = true): NoUpgrade => ({ reason, failed, kind });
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
  if (!openapiPack.supports(from)) {
    const whole = wholeVersion(from);
    return whole === undefined ? no(`is OpenAPI ${from}, which Apiward can't read yet`, "unsupported") : no(`has the version ${from}, which must have three numbers, such as ${whole} (apiward check --fix writes that)`);
  }
  const possible = upgradesFrom(from);
  const to = wanted ?? possible[0];
  if (to === undefined || from.startsWith(to)) return no(`is OpenAPI ${from} already`, "impossible", false);
  if (!possible.includes(to)) return no(`is OpenAPI ${from}${possible.length > 0 ? `, which can be upgraded to ${possible.join(" or ")}` : ""}, not to ${to}`, "impossible");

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
  return { upgrade, from, to: openapiPack.version(upgrade.after) ?? to, errorsBefore: was.length, newErrors, diff: withoutUnresolved(diffApis(upgrade.before, upgrade.after, openapiPack)) };
}

/** An upgrade keeps references as they are. One that leads nowhere is among the errors that the file had already. */
function withoutUnresolved(diff: DiffResult): DiffResult {
  const changes = diff.changes.filter((c) => c.kind !== "reference-unresolved");
  return { ...diff, changes, summary: { ...diff.summary, risky: diff.summary.risky - (diff.changes.length - changes.length) } };
}
