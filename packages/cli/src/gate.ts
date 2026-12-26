/**
 * What decides whether an API passes (`gate:` in the config). The owner of the rules lists the mandatory ones;
 * everything else is reported and doesn't fail anything. Without a gate, errors and breaking changes do.
 */
import { severityFor, TOOLS_LIMIT, TRAFFIC_RULES, viewPointer, type CheckResult, type ConfigError, type DiffResult, type FormatPack, type Gate, type Issue, type ProjectConfig, type Rule, type Severity, type TrafficRule } from "@apiward/engine";
import { ConfigProblem, type ProjectRun } from "./project.ts";
import { OPTIONAL_PACKS } from "./packs.ts";
import { complianceRules, optionalRules, recommendedRules } from "./runner.ts";

/** Names for the list that aren't rules. */
export const SPECIFICATION = "specification";
export const BREAKING_CHANGES = "breaking-changes";

/** Problems that keep a description from being read: then no rule could look at it, so it can't pass. */
const UNREADABLE = /^(?:(?:yaml|json|graphql)\/(?:syntax|alias-limit)|[a-z]+\/file-unreadable|apiward\/(?:version-missing|unsupported-version))$/;

export interface Failed {
  readonly rule: string;
  readonly places: number;
  readonly issues: readonly Issue[];
}

/** The gate for an API: its own, or else the one for all. */
export function gateFor(config: ProjectConfig | undefined, api: string | undefined): Gate | undefined {
  const own = config?.apis.find((a) => a.id === api);
  if (own?.gate !== undefined) return own.gate;
  // A view has the gate of its rule set already
  return own?.ruleset !== undefined && config?.ruleset === undefined ? config?.rulesets[own.ruleset]?.gate : config?.gate;
}

export function comparesMandatory(gate: Gate | undefined): boolean {
  return gate === undefined || gate.mandatory.includes(BREAKING_CHANGES);
}

/** What `traffic/*` leaves out: no recording has every documented answer. */
const ONLY_BY_NAME: ReadonlySet<string> = new Set(Object.values(TRAFFIC_RULES).flatMap((r) => (r.severity === "info" ? [r.id] : [])));
const covers = (entry: string, rule: string) => entry === rule || (entry.endsWith("/*") && rule.startsWith(entry.slice(0, -1)) && !ONLY_BY_NAME.has(rule));

/** The mandatory rules that only `apiward verify` looks at. */
export const trafficRulesIn = (gate: Gate | undefined): readonly string[] => (gate?.mandatory ?? []).filter((m) => m.startsWith("traffic/"));

/** Those of an entry of `mandatory` that `apiward verify` checks for a format; for any format without one. None if nothing can break it. */
export const trafficRulesFor = (entry: string, pack?: FormatPack): readonly string[] =>
  Object.entries(TRAFFIC_RULES).flatMap(([name, { id }]) => (covers(entry, id) && (pack === undefined || pack.trafficRules?.includes(name as TrafficRule) === true) ? [id] : []));

/** Accepted by the owner of the rules. A description can't excuse itself from a mandatory rule with `x-apiward-waive`. */
const accepted = (i: Issue) => i.suppressed !== undefined && !/\/x-apiward-waive \[\d+\]$/.test(i.suppressed.source ?? "");

/** Whether an entry of `mandatory` asks for a rule that has this severity. */
export const asksFor = (entry: string, rule: string, severity: Severity | "off"): boolean => covers(entry, rule) || (entry === SPECIFICATION && severity === "error" && complianceRules().has(rule));

/** The mandatory rules that an API breaks, the most places first. */
export function failedRules(issues: readonly Issue[], gate: Gate): Failed[] {
  const places = new Map<string, Issue[]>();
  for (const i of issues) {
    const unreadable = UNREADABLE.test(i.ruleId);
    if (!unreadable && accepted(i)) continue;
    if (unreadable || gate.mandatory.some((m) => asksFor(m, i.ruleId, i.severity))) places.set(i.ruleId, [...(places.get(i.ruleId) ?? []), i]);
  }
  return [...places].map(([rule, found]) => ({ rule, places: found.length, issues: found })).sort((a, b) => b.places - a.places || (a.rule < b.rule ? -1 : 1));
}

/** Like `exitCode`, by each API's gate. */
export function gatedExitCode(result: CheckResult, config: ProjectConfig | undefined): 0 | 1 | 3 {
  if (result.apis.some((a) => a.toolErrors.length > 0)) return 3;
  for (const a of result.apis) {
    const gate = gateFor(config, a.api);
    const fails = gate === undefined ? a.issues.some((i) => i.severity === "error" && i.suppressed === undefined) : failedRules(a.issues, gate).length > 0;
    if (fails) return 1;
  }
  return 0;
}

