/** `apiward check --compare`: what a new version of Apiward, or another rule, changed about the findings. */
import { SEVERITY_ORDER, type Issue, type Severity } from "@apiward/engine";

/** What is needed of an earlier `check --format json`. */
export interface EarlierReport {
  readonly apis: readonly { readonly api: string; readonly toolErrors: readonly string[] }[];
  readonly issues: readonly Issue[];
}

export interface Comparison {
  /** Rules with a change, by name. The numbers include baselined and waived issues: accepting one doesn't make it go away. */
  readonly rules: readonly { readonly rule: string; readonly before: number; readonly after: number; readonly gone: number; readonly new: number; readonly severityChanged: number }[];
  readonly gone: readonly Issue[];
  readonly new: readonly Issue[];
  readonly severityChanged: readonly { readonly before: Severity; readonly issue: Issue }[];
  /** How many are in both. */
  readonly same: number;
  /** The APIs that are in both. */
  readonly compared: readonly string[];
  readonly notCompared: readonly { readonly api: string; readonly reason: string }[];
}

export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isPlace = (v: unknown) => isRecord(v) && typeof v["line"] === "number" && typeof v["column"] === "number";

function isIssue(v: unknown): v is Issue {
  if (!isRecord(v) || !["ruleId", "message", "api", "fingerprint"].every((k) => typeof v[k] === "string")) return false;
  const [severity, location] = [v["severity"], v["location"]];
  if (typeof severity !== "string" || !Object.hasOwn(SEVERITY_ORDER, severity) || !isRecord(location)) return false;
  return typeof location["uri"] === "string" && isRecord(location["range"]) && isPlace(location["range"]["start"]);
}

/** Undefined if the file isn't JSON. */
export function parseJsonFile(file: Uint8Array): unknown {
  try {
    // `>` in Windows PowerShell writes UTF-16. A decoder leaves out the mark at the start
    return JSON.parse(new TextDecoder(file[0] === 0xff && file[1] === 0xfe ? "utf-16le" : "utf-8").decode(file));
  } catch {
    return undefined;
  }
}

/** Undefined if the file isn't such a report. */
export function parseReport(file: Uint8Array): EarlierReport | undefined {
  const raw = parseJsonFile(file);
  if (!isRecord(raw) || raw["version"] !== 1 || !Array.isArray(raw["apis"]) || !Array.isArray(raw["issues"])) return undefined;
  const { apis, issues } = raw as { apis: unknown[]; issues: unknown[] };
  if (!apis.every((a) => isRecord(a) && typeof a["api"] === "string" && Array.isArray(a["toolErrors"])) || !issues.every(isIssue)) return undefined;
  return { apis: apis as EarlierReport["apis"], issues: issues as Issue[] };
}

