/** Turns the CLI's JSON reports into a PR comment, annotations and SARIF. Pure functions, no I/O. */

// The parts of the CLI's JSON (format version 1) used here. Declared locally:
// the Action runs the published CLI and imports nothing from this repository.
export interface Issue {
  readonly ruleId: string;
  readonly severity: "error" | "warn" | "info" | "hint";
  readonly message: string;
  readonly why: string;
  readonly docs: string;
  readonly api: string;
  readonly location: { readonly uri: string; readonly range: { readonly start: { readonly line: number; readonly column: number } } };
  readonly suppressed?: { readonly kind: "baseline" | "waiver" };
}

export interface CheckReport {
  readonly apis: readonly { readonly api: string; readonly toolErrors: readonly string[] }[];
  readonly issues: readonly Issue[];
  /** CLI 0.48 and later. */
  readonly configWarnings?: readonly string[];
}

export interface ChangeLocation {
  readonly uri: string;
  readonly start: { readonly line: number; readonly column: number };
}

export interface Change {
  readonly kind: string;
  readonly class: "breaking" | "risky" | "safe";
  readonly message: string;
  readonly subject: string;
  readonly why: string;
  /** Since 0.9. */
  readonly instead?: string;
  readonly before?: ChangeLocation;
  readonly after?: ChangeLocation;
  readonly acknowledged?: { readonly reason: string };
  /** Where an edited shared schema is used (CLI 0.2.3 and later). */
  readonly usedBy?: readonly string[];
  /** Set for a changed summary or description (CLI 0.46 and later). */
  readonly text?: unknown;
  readonly fails: boolean;
}

interface ToolSize {
  readonly operations: number;
  readonly characters: number;
}

export interface DiffReport {
  readonly apis: readonly {
    readonly api: string;
    readonly against?: string;
    readonly note?: string;
    /** The API could not be read; `note` says why (CLI 0.2.1 and later). */
    readonly failed?: true;
    readonly result?: { readonly changes: readonly Change[]; readonly toolErrors: readonly string[]; /** For AI agents (CLI 0.49 and later). */ readonly tools?: { readonly before?: ToolSize; readonly after?: ToolSize } };
  }[];
}

export interface ReportInput {
  /** Missing when the CLI stopped before reporting (e.g. an invalid config). */
  readonly check?: CheckReport;
  /** Missing when there was no base to compare with, or the CLI stopped. */
  readonly diff?: DiffReport;
  /** Messages from runs that produced no report. */
  readonly failures: readonly string[];
  /** With `strict-config`: what makes the check fail, although it finished. */
  readonly configMistakes?: readonly string[];
  readonly exitCode: number;
  readonly version: string;
  readonly base?: string;
  /** The checked-out commit, which line numbers refer to (on a PR, usually GitHub's test merge). */
  readonly head?: string;
  /** The commit to name in the footer: the PR's own head. */
  readonly commit?: string;
  /** Repository-relative path of an issue or change URI. */
  readonly path: (uri: string) => string;
  /** "https://github.com/owner/repo", for links to lines. */
  readonly repoUrl?: string;
}

/** A change, with the API it belongs to and how many times it repeats across media types. */
interface Found {
  readonly api: string;
  readonly against?: string;
  readonly change: Change;
  readonly count: number;
}

export interface Totals {
  readonly breaking: number;
  readonly errors: number;
  readonly warnings: number;
}

/** GitHub rejects comments over 65,536 characters. */
export const MAX_COMMENT = 65_000;
const MAX_ITEMS = 50;

export function activeIssues(check: CheckReport | undefined, severity: Issue["severity"]): Issue[] {
  return (check?.issues ?? []).filter((i) => i.severity === severity && i.suppressed === undefined);
}

export function totals(input: Pick<ReportInput, "check" | "diff">): Totals {
  return {
    breaking: changes(input.diff).filter((c) => c.change.fails).length,
    errors: activeIssues(input.check, "error").length,
    warnings: activeIssues(input.check, "warn").length,
  };
}

/** Changes per API; the same change in several media types (JSON, XML…) counts once. */
function changes(diff: DiffReport | undefined): Found[] {
  const out = new Map<string, Found>();
  for (const a of diff?.apis ?? []) {
    for (const change of a.result?.changes ?? []) {
      const key = JSON.stringify([a.api, change.class, change.kind, change.message, change.fails]);
      const seen = out.get(key);
      out.set(key, seen ? { ...seen, count: seen.count + 1 } : { api: a.api, ...(a.against !== undefined && { against: a.against }), change, count: 1 });
    }
  }
  return [...out.values()];
}