/** The same changes, but none of them fails: the gate doesn't ask for that, or someone gave a reason. */
export function allowBreaking(result: DiffResult, reason?: string): DiffResult {
  const changes = result.changes.map((c) => (c.fails ? { ...c, fails: false, ...(reason !== undefined ? { acknowledged: { reason } } : {}) } : c));
  const n = result.summary.failing;
  return { ...result, changes, summary: { ...result.summary, failing: 0, ...(reason !== undefined ? { acknowledged: result.summary.acknowledged + n } : {}) } };
}

/** Throws if an entry names nothing that runs: a typo must not turn a mandatory rule into none. */
export function verifyGates(config: ProjectConfig, run: ProjectRun, custom: readonly Rule[], options: { readonly context: string; readonly recommended: boolean }): void {
  const errors: ConfigError[] = [];
  const compliance = complianceRules();
  const recommended = recommendedRules();
  const packs = new Map<string, ReadonlyMap<string, unknown>>([["recommended", recommended], ...OPTIONAL_PACKS.map((name) => [name, optionalRules(name)] as const)]);
  const settings = new Map([...Object.values(TRAFFIC_RULES).map((r) => [r.id, r] as const), ...compliance, ...(options.recommended ? recommended : []), ...run.optional.flatMap((name) => [...optionalRules(name)]), ...custom.map((r) => [r.meta.id, r.meta] as const)].map(([id, meta]) => [id, meta.severity]));
  const limited = (api: ProjectConfig["apis"][number] | undefined) => api?.maxToolCharacters !== undefined && api.files === undefined;
  const verify = (gate: Gate, at: readonly string[], api?: ProjectRun["apis"][number]) => {
    const known = new Map(settings);
    if (at[0] === "apis" ? limited(config.apis.find((a) => a.id === api?.id)) : config.apis.some(limited)) known.set(TOOLS_LIMIT.id, TOOLS_LIMIT.severity);
    if (gate.requireBase && !gate.mandatory.includes(BREAKING_CHANGES)) {
      errors.push({ uri: config.uri, pointer: [...at, "requireBase"].map((s) => `/${s}`).join(""), message: `${[...at, "requireBase"].join(".")}: this needs ${BREAKING_CHANGES} in mandatory` });
    }
    for (const r of api?.rules ?? []) known.set(r.meta.id, r.meta.severity);
    gate.mandatory.forEach((entry, i) => {
      if (entry === SPECIFICATION || entry === BREAKING_CHANGES) return;
      const say = (message: string) => errors.push({ uri: config.uri, pointer: [...at, "mandatory", String(i)].map((s) => `/${s}`).join(""), message: `${[...at, "mandatory"].join(".")}: ${message}` });
      const found = [...known.keys()].filter((id) => covers(entry, id));
      if (found.length === 0) {
        const pack = [...packs].find(([, rules]) => [...rules.keys()].some((id) => covers(entry, id)))?.[0];
        if (covers(entry, TOOLS_LIMIT.id)) return void say(`"${entry}" checks nothing without tools.maxCharacters in ${at[0] === "apis" ? "this API" : "an API"}`);
        return void say(
          pack !== undefined ? `"${entry}" isn't in use; add apiward:${pack} to extends` : `there is no rule "${entry}"; see apiward explain for the built-in ones, or use ${SPECIFICATION} or ${BREAKING_CHANGES}`,
        );
      }
      const setting = (id: string) => api?.overrides?.get(id) ?? run.overrides.get(id);
      const isOff = (id: string) => !compliance.has(id) && severityFor(setting(id) ?? known.get(id) ?? "error", options.context) === "off";
      // `agents/*` means those that run: nobody turned off a built-in rule that is off by default
      const byDefault = (id: string) => entry !== id && setting(id) === undefined && [...packs.values()].some((rules) => rules.has(id));
      const off = found.find((id) => isOff(id) && !byDefault(id)) ?? (found.every(isOff) ? found[0] : undefined);
      if (off !== undefined) say(`"${off}" is turned off${api !== undefined ? ` for ${api.id}` : ""}, so it can't be mandatory`);
    });
  };
  if (config.gate !== undefined) verify(config.gate, [...viewPointer(config), "gate"]);
  for (const api of run.apis) {
    const own = config.apis.find((a) => a.id === api.id)?.gate;
    if (own !== undefined) verify(own, ["apis", api.id, "gate"], api);
    else if (config.gate !== undefined && api.overrides !== undefined) verify(config.gate, [...viewPointer(config), "gate"], api);
  }
  if (errors.length > 0) throw new ConfigProblem(errors.filter((e, i) => errors.findIndex((x) => x.message === e.message) === i));
}
