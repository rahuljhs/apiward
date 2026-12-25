import type { CheckResult } from "../engine.ts";
import type { Issue } from "../issue.ts";

export interface JsonOptions {
  /** The mandatory rules that an API breaks; undefined if nothing decides what is mandatory for it. */
  /** What in the config does nothing or can't be used, in sentences. */
  readonly configWarnings?: readonly string[];
  readonly mandatory?: (api: CheckResult["apis"][number]) => readonly { readonly rule: string; readonly issues: readonly Issue[] }[] | undefined;
}

/** Stable machine-readable report (format version 1). */
export function formatJson(result: CheckResult, options: JsonOptions = {}): string {
  const failed = result.apis.map((a) => options.mandatory?.(a));
  const failing = new Set(failed.flatMap((rules) => rules?.flatMap((r) => r.issues) ?? []));
  const out = {
    version: 1,
    apis: result.apis.map((a, i) => ({
      api: a.api,
      format: a.format ?? null,
      version: a.version ?? null,
      toolErrors: a.toolErrors,
      ...(a.fixed !== undefined && { fixedBaselineEntries: a.fixed }),
      ...(a.expiredWaivers !== undefined && { expiredWaivers: a.expiredWaivers }),
      ...(failed[i] !== undefined && { mandatoryRulesThatFail: failed[i].map((f) => f.rule) }),
    })),
    issues: failing.size === 0 ? result.issues : result.issues.map((i) => (failing.has(i) ? { ...i, mandatory: true } : i)),
    ...(options.configWarnings !== undefined && { configWarnings: options.configWarnings }),
  };
  return JSON.stringify(out, null, 2) + "\n";
}
