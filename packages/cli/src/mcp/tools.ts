/** What an agent can ask for over MCP. Each tool runs the command of the same name, so its results are the same. */
import { readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ApiDiff } from "../diff.ts";
import { adviceOf, loadConfig, type CheckResult, type Issue } from "@apiward/engine";
import { findConfig } from "../project.ts";
import type { Run } from "./run.ts";

/** What the caller can correct: it is told as the result of the tool, and not as an error of the protocol. */
export class ToolProblem extends Error {}

type Property = { readonly type: "string" | "integer" | "boolean" | "array"; readonly description: string; readonly items?: { readonly type: "string" }; readonly minimum?: number; readonly maximum?: number; readonly maxItems?: number };
type Arguments = Readonly<Record<string, unknown>>;

interface Tool {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly properties: Readonly<Record<string, Property>>;
  readonly required?: readonly string[];
  run(args: Arguments, context: Context): Promise<string>;
}

export interface Context {
  /** Files have to be in it. */
  readonly folder: string;
  /** Decides the severities; undefined for that of the project. */
  readonly context: string | undefined;
  readonly signal: AbortSignal;
  readonly command: (args: readonly string[], signal: AbortSignal) => Promise<Run>;
}

const USUAL = 50;
const limit: Property = { type: "integer", description: `The most results to list (default: ${USUAL}). The totals always count all of them.`, minimum: 1, maximum: 1000 };
const apis: Property = { type: "array", items: { type: "string" }, maxItems: 100, description: "Only these APIs, by their names in .apiward.yaml." };

const check: Tool = {
  name: "check",
  title: "Check API descriptions",
  description:
    "Checks OpenAPI (3.x), Swagger 2.0 and GraphQL SDL files: whether they follow the specification, what is missing, the project's own rules, and its limit for the size of an API as tools. Use it after writing or changing an API description. Without `files` it checks the project's APIs with the rules in .apiward.yaml; with `files`, those files with the built-in rules. Returns the problems with file, line and how to fix each rule. `pass` is false if CI would fail; `mandatoryRulesThatFail` says why where the project lists mandatory rules.",
  properties: {
    files: { type: "array", items: { type: "string" }, maxItems: 100, description: "Paths of the entry files, relative to the project folder. Files that they refer to are read too." },
    apis,
    limit,
  },
  async run(args, context) {
    const files = list(args["files"]).map((f) => inside(context.folder, f));
    const run = await context.command(["check", "--format", "json", `--context=${context.context ?? (files.length > 0 ? "ci" : contextOf(context.folder))}`, ...list(args["apis"]).map((a) => `--api=${a}`), ...files], context.signal);
    const result = parsed<{ readonly apis: readonly (CheckResult["apis"][number] & { readonly mandatoryRulesThatFail?: readonly string[] })[]; readonly issues: readonly (Issue & { readonly mandatory?: true })[] }>(run);
    const order = { error: 0, warn: 1, info: 2 } as Readonly<Record<string, number>>;
    const open = result.issues.filter((i) => i.suppressed === undefined);
    // A mandatory rule also counts where the description waives it
    const listed = result.issues.filter((i) => i.suppressed === undefined || i.mandatory);
    const shown = listed.toSorted((a, b) => Number(b.mandatory ?? false) - Number(a.mandatory ?? false) || (order[a.severity] ?? 3) - (order[b.severity] ?? 3)).slice(0, most(args));
    const count = (severity: string) => open.filter((i) => i.severity === severity).length;
    const problems = result.apis.flatMap((a) => a.toolErrors.map((e) => `${a.api}: ${e}`));
    const failing = result.apis.flatMap((a) => (a.mandatoryRulesThatFail?.length ? [[a.api, a.mandatoryRulesThatFail] as const] : []));
    const rules = new Map<string, Issue>();
    for (const i of shown) if (!rules.has(i.ruleId)) rules.set(i.ruleId, i);
    const advice = adviceOf(shown);
    return answer(run, problems, {
      pass: run.code === 0,
      totals: { errors: count("error"), warnings: count("warn"), infos: count("info") },
      apis: result.apis.map((a) => a.api),
      ...(failing.length > 0 ? { mandatoryRulesThatFail: Object.fromEntries(failing) } : {}),
      issues: shown.map((i) => ({ rule: i.ruleId, severity: i.severity, message: i.message, file: shownPath(context.folder, i.location.uri), line: i.location.range.start.line, column: i.location.range.start.column, pointer: i.location.pointer, ...(i.mandatory ? { mandatory: true } : {}), ...(i.suppressed !== undefined ? { acceptedIn: acceptedIn(i.suppressed) } : {}) })),
      ...omitted(listed.length - shown.length),
      // Once per rule, and not with each issue
      rules: Object.fromEntries([...rules].map(([id, i]) => [id, { ...advice.get(id), docs: i.docs }])),
    });
  },
};

