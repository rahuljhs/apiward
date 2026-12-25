/** Severities in a config for rules that aren't there: a typo, or a rule of a pack that isn't extended. */
import { closest } from "../fix.ts";
import type { FormatPack } from "../format.ts";
import type { SeveritySetting } from "../rules.ts";
import { TOOLS_LIMIT } from "../tools-limit.ts";
import { TRAFFIC_RULES } from "../traffic.ts";

/** Every built-in rule by ID, with what has to be in `extends` for it; undefined for those that always run. */
export type BuiltInIds = ReadonlyMap<string, string | undefined>;

/** For `extended`, if an API has a limit. */
export const NEEDS_LIMIT = "tools.maxCharacters";

export function builtInIds(packs: readonly FormatPack[], versions: readonly string[]): BuiltInIds {
  const ids = new Map<string, string | undefined>([[TOOLS_LIMIT.id, NEEDS_LIMIT], ...Object.values(TRAFFIC_RULES).map((r) => [r.id, undefined] as const)]);
  const add = (rules: readonly { readonly meta: { readonly id: string } }[], pack?: string) => {
    for (const { meta } of rules) if (!ids.has(meta.id)) ids.set(meta.id, pack);
  };
  const each = (use: (pack: FormatPack, version: string) => void) => {
    for (const pack of packs) for (const v of versions) if (pack.supports(v)) use(pack, v);
  };
  each((pack, v) => add(pack.compliance(v)));
  each((pack, v) => add(pack.recommended?.(v) ?? [], "apiward:recommended"));
  each((pack, v) => { for (const [name, rules] of Object.entries(pack.optional ?? {})) add(rules(v), `apiward:${name}`); });
  return ids;
}

/** Rule sets that have no rules for any of these APIs, so that "no problems" says nothing. */
export function unusedSets(sets: readonly string[], apis: readonly { readonly id: string; readonly format?: string | undefined; readonly entry?: string | undefined; readonly files?: readonly string[] | undefined }[], packs: readonly FormatPack[], versions: readonly string[]): string[] {
  const formatOf = (a: (typeof apis)[number]) => a.format ?? (a.files !== undefined || /\.(?:graphqls?|gql)$/i.test(a.entry ?? "") ? "graphql" : "openapi");
  const formats = [...new Set(apis.map(formatOf))];
  return sets.flatMap((name) => {
    const has = (format: string) => packs.some((p) => p.id === format && versions.some((v) => p.supports(v) && ((name === "recommended" ? p.recommended?.(v) : p.optional?.[name]?.(v)) ?? []).length > 0));
    if (apis.length === 0 || formats.some(has)) return [];
    const names = apis.slice(0, 5).map((a) => a.id).join(", ");
    return [`apiward:${name} has no rules for ${formats.map((f) => (f === "graphql" ? "GraphQL" : f === "openapi" ? "OpenAPI" : f)).join(" and ")}, so it does nothing for ${names}${apis.length > 5 ? ` and ${apis.length - 5} more` : ""}`];
  });
}

export interface UnusedRule {
  readonly id: string;
  readonly note: string;
}

/** The most that are told one by one. */
const MOST = 20;

/** `own`: IDs of the project's rules and those of its packs. `extended`: the built-in packs in use, such as "apiward:kong". */
export function unusedRules(
  settings: ReadonlyMap<string, SeveritySetting>,
  from: { readonly builtIn: BuiltInIds; readonly own: ReadonlySet<string>; readonly extended: ReadonlySet<string>; /** Such as "rules in .apiward.yaml". */ readonly where: string; /** Such as "extends"; without it, nothing is said about packs that aren't extended. */ readonly extendIn?: string },
): UnusedRule[] {
  const { builtIn, own, extended, where, extendIn } = from;
  const found: UnusedRule[] = [];
  let more = 0;
  for (const [id, severity] of settings) {
    if (own.has(id)) continue;
    const pack = builtIn.get(id);
    // Turning off what doesn't run is no mistake
    if (builtIn.has(id) && (pack === undefined || extended.has(pack) || extendIn === undefined || isOff(severity))) continue;
    if (found.length === MOST) {
      more++;
      continue;
    }
    const name = JSON.stringify(id.length > 100 ? `${id.slice(0, 100)}…` : id);
    if (pack !== undefined) found.push({ id, note: `${where}: ${name} does nothing without ${pack} in ${pack === NEEDS_LIMIT ? "an API" : extendIn}` });
    else {
      const near = similarRules(id, [...builtIn.keys(), ...own]).slice(0, 3);
      found.push({ id, note: `${where}: there is no rule ${name}, so this does nothing${near.length > 0 ? `; did you mean ${near.join(" or ")}?` : ""}` });
    }
  }
  if (more > 0) found.push({ id: "", note: `${where}: ${more} more ${more === 1 ? "entry does" : "entries do"} nothing` });
  return found;
}

const isOff = (s: SeveritySetting) => (typeof s === "string" ? s === "off" : Object.values(s).every((v) => v === "off"));

/** Those that are a typo away, or have the same name after another prefix. */
export function similarRules(id: string, all: readonly string[]): string[] {
  const nameOf = (rule: string) => rule.slice(rule.indexOf("/") + 1);
  const same = all.filter((k) => nameOf(k) === nameOf(id));
  return same.length > 0 ? same : closest(id, all);
}
