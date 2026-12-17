import type { CheckResult } from "../engine.ts";

/** Stable machine-readable report (format version 1). */
export function formatJson(result: CheckResult): string {
  const out = {
    version: 1,
    apis: result.apis.map((a) => ({
      api: a.api,
      format: a.format ?? null,
      version: a.version ?? null,
      toolErrors: a.toolErrors,
    })),
    issues: result.issues,
  };
  return JSON.stringify(out, null, 2) + "\n";
}