const diff: Tool = {
  name: "diff",
  title: "Find breaking changes",
  description:
    "Compares two versions of an API and says which changes can break its clients, with a way to avoid each. Use it before you finish a change to a published API. Either give `base`, a git revision such as origin/main, to compare the project's APIs in .apiward.yaml with it; or `old` and `new`, two files. Changes are breaking, risky or safe. `pass` is what CI would say.",
  properties: {
    base: { type: "string", description: "Git branch, tag or commit to compare the working copy with, such as origin/main." },
    old: { type: "string", description: "Path of the old version, relative to the project folder." },
    new: { type: "string", description: "Path of the new version, relative to the project folder." },
    apis,
    includeSafe: { type: "boolean", description: "Also list safe changes (default: false)." },
    limit,
  },
  async run(args, context) {
    const { base, old, new: now } = args as { base?: string; old?: string; new?: string };
    if (base === undefined ? old === undefined || now === undefined : old !== undefined || now !== undefined) throw new ToolProblem('give either "base", or both "old" and "new"');
    if (base !== undefined && !/^[^-\s:][^\s:]*$/.test(base)) throw new ToolProblem('"base" must be a branch, a tag or a commit, such as origin/main');
    if (base === undefined && args["apis"] !== undefined) throw new ToolProblem('"apis" goes with "base"; two files are one API');
    const what = base !== undefined ? [`--base=${base}`, ...list(args["apis"]).map((a) => `--api=${a}`)] : [old, now].map((f) => inside(context.folder, f as string));
    const run = await context.command(["diff", "--format", "json", ...what], context.signal);
    const { apis: diffs } = parsed<{ readonly apis: readonly ApiDiff[] }>(run);
    // Its addresses are relative to the config, or to the folder for two files
    const config = base === undefined ? undefined : findConfig(context.folder);
    const root = pathToFileURL(`${config === undefined ? context.folder : dirname(config)}${sep}`).href;
    const all = diffs.flatMap((d) => (d.result?.changes ?? []).map((change) => ({ api: d.api, change })));
    const wanted = all.filter(({ change }) => args["includeSafe"] === true || change.class !== "safe");
    const order = { breaking: 0, risky: 1, safe: 2 };
    const shown = wanted.toSorted((a, b) => Number(b.change.fails) - Number(a.change.fails) || order[a.change.class] - order[b.change.class] || Number(a.change.text !== undefined) - Number(b.change.text !== undefined)).slice(0, most(args));
    const count = (name: string) => all.filter(({ change }) => change.class === name).length;
    const problems = diffs.flatMap((d) => [...(d.result?.toolErrors ?? []), ...(d.failed ? [d.note ?? "can't be read"] : [])].map((e) => `${d.api}: ${e}`));
    return answer(run, problems, {
      pass: run.code === 0,
      totals: { breaking: count("breaking"), risky: count("risky"), safe: count("safe"), failing: all.filter(({ change }) => change.fails).length },
      apis: diffs.map((d) => ({ api: d.api, ...(d.against !== undefined ? { against: d.against } : {}), ...(d.note !== undefined ? { note: d.note } : {}) })),
      changes: shown.map(({ api, change: c }) => {
        const at = c.after ?? c.before;
        return { api, kind: c.kind, class: c.class, fails: c.fails, message: c.message, subject: c.subject, why: c.why, instead: c.instead, ...(at !== undefined ? { file: shownPath(context.folder, /^[a-z][a-z0-9+.-]*:\/\//i.test(at.uri) ? at.uri : root + at.uri), line: at.start.line, ...(c.after === undefined ? { inOldVersion: true } : {}) } : {}), accepted: c.acknowledged?.reason };
      }),
      ...omitted(wanted.length - shown.length),
    });
  },
};

const explain: Tool = {
  name: "explain",
  title: "Explain a rule",
  description: "Says what a rule checks, why it matters and how to fix it, with a link to the specification or the documentation. For a built-in rule, such as oas3.1/path-params-declared, or one of the project and its rule packs, with the file that has it.",
  properties: { rule: { type: "string", description: "The ID of the rule." } },
  required: ["rule"],
  async run(args, context) {
    const rule = args["rule"] as string;
    if (!/^[\w.-]+\/[\w.-]+$/.test(rule) || rule.startsWith("-")) throw new ToolProblem('"rule" must be an ID such as oas3.1/path-params-declared');
    const run = await context.command(["explain", rule], context.signal);
    if (run.code !== 0) throw new ToolProblem(run.errors.trim());
    return run.output.trim();
  },
};

const TOOLS: readonly Tool[] = [check, diff, explain];

export const listed = TOOLS.map(({ name, title, description, properties, required }) => ({
  name,
  title,
  description,
  inputSchema: { type: "object", properties, ...(required !== undefined ? { required } : {}), additionalProperties: false },
  annotations: { title, readOnlyHint: true, openWorldHint: false },
}));

export const toolNamed = (name: unknown): Tool | undefined => TOOLS.find((t) => t.name === name);

/** Says what is wrong with the arguments, so that the caller can correct them. */
export function verify(tool: Tool, args: Arguments): void {
  const names = Object.keys(tool.properties);
  for (const name of tool.required ?? []) if (args[name] === undefined) throw new ToolProblem(`"${name}" is missing`);
  for (const [name, value] of Object.entries(args)) {
    const p = Object.hasOwn(tool.properties, name) ? tool.properties[name] : undefined;
    // A misspelled one must not be ignored: the result would be about something else
    if (p === undefined) throw new ToolProblem(`unknown argument "${name.slice(0, 100)}"; ${tool.name} takes ${names.join(", ")}`);
    const text = (v: unknown) => typeof v === "string" && v !== "" && !v.includes("\0");
    const fits =
      p.type === "array" ? Array.isArray(value) && value.length > 0 && value.length <= (p.maxItems ?? Infinity) && value.every(text)
      : p.type === "string" ? text(value)
      : p.type === "boolean" ? typeof value === "boolean"
      : Number.isInteger(value) && (value as number) >= (p.minimum ?? -Infinity) && (value as number) <= (p.maximum ?? Infinity);
    if (!fits) throw new ToolProblem(`"${name}" must be ${p.type === "array" ? `a list of 1 to ${p.maxItems} texts` : p.type === "integer" ? `a whole number from ${p.minimum} to ${p.maximum}` : p.type === "string" ? "a text" : "true or false"}`);
  }
}

/** The context that the config sets, or `ci`: `dev` is what a config has that sets none. */
function contextOf(folder: string): string {
  const path = findConfig(folder);
  if (path === undefined) return "ci";
  try {
    const set = loadConfig(readFileSync(path, "utf8"), pathToFileURL(path).href).config?.context;
    return set === undefined || set === "dev" ? "ci" : set;
  } catch {
    return "ci"; // the command says what is wrong with the config
  }
}

/** A mandatory rule counts although this accepts the issue. */
const acceptedIn = ({ kind, source }: NonNullable<Issue["suppressed"]>) =>
  kind === "baseline" ? "the baseline" : source !== undefined && /\/x-apiward-waive(?: \[\d+\])?$/.test(source) ? "the description" : "the waivers file";

const list = (value: unknown): readonly string[] => (value as readonly string[] | undefined) ?? [];
const most = (args: Arguments): number => (args["limit"] as number | undefined) ?? USUAL;
const omitted = (n: number) => (n > 0 ? { omitted: n, note: `${n} more are not listed; raise "limit", or fix these first` } : {});

const leavesFolder = (from: string) => from === ".." || from.startsWith(`..${sep}`) || isAbsolute(from);

/** A file as the caller would name it, and not as a URI. */
function shownPath(folder: string, uri: string): string {
  if (!uri.startsWith("file:")) return uri;
  const path = fileURLToPath(uri);
  const from = relative(folder, path);
  return (leavesFolder(from) ? path : from).split(sep).join("/");
}

/** The absolute path of a file in the folder. Links that lead out of it don't count. */
function inside(folder: string, file: string): string {
  let path: string;
  try {
    path = realpathSync(resolve(folder, file));
  } catch {
    throw new ToolProblem(`there is no file "${file}" in ${folder}`);
  }
  const from = relative(folder, path);
  if (leavesFolder(from)) throw new ToolProblem(`"${file}" is outside ${folder}, the folder that this server was started for`);
  return path;
}

function parsed<T>(run: Run): T {
  try {
    return JSON.parse(run.output) as T;
  } catch {
    // The command says on the other channel why there is no result
    throw new ToolProblem(run.errors.trim() || `the command ended with code ${run.code}`);
  }
}

/** Nothing that couldn't be read may look like a pass. */
function answer(run: Run, problems: readonly string[], result: object): string {
  const notes = run.errors.split("\n").filter((l) => l.trim() !== "");
  const text = JSON.stringify({ ...(problems.length > 0 ? { problems } : {}), ...result, ...(notes.length > 0 ? { notes } : {}) });
  if (run.code === 3 || problems.length > 0) throw new ToolProblem(text);
  return text;
}