/** Issues are matched by fingerprint. Several can have the same one. */
export function compareReports(before: EarlierReport, after: EarlierReport): Comparison {
  const notCompared: { api: string; reason: string }[] = [];
  const both = new Set<string>();
  const [then, now] = [before, after].map((r) => new Map(r.apis.map((a) => [a.api, a.toolErrors.length > 0])));
  for (const api of new Set([...(then as Map<string, boolean>).keys(), ...(now as Map<string, boolean>).keys()])) {
    const [a, b] = [then?.get(api), now?.get(api)];
    const reason = a === undefined ? "it isn't in the earlier report" : b === undefined ? "it wasn't checked now" : b ? "it can't be checked now" : a ? "it couldn't be checked in the earlier run" : undefined;
    if (reason === undefined) both.add(api);
    else notCompared.push({ api, reason });
  }
  const left = new Map<string, Issue[]>();
  const rules = new Map<string, { before: number; after: number; gone: number; new: number; severityChanged: number }>();
  const of = (rule: string) => {
    let r = rules.get(rule);
    if (r === undefined) rules.set(rule, (r = { before: 0, after: 0, gone: 0, new: 0, severityChanged: 0 }));
    return r;
  };
  for (const i of before.issues) {
    if (!both.has(i.api)) continue;
    of(i.ruleId).before++;
    const list = left.get(i.fingerprint);
    if (list === undefined) left.set(i.fingerprint, [i]);
    else list.push(i);
  }
  const added: Issue[] = [];
  const severityChanged: { before: Severity; issue: Issue }[] = [];
  let same = 0;
  for (const i of after.issues) {
    if (!both.has(i.api)) continue;
    const r = of(i.ruleId);
    r.after++;
    const known = left.get(i.fingerprint)?.shift();
    if (known === undefined) {
      r.new++;
      added.push(i);
    } else {
      same++;
      if (known.severity === i.severity) continue;
      r.severityChanged++;
      severityChanged.push({ before: known.severity, issue: i });
    }
  }
  const remaining = new Set([...left.values()].flat());
  const gone = before.issues.filter((i) => remaining.has(i));
  for (const i of gone) of(i.ruleId).gone++;
  return {
    rules: [...rules].filter(([, r]) => r.gone + r.new + r.severityChanged > 0).map(([rule, r]) => ({ rule, ...r })).sort((a, b) => (a.rule < b.rule ? -1 : 1)),
    gone,
    new: added,
    severityChanged,
    same,
    compared: [...both],
    notCompared,
  };
}

export function comparisonText(c: Comparison, options: { readonly name: string; readonly all: boolean; readonly relativize: (uri: string) => string }): string {
  const lines = c.notCompared.map((n) => `⚠ ${n.api} isn't compared: ${n.reason}`);
  if (lines.length > 0) lines.push("");
  const issues = (n: number) => `${n} issue${n === 1 ? "" : "s"}`;
  if (c.compared.length === 0) return [...lines, `No API is in both, so there is nothing to compare with ${options.name}`, ""].join("\n");
  if (c.rules.length === 0) return [...lines, c.same === 0 ? `✔ No issues, as in ${options.name}` : `✔ The same ${issues(c.same)} as in ${options.name}`, ""].join("\n");
  const width = (texts: readonly string[]) => Math.max(...texts.map((t) => t.length));
  const [names, before, after] = [width(c.rules.map((r) => r.rule)), width(c.rules.map((r) => String(r.before))), width(c.rules.map((r) => String(r.after)))];
  for (const r of c.rules) {
    const changes = [r.gone > 0 ? `${r.gone} gone` : "", r.new > 0 ? `${r.new} new` : "", r.severityChanged > 0 ? `${r.severityChanged} with another severity` : ""].filter(Boolean);
    lines.push(`${r.rule.padEnd(names)}  ${String(r.before).padStart(before)} → ${String(r.after).padEnd(after)}  ${changes.join(", ")}`);
  }
  if (options.all) {
    // The earlier report can be from another system: Windows can't convert `file:///home/ci/a.yaml`
    const pathOf = (uri: string) => {
      try {
        return options.relativize(uri);
      } catch {
        return uri;
      }
    };
    const line = (i: Issue, severity: string) => {
      const { line, column } = i.location.range.start;
      return `  ${pathOf(i.location.uri)}:${line}:${column}  ${severity}  ${i.message}  ${i.ruleId}`;
    };
    const part = (title: string, list: readonly string[]) => {
      if (list.length > 0) lines.push("", title);
      for (const l of list) lines.push(l); // too many to be arguments of one call
    };
    part("Gone (with their places in the earlier run):", c.gone.map((i) => line(i, i.severity)));
    part("New:", c.new.map((i) => line(i, i.severity)));
    part("With another severity:", c.severityChanged.map((s) => line(s.issue, `${s.before} → ${s.issue.severity}`)));
  }
  const total = [`${c.gone.length} gone`, `${c.new.length} new`, ...(c.severityChanged.length > 0 ? [`${c.severityChanged.length} with another severity`] : [])];
  lines.push("", `Compared with ${options.name}: ${total.join(", ")}, ${c.same} in both${options.all ? "" : " (--all lists them)"}`, "");
  return lines.join("\n");
}
