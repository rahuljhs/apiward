import type { CheckResult } from "../engine.ts";
import type { Issue, Severity } from "../issue.ts";

export interface TextOptions {
  /** Also list baselined and waived issues (normally only counted). */
  readonly showSuppressed?: boolean;
  /**
   * How many issues of one rule to list; the rest are counted at the end. Without it, all are listed.
   * Thousands of "no example" lines would hide the few errors.
   */
  readonly perRule?: { readonly error: number; readonly other: number };
  /** Emit ANSI colors. */
  readonly color?: boolean;
  /** Turn an issue URI into a display path (e.g. relative to the working directory). */
  readonly relativize?: (uri: string) => string;
}

const ESC = "\u001b[";
const codes = { red: "31", yellow: "33", blue: "34", gray: "90", green: "32", bold: "1", dim: "2", underline: "4" } as const;
type Style = keyof typeof codes;

function styler(color: boolean): (style: Style, text: string) => string {
  return color ? (style, text) => `${ESC}${codes[style]}m${text}${ESC}0m` : (_style, text) => text;
}

const severityStyle: Record<Severity, Style> = { error: "red", warn: "yellow", info: "blue", hint: "gray" };

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/** Human-readable report, grouped by file. */
export function formatText(result: CheckResult, options: TextOptions = {}): string {
  const s = styler(options.color ?? false);
  const rel = options.relativize ?? ((uri: string) => uri);
  const lines: string[] = [];

  for (const api of result.apis) {
    for (const err of api.toolErrors) lines.push(`${s("red", "✖")} ${s("bold", api.api)}: ${err}`);
  }
  if (lines.length > 0) lines.push("");

  const byFile = new Map<string, Issue[]>();
  const hidden = new Map<string, number>();
  const shown = options.showSuppressed ? result.issues : result.issues.filter((i) => i.suppressed === undefined);
  const listed = new Map<string, number>();
  for (const issue of shown) {
    const n = (listed.get(issue.ruleId) ?? 0) + 1;
    listed.set(issue.ruleId, n);
    if (options.perRule !== undefined && n > options.perRule[issue.severity === "error" ? "error" : "other"]) {
      hidden.set(issue.ruleId, (hidden.get(issue.ruleId) ?? 0) + 1);
      continue;
    }
    const list = byFile.get(issue.location.uri);
    if (list === undefined) byFile.set(issue.location.uri, [issue]);
    else list.push(issue);
  }

  const explained = new Set<string>(); // why and how to fix once per rule: a hundred of the same would drown the rest
  for (const [uri, issues] of byFile) {
    const path = rel(uri);
    lines.push(s("underline", path));
    for (const i of issues) {
      const pos = `${path}:${i.location.range.start.line}:${i.location.range.start.column}`;
      const sev = i.severity.padEnd(5);
      const tag = i.suppressed ? s("gray", ` (${i.suppressed.kind === "baseline" ? "baselined" : "waived"})`) : "";
      lines.push(`  ${s("gray", pos)}  ${s(severityStyle[i.severity], sev)}  ${i.message}${tag}  ${s("gray", i.ruleId)}`);
      if (i.why && !explained.has(`${i.ruleId} ${i.why}`)) lines.push(`    ${s("dim", i.why)}`);
      explained.add(`${i.ruleId} ${i.why}`);
      if (i.howToFix !== undefined && !explained.has(`${i.ruleId} ${i.howToFix}`)) lines.push(`    ${s("dim", `How to fix: ${i.howToFix}`)}`);
      explained.add(`${i.ruleId} ${i.howToFix}`); // a rule for several formats has advice for each
    }
    lines.push("");
  }

  if (hidden.size > 0) {
    lines.push("Not listed (--all lists everything):");
    for (const [rule, n] of [...hidden].sort((a, b) => b[1] - a[1])) lines.push(`  ${String(n).padStart(6)} more  ${s("gray", rule)}`);
    lines.push("");
  }

  const relSource = (src: string) => src.replace(/^[^\s#]+/, (uri) => rel(uri));
  const notes: string[] = [];
  for (const a of result.apis) {
    for (const w of a.expiredWaivers ?? []) {
      notes.push(`${s("yellow", "⚠")} ${a.api}: waiver for ${w.rule} at ${w.pointer || "/"} expired on ${w.expires} (${relSource(w.source)})`);
    }
    for (const p of a.waiverProblems ?? []) notes.push(`${s("yellow", "⚠")} ${a.api}: ignored waiver: ${p.message} (${relSource(p.source)})`);
    if (a.fixed !== undefined && a.fixed.length > 0) {
      notes.push(`${s("green", "✔")} ${a.api}: ${plural(a.fixed.length, "baselined issue")} fixed; run "apiward baseline" to prune`);
    }
  }
  if (notes.length > 0) lines.push(...notes, "");

  const counts: Record<Severity, number> = { error: 0, warn: 0, info: 0, hint: 0 };
  let baselined = 0;
  let waived = 0;
  for (const i of result.issues) {
    if (i.suppressed?.kind === "baseline") baselined++;
    else if (i.suppressed?.kind === "waiver") waived++;
    else counts[i.severity]++;
  }
  const accepted = [baselined && `${baselined} baselined`, waived && `${waived} waived`].filter(Boolean).join(", ");
  const acceptedNote = accepted ? s("gray", ` (${accepted})`) : "";
  const apis = plural(result.apis.length, "API");
  const toolErrors = result.apis.reduce((n, a) => n + a.toolErrors.length, 0);
  if (shownCount(counts) === 0 && toolErrors === 0) {
    lines.push(`${s("green", "✔")} No problems in ${apis}${acceptedNote}`);
  } else {
    const parts: string[] = [];
    if (counts.error) parts.push(plural(counts.error, "error"));
    if (counts.warn) parts.push(plural(counts.warn, "warning"));
    if (counts.info) parts.push(`${counts.info} info`);
    if (counts.hint) parts.push(plural(counts.hint, "hint"));
    if (toolErrors) parts.push(plural(toolErrors, "input error"));
    const mark = counts.error || toolErrors ? s("red", "✖") : s("yellow", "⚠");
    lines.push(`${mark} ${parts.join(", ")} in ${apis}${acceptedNote}`);
  }
  return lines.join("\n") + "\n";
}

function shownCount(c: Record<Severity, number>): number {
  return c.error + c.warn + c.info + c.hint;
}
