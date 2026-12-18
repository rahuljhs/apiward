import { check } from "../engine.ts";
import type { FormatPack } from "../format.ts";
import type { Host } from "../host.ts";
import { resolveUri } from "../host.ts";
import type { CustomRule } from "./types.ts";

export interface RuleTestCase {
  readonly file: string;
  readonly kind: "pass" | "fail";
  readonly ok: boolean;
  /** Plain-language reasons the case failed (empty when ok). */
  readonly problems: readonly string[];
}

export interface RuleTestResult {
  readonly rule: string;
  readonly ok: boolean;
  readonly cases: readonly RuleTestCase[];
}

export interface RuleTestOptions {
  readonly host: Host;
  readonly packs: readonly FormatPack[];
  /** Severity context the rule is tested in; default "dev". */
  readonly context?: string;
}

/**
 * Run a rule's `tests:` block (docs/design/rules.md §7). Each `pass` fixture must give
 * no issue from the rule; each `fail` fixture must give exactly the expected
 * pointers (order doesn't matter), with `message` as a substring when given.
 * Other rules' issues (e.g. compliance) are ignored.
 */
export async function runRuleTests(rule: CustomRule, options: RuleTestOptions): Promise<RuleTestResult> {
  const id = rule.meta.id;
  const cases: RuleTestCase[] = [];
  const tests = rule.tests ?? { pass: [], fail: [] };

  const run = async (file: string) => {
    const uri = resolveUri(rule.baseUri, file);
    // Force the rule on: a severity of "off" in some context must not hide test results.
    const forced = { ...rule, meta: { ...rule.meta, severity: "warn" as const } };
    const result = await check([{ id: `test:${file}`, entry: uri }], {
      host: options.host,
      packs: options.packs,
      rules: [forced],
      context: options.context ?? "dev",
    });
    const toolErrors = result.apis.flatMap((a) => a.toolErrors);
    const crashes = result.issues.filter((i) => i.ruleId === "apiward/rule-crashed" && i.message.includes(id));
    return { issues: result.issues.filter((i) => i.ruleId === id), toolErrors, crashes };
  };

  for (const file of tests.pass) {
    const { issues, toolErrors, crashes } = await run(file);
    const problems = [
      ...toolErrors.map((e) => `could not check ${file}: ${e}`),
      ...crashes.map((c) => c.message),
      ...issues.map((i) => `unexpected issue at ${i.location.pointer || "/"}: ${i.message}`),
    ];
    cases.push({ file, kind: "pass", ok: problems.length === 0, problems });
  }

  for (const c of tests.fail) {
    const { issues, toolErrors, crashes } = await run(c.file);
    const problems = [...toolErrors.map((e) => `could not check ${c.file}: ${e}`), ...crashes.map((x) => x.message)];
    const remaining = [...issues];
    for (const e of c.expect) {
      const idx = remaining.findIndex((i) => i.location.pointer === e.pointer && (e.message === undefined || i.message.includes(e.message)));
      if (idx === -1) {
        const near = issues.filter((i) => i.location.pointer === e.pointer);
        problems.push(
          near.length > 0 && e.message !== undefined
            ? `expected an issue at ${e.pointer} mentioning "${e.message}", got: ${near.map((i) => i.message).join("; ")}`
            : `expected an issue at ${e.pointer}, got none there`,
        );
      } else remaining.splice(idx, 1);
    }
    for (const i of remaining) problems.push(`unexpected issue at ${i.location.pointer || "/"}: ${i.message}`);
    cases.push({ file: c.file, kind: "fail", ok: problems.length === 0, problems });
  }

  return { rule: id, ok: cases.every((c) => c.ok), cases };
}
