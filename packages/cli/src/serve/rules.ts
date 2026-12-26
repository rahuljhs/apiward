/** The rules of the service, ready to be used: the project's own, and each rule set. */
import { MemoryHost, type ProjectConfig, type SeveritySetting } from "@apiward/engine";
import { verifyGates } from "../gate.ts";
import { OPTIONAL_PACKS } from "../packs.ts";
import type { ProjectRun } from "../project.ts";
import { builtInRules, noteCompanions, optionalRules, packs, withProjectRules } from "../runner.ts";

export interface View {
  readonly run: ProjectRun;
  readonly config?: ProjectConfig;
}

export interface Rules extends View {
  /** Name of the rule set; the project's own rules have none. */
  readonly ruleset?: string;
  readonly context: string;
  readonly revision: string;
  /** Time limit for rules in TypeScript or JavaScript. */
  readonly ruleTimeoutMs: number;
}

export interface Service {
  readonly sets: ReadonlyMap<string | undefined, Rules>;
  /** The APIs of the config that name a rule set. */
  readonly rulesetOf: ReadonlyMap<string, string>;
  /** By rule set; "" is for the project's own rules. */
  readonly infos: Readonly<Record<string, readonly RuleInfo[]>>;
}

export interface RuleInfo {
  readonly id: string;
  readonly severity: SeveritySetting;
  readonly source: "built-in" | "recommended" | "custom";
  readonly category: string;
  readonly why: string;
  readonly docs: string;
  readonly formats?: readonly string[];
  readonly versions?: readonly string[];
}

/** Throws ConfigProblem if a gate names a rule that isn't there. */
export async function serviceOf(views: readonly View[], config: ProjectConfig | undefined, use: { readonly context: string; readonly revision: string; readonly timeoutMs: number }): Promise<Service> {
  const sets = new Map<string | undefined, Rules>();
  const infos: Record<string, RuleInfo[]> = {};
  for (const view of views) {
    const ruleset = view.config?.ruleset;
    sets.set(ruleset, { ...view, ...(ruleset !== undefined ? { ruleset } : {}), context: use.context, revision: use.revision, ruleTimeoutMs: Math.ceil(use.timeoutMs / 2) });
    if (view.config !== undefined) await noteCompanions({ config: view.config, run: view.run }, new MemoryHost(new Map()), use.context);
    infos[ruleset ?? ""] = await listRules(view, use.context);
  }
  return { sets, infos, rulesetOf: new Map((config?.apis ?? []).flatMap((a) => (a.ruleset !== undefined ? [[a.id, a.ruleset]] : []))) };
}

/** Every rule that is in use, with the severity it has here. */
export async function listRules({ run, config }: View, context: string): Promise<RuleInfo[]> {
  const recommended = new Set(packs.flatMap((p) => ["2.0", "3.0.0", "3.1.0", "3.2.0"].flatMap((v) => (p.supports(v) ? (p.recommended?.(v) ?? []) : [])).map((r) => r.meta.id)));
  const builtIn = builtInRules();
  const unused = new Set(OPTIONAL_PACKS.filter((name) => !run.optional.includes(name)).flatMap((name) => [...optionalRules(name).keys()]));
  return withProjectRules(run, async (custom) => {
    if (config !== undefined) verifyGates(config, run, custom, { context, recommended: run.recommended });
    return [...[...builtIn.values()].filter((m) => (run.recommended || !recommended.has(m.id)) && !unused.has(m.id)), ...custom.map((r) => r.meta)]
      .map((m): RuleInfo => {
        const set = run.overrides.get(m.id);
        return {
          id: m.id,
          severity: set === undefined || (m.locked === true && set === "off") ? m.severity : set,
          source: !builtIn.has(m.id) ? "custom" : recommended.has(m.id) ? "recommended" : "built-in",
          category: m.category,
          why: m.why,
          docs: m.docs,
          ...(m.formats !== undefined ? { formats: m.formats } : {}),
          ...(m.versions !== undefined ? { versions: m.versions } : {}),
        };
      })
      .sort((a, b) => (a.id < b.id ? -1 : 1));
  });
}