/** Why the run could not finish, if it could not. */
export function toolErrors(input: ReportInput): string[] {
  const out = new Set(input.failures);
  for (const a of input.check?.apis ?? []) for (const e of a.toolErrors) out.add(`${a.api}: ${e}`);
  for (const a of input.diff?.apis ?? []) for (const e of a.result?.toolErrors ?? []) out.add(`${a.api}: ${e}`);
  for (const a of input.diff?.apis ?? []) if (a.failed && a.note !== undefined) out.add(`${a.api}: ${a.note}`);
  return [...out];
}

/**
 * Whether a first comment is worth posting: something failed or the contract
 * changed. Existing warnings alone don't, or every unrelated PR would get one.
 */
export function worthCommenting(input: ReportInput): boolean {
  return input.exitCode !== 0 || changes(input.diff).length > 0;
}

export function renderReport(input: ReportInput): string {
  const t = totals(input);
  const all = changes(input.diff);
  const failed = toolErrors(input);
  const out: string[] = [`### ${headline(input, t)}`, ""];

  if (input.diff !== undefined && input.base !== undefined) {
    out.push(`Compared with \`${input.base.slice(0, 7)}\`.`, "");
  } else if (input.diff === undefined && input.base === undefined) {
    out.push("Rules only: there was no base revision to compare with.", "");
  }

  const mistakes = input.configMistakes ?? [];
  if (mistakes.length > 0) out.push("#### Mistakes in the config", "", ...limit(mistakes.map((m) => `- ${escapeMarkdown(m)}`)), "");
  if (failed.length > 0) {
    out.push("#### Could not finish", "", ...limit(failed.map((f) => `- ${escapeMarkdown(f)}`)), "");
  }

  const explained = new Set<string>(); // what to do instead: once per kind
  const failing = all.filter((c) => c.change.fails);
  if (failing.length > 0) {
    out.push(`#### Breaking changes (${failing.length})`, "", ...limit(failing.map((c) => changeLine(c, input, true, explained))), "");
    out.push(...acknowledgeHelp(failing));
  }

  const errors = activeIssues(input.check, "error");
  if (errors.length > 0) out.push(`#### Errors (${errors.length})`, "", ...limit(errors.map((i) => issueLine(i, input, true))), "");

  const isText = (c: Found) => c.change.text !== undefined;
  const risky = all.filter((c) => c.change.class === "risky" && !isText(c));
  if (risky.length > 0) {
    out.push(`#### Changes that may affect clients (${risky.length})`, "", ...limit(risky.map((c) => changeLine(c, input, true, explained))), "");
  }

  const texts = all.filter(isText);
  if (texts.length > 0) {
    out.push(`#### Changed descriptions (${texts.length})`, "", ...limit(texts.map((c) => changeLine(c, input, true, explained))), "");
  }

  const sizes = (input.diff?.apis ?? []).flatMap((a) => {
    const t = a.result?.tools;
    if (t === undefined) return [];
    if (t.before === undefined || t.after === undefined) return [`- ${code(a.api)}: too large to measure`];
    if (t.before.characters === t.after.characters && t.before.operations === t.after.operations) return [];
    const n = (x: number) => x.toLocaleString("en-US");
    return [`- ${code(a.api)}: ${n(t.before.operations)} → ${n(t.after.operations)} operations, ${n(t.before.characters)} → ${n(t.after.characters)} characters`];
  });
  if (sizes.length > 0) out.push("#### Size as tools for an AI agent", "", ...limit(sizes), "");

  const allowed = all.filter((c) => c.change.class === "breaking" && !c.change.fails);
  out.push(...details(`Breaking changes that are allowed (${allowed.length})`, allowed.map((c) => changeLine(c, input, false))));
  const warnings = activeIssues(input.check, "warn");
  out.push(...details(`Warnings (${warnings.length})`, warnings.map((i) => issueLine(i, input, false))));
  const safe = all.filter((c) => c.change.class === "safe");
  out.push(...details(`Safe changes (${safe.length})`, safe.map((c) => changeLine(c, input, false))));

  const notes = (input.diff?.apis ?? []).filter((a) => a.note !== undefined && !a.failed).map((a) => `${code(a.api)}: ${escapeMarkdown(a.note ?? "")}`);
  if (notes.length > 0) out.push(...limit(notes.map((n) => `- ${n}`)), "");

  const suppressed = (input.check?.issues ?? []).filter((i) => i.suppressed !== undefined).length;
  const footer = [`Apiward ${input.version}`];
  if (suppressed > 0) footer.push(`${plural(suppressed, "issue")} in a baseline or waived`);
  const commit = input.commit ?? input.head;
  if (commit !== undefined) footer.push(`commit ${commit.slice(0, 7)}`);
  const foot = `<sub>${footer.join(" · ")}</sub>\n`;

  const body = `${out.join("\n").trimEnd()}\n\n`;
  return body.length + foot.length <= MAX_COMMENT ? body + foot : shorten(body, foot);
}

