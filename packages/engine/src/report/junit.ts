import type { CheckResult } from "../engine.ts";
import type { Issue } from "../issue.ts";

/** One line in a CI system's list of tests. */
export interface JunitCase {
  /** Stays the same while the problem does, so no line number: systems compare runs by it. */
  readonly name: string;
  /** Left out: it passed. `skipped` is for what is reported but fails nothing. */
  readonly outcome?: "failure" | "error" | "skipped";
  readonly type?: string;
  readonly message?: string;
  readonly details?: string;
  readonly file?: string;
  readonly line?: number;
}

export interface JunitSuite {
  readonly name: string;
  readonly cases: readonly JunitCase[];
}

export interface JunitOptions {
  /** Whether an issue makes the run fail, so that the report agrees with the exit code. */
  readonly fails?: (issue: Issue) => boolean;
  /** How to show a file. Default: its URI. */
  readonly relativize?: (uri: string) => string;
}

/** The issues as JUnit XML, for GitLab, Jenkins, Azure DevOps and others (FR-OUT-4). Accepted issues are left out. */
export function formatJunit(result: CheckResult, options: JunitOptions = {}): string {
  const fails = options.fails ?? ((i: Issue) => i.severity === "error" && i.suppressed === undefined);
  const show = options.relativize ?? ((uri: string) => uri);
  return junitXml(
    "apiward check",
    result.apis.map((a) => ({
      name: a.api,
      cases: [
        ...a.toolErrors.map((e): JunitCase => ({ name: "can be checked", outcome: "error", type: "input", message: e })),
        ...a.issues.flatMap((i): JunitCase[] => {
          const failed = fails(i);
          if (!failed && i.suppressed !== undefined) return [];
          const file = show(i.location.uri);
          const { line, column } = i.location.range.start;
          return [
            {
              name: i.location.pointer === "" ? i.ruleId : `${i.ruleId} ${i.location.pointer}`,
              outcome: failed ? "failure" : "skipped",
              type: i.ruleId,
              message: failed ? i.message : `${i.severity}: ${i.message}`,
              details: [`${file}:${line}:${column}`, i.why, i.howToFix !== undefined ? `How to fix: ${i.howToFix}` : "", i.docs].filter(Boolean).join("\n"),
              file,
              line,
            },
          ];
        }),
      ],
    })),
  );
}

/** A suite without cases gets one that passed, and so does a report without suites: several systems take a report without tests for a mistake. */
export function junitXml(name: string, suites: readonly JunitSuite[]): string {
  const all = (suites.length > 0 ? suites : [{ name, cases: [] }]).map((s) => ({ name: s.name, cases: s.cases.length > 0 ? s.cases : [{ name: "no problems" } as JunitCase] }));
  const counts = (cases: readonly JunitCase[]) => {
    const n = (outcome: JunitCase["outcome"]) => String(cases.filter((c) => c.outcome === outcome).length);
    return attributes({ tests: String(cases.length), failures: n("failure"), errors: n("error"), skipped: n("skipped") });
  };
  const out = ['<?xml version="1.0" encoding="UTF-8"?>', `<testsuites${attributes({ name })}${counts(all.flatMap((s) => s.cases))}>`];
  for (const s of all) {
    out.push(`  <testsuite${attributes({ name: s.name })}${counts(s.cases)}>`);
    const seen = new Map<string, number>(); // GitLab shows only one of the cases that share a name
    for (const c of s.cases) {
      const times = (seen.get(c.name) ?? 0) + 1;
      seen.set(c.name, times);
      const open = `    <testcase${attributes({ classname: s.name, name: times === 1 ? c.name : `${c.name} (${times})`, file: c.file, line: c.line?.toString() })}`;
      if (c.outcome === undefined) out.push(`${open}/>`);
      else {
        // GitLab shows only the text, others the attribute
        const text = [c.message, c.details].filter(Boolean).join("\n");
        out.push(`${open}>`, `      <${c.outcome}${attributes({ type: c.outcome === "skipped" ? undefined : c.type, message: c.message })}>${escape(text)}</${c.outcome}>`, "    </testcase>");
      }
    }
    out.push("  </testsuite>");
  }
  out.push("</testsuites>");
  return `${out.join("\n")}\n`;
}

function attributes(values: Record<string, string | undefined>): string {
  return Object.entries(values)
    .map(([k, v]) => (v === undefined ? "" : ` ${k}="${escape(v).replace(/[\t\n\r]/g, (c) => `&#${c.charCodeAt(0)};`)}"`))
    .join("");
}

const ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };

/** XML 1.0 has no way to write most control characters or half a surrogate pair, not even escaped: one makes the whole report unreadable. */
function escape(text: string): string {
  return text.replace(/[^\t\n\r\u{20}-\u{D7FF}\u{E000}-\u{FFFD}\u{10000}-\u{10FFFF}]/gu, "\uFFFD").replace(/[&<>"]/g, (c) => ENTITIES[c] as string);
}
