import type { CheckResult } from "../engine.ts";
import type { Issue, Severity } from "../issue.ts";

export interface TextOptions {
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
  for (const issue of result.issues) {
    const list = byFile.get(issue.location.uri);
    if (list === undefined) byFile.set(issue.location.uri, [issue]);
    else list.push(issue);
  }

  for (const [uri, issues] of byFile) {
    const path = rel(uri);
    lines.push(s("underline", path));
    for (const i of issues) {
      const pos = `${path}:${i.location.range.start.line}:${i.location.range.start.column}`;
      const sev = i.severity.padEnd(5);
      lines.push(`  ${s("gray", pos)}  ${s(severityStyle[i.severity], sev)}  ${i.message}  ${s("gray", i.ruleId)}`);
      if (i.why) lines.push(`    ${s("dim", i.why)}`);
    }
    lines.push("");
  }

  const counts: Record<Severity, number> = { error: 0, warn: 0, info: 0, hint: 0 };
  for (const i of result.issues) counts[i.severity]++;
  const apis = plural(result.apis.length, "API");
  const toolErrors = result.apis.reduce((n, a) => n + a.toolErrors.length, 0);
  if (result.issues.length === 0 && toolErrors === 0) {
    lines.push(`${s("green", "✔")} No problems in ${apis}`);
  } else {
    const parts: string[] = [];
    if (counts.error) parts.push(plural(counts.error, "error"));
    if (counts.warn) parts.push(plural(counts.warn, "warning"));
    if (counts.info) parts.push(`${counts.info} info`);
    if (counts.hint) parts.push(plural(counts.hint, "hint"));
    if (toolErrors) parts.push(plural(toolErrors, "input error"));
    const mark = counts.error || toolErrors ? s("red", "✖") : s("yellow", "⚠");
    lines.push(`${mark} ${parts.join(", ")} in ${apis}`);
  }
  return lines.join("\n") + "\n";
}