/** Cut at a line break and close an open <details>, so the rest still renders. */
function shorten(body: string, foot: string): string {
  const note = "\n\n_The report was too long and has been cut. Run `apiward check` and `apiward diff` locally for all of it._\n\n";
  let cut = body.slice(0, MAX_COMMENT - foot.length - note.length - 40);
  cut = cut.slice(0, cut.lastIndexOf("\n"));
  if ((cut.match(/^~~~~/gm)?.length ?? 0) % 2 === 1) cut += "\n~~~~";
  if (cut.lastIndexOf("<details>") > cut.lastIndexOf("</details>")) cut += "\n\n</details>";
  return cut + note + foot;
}

function headline(input: ReportInput, t: Totals): string {
  const parts: string[] = [];
  if (t.breaking > 0) parts.push(plural(t.breaking, "breaking change"));
  if (t.errors > 0) parts.push(plural(t.errors, "error"));
  const mistakes = input.configMistakes?.length ?? 0;
  if (mistakes > 0) parts.push(plural(mistakes, "mistake in the config", "mistakes in the config"));
  if (input.exitCode >= 3 && (mistakes === 0 || toolErrors(input).length > 0)) parts.push("could not finish");
  if (input.exitCode !== 0) return `❌ Apiward: ${parts.join(", ") || "failed"}`;
  return `✅ Apiward: ${input.diff ? "no errors or unacknowledged breaking changes" : "no errors"}`;
}

function changeLine(f: Found, input: ReportInput, why: boolean, explained = new Set<string>()): string {
  const c = f.change;
  const instead = why && c.instead !== undefined && !explained.has(c.kind) ? ` **Instead:** ${advice(c.instead)}` : "";
  explained.add(c.kind);
  const uses = c.usedBy ?? [];
  const used = uses.length > 0 ? ` (used by ${uses.slice(0, 5).map(escapeMarkdown).join(", ")}${uses.length > 5 ? ` and ${uses.length - 5} more` : ""})` : "";
  const times = (f.count > 1 ? ` (×${f.count} media types)` : "") + used;
  const at = c.after ?? c.before;
  const rev = c.after !== undefined ? input.head : input.base;
  const note = c.acknowledged ? ` _Acknowledged: ${escapeMarkdown(c.acknowledged.reason)}_` : f.against !== undefined ? ` _New version of ${escapeMarkdown(f.against)}_` : "";
  return `- ${code(f.api)} ${escapeMarkdown(c.message)}${times}${why && c.why ? `: ${escapeMarkdown(c.why)}` : ""}${instead}${note} ${at ? `${link(at.uri, at.start.line, rev, input)} ` : ""}${code(c.kind)}`;
}

function issueLine(i: Issue, input: ReportInput, why: boolean): string {
  const rule = /^https:\/\/[^\s()<>]+$/.test(i.docs) ? `[${code(i.ruleId)}](${i.docs})` : code(i.ruleId);
  return `- ${code(i.api)} ${escapeMarkdown(i.message)}${why && i.why ? `: ${escapeMarkdown(i.why)}` : ""} ${link(i.location.uri, i.location.range.start.line, input.head, input)} ${rule}`;
}

function link(uri: string, line: number, rev: string | undefined, input: ReportInput): string {
  const path = input.path(uri);
  const label = code(`${path}:${line}`);
  if (input.repoUrl === undefined || rev === undefined || /^[a-z]+:\/\//i.test(path)) return label;
  const encoded = path.split("/").map((s) => encodeURIComponent(s).replace(/[()]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)).join("/");
  return `[${label}](${input.repoUrl}/blob/${rev}/${encoded}#L${line})`;
}

/** What to add to the waivers file when the break is intentional (FR-BC-4). */
function acknowledgeHelp(failing: readonly Found[]): string[] {
  const entries = failing.slice(0, MAX_ITEMS).flatMap(({ api, change, count }) => [
    `- change: ${change.kind}`,
    `  api: ${JSON.stringify(api)}`,
    `  subject: ${JSON.stringify(count > 1 ? `${change.subject.split(" ").slice(0, 2).join(" ")} *` : change.subject)}`,
    `  reason: "…"`,
  ]);
  return [
    "<details><summary>Intentional? Acknowledge them in the waivers file</summary>",
    "",
    "Add to `.apiward/waivers.yaml` (or the file set by `waivers` in your config), with a reason:",
    "",
    "~~~~yaml",
    ...entries,
    "~~~~",
    "",
    "</details>",
    "",
  ];
}

function details(summary: string, lines: readonly string[]): string[] {
  return lines.length === 0 ? [] : [`<details><summary>${summary}</summary>`, "", ...limit(lines), "", "</details>", ""];
}

function limit(lines: readonly string[]): string[] {
  return lines.length <= MAX_ITEMS ? [...lines] : [...lines.slice(0, MAX_ITEMS), `- …and ${lines.length - MAX_ITEMS} more`];
}

function plural(n: number, word: string, many = `${word}s`): string {
  return `${n} ${n === 1 ? word : many}`;
}

/**
 * Spec text is written by PR authors: keep it from becoming Markdown or HTML,
 * and from mentioning people (GraphQL's @deprecated) or linking issues (#1).
 */
export function escapeMarkdown(text: string): string {
  return text
    .replace(/\s+/g, " ")
    .replace(/&/g, "&amp;")
    .replace(/[\\`*_~[\]|]/g, (ch) => `\\${ch}`)
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/@(?=\w)/g, "@\u200b")
    .replace(/#(?=\d)/g, "#\u200b");
}

/** Apiward's own words, where `this` is code. */
function advice(text: string): string {
  return text.split(/`([^`]*)`/).map((part, i) => (i % 2 === 1 ? code(part) : escapeMarkdown(part))).join("");
}

function code(text: string): string {
  return `\`${text.replace(/\s+/g, " ").replace(/`/g, "'")}\``;
}

/** Workflow commands that show problems on the PR's files. GitHub shows 10 errors a step, so breaking changes go first. */
export function annotations(input: ReportInput): string[] {
  const out: string[] = [];
  for (const { api, change: c } of changes(input.diff).filter((f) => f.change.fails)) {
    // A removed element has no line in the new file: annotate the file itself.
    const at = c.after ?? c.before;
    out.push(
      command("error", { ...(at && { file: input.path(at.uri) }), ...(c.after && { line: c.after.start.line, col: c.after.start.column }), title: `Breaking change in ${api}` }, `${c.message}. ${c.why} (${c.kind})`),
    );
  }
  for (const severity of ["error", "warn"] as const) {
    for (const i of activeIssues(input.check, severity)) {
      const { line, column } = i.location.range.start;
      out.push(command(severity === "error" ? "error" : "warning", { file: input.path(i.location.uri), line, col: column, title: i.ruleId }, `${i.message}. ${i.why}`));
    }
  }
  return out;
}

export function command(name: string, props: Readonly<Record<string, string | number>>, message: string): string {
  const data = (s: string) => s.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
  const prop = (s: string) => data(s).replace(/:/g, "%3A").replace(/,/g, "%2C");
  const list = Object.entries(props).map(([k, v]) => `${k}=${prop(String(v))}`);
  return `::${name}${list.length > 0 ? ` ${list.join(",")}` : ""}::${data(message)}`;
}

/**
 * Fit the CLI's SARIF to code scanning: paths relative to the repository (the
 * CLI makes them relative to the config's folder), and without baselined or
 * waived results, which code scanning would open as alerts.
 */
export function sarifForCodeScanning(text: string, path: (uri: string) => string): string {
  interface Artifact { uri: string; uriBaseId?: string }
  interface Run {
    originalUriBaseIds?: Record<string, { uri: string }>;
    results: { suppressions?: unknown[]; locations: { physicalLocation: { artifactLocation: Artifact } }[] }[];
  }
  const log = JSON.parse(text) as { runs: Run[] };
  for (const run of log.runs) {
    const root = run.originalUriBaseIds?.["%SRCROOT%"]?.uri;
    delete run.originalUriBaseIds;
    run.results = run.results.filter((r) => (r.suppressions?.length ?? 0) === 0);
    for (const r of run.results) {
      for (const l of r.locations) {
        const a = l.physicalLocation.artifactLocation;
        const absolute = a.uriBaseId !== undefined && root !== undefined ? new URL(a.uri, root).href : a.uri;
        const rel = path(absolute);
        l.physicalLocation.artifactLocation = { uri: /^[a-z]+:\/\//i.test(rel) ? rel : encodeURI(rel) };
      }
    }
  }
  return `${JSON.stringify(log, null, 2)}\n`;
}
