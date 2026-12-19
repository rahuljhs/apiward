/** What the service can do with the files in a request. Nothing here touches a disk or the network. */
import {
  check,
  diffApis,
  diffExitCode,
  exitCode,
  formatSarif,
  MemoryHost,
  type ApiSpec,
  type CheckResult,
  type DiffResult,
  type FormatPack,
  type Host,
  type Rule,
} from "@apiward/engine";
import { planUpgrade } from "@apiward/format-openapi";
import { loadGraph } from "../diff.ts";
import type { ProjectRun } from "../project.ts";
import { packs, today, VERSION, withProjectRules } from "../runner.ts";
import { RequestProblem } from "./problem.ts";

/** Where the files of a request seem to be. */
const ROOT = "mem:///request/";

export interface Rules {
  readonly run: ProjectRun;
  readonly context: string;
  readonly revision: string;
  /** Time limit for rules in TypeScript or JavaScript. */
  readonly ruleTimeoutMs: number;
}

/** A description as it was sent: one file, or several by name. */
interface Source {
  readonly host: Host;
  readonly pack: FormatPack;
  readonly entry?: string;
  readonly files?: readonly string[];
}

export type Operation = "check" | "diff" | "precheck" | "upgrade";
export const OPERATIONS: Readonly<Record<Operation, readonly string[]>> = {
  check: ["spec", "api"],
  diff: ["spec", "base", "api"],
  precheck: ["spec", "base", "api"],
  upgrade: ["spec", "to"],
};

const bad = (detail: string) => new RequestProblem(400, detail);
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** `request` is the parsed JSON body. */
export async function perform(operation: Operation, request: unknown, rules: Rules, options: { readonly sarif?: boolean } = {}): Promise<{ readonly body: unknown; readonly pass?: boolean }> {
  if (!isRecord(request)) throw bad('send a JSON object, such as { "spec": "…" }');
  const known = OPERATIONS[operation];
  // A typo in "base" must not skip the comparison
  for (const key of Object.keys(request)) if (!known.includes(key)) throw bad(`unknown field "${key}"; ${operation} takes ${known.join(", ")}`);
  const text = (key: string) => {
    const value = request[key];
    if (value === undefined || value === null) return undefined;
    if (typeof value !== "string" || value === "") throw bad(`"${key}" must be a text`);
    return value;
  };
  const spec = await readSource(request["spec"], "spec");
  const name = text("api");
  const given = request["base"] === undefined || request["base"] === null ? undefined : await readSource(request["base"], "base");
  if (given !== undefined && given.pack !== spec.pack) throw new RequestProblem(422, `"base" is ${given.pack.id} and "spec" is ${spec.pack.id}, so they can't be compared`);

  switch (operation) {
    case "check": {
      const result = await checkSource(spec, name, rules);
      if (options.sarif) return { body: JSON.parse(clean(formatSarif(result, { toolVersion: VERSION, root: ROOT }))), pass: exitCode(result) === 0 };
      const report = checkReport(result);
      return { body: { version: 1, ...report, rules: { revision: rules.revision } }, pass: report.pass };
    }
    case "diff": {
      if (given === undefined) throw bad('"base" is missing: the version to compare with');
      const report = diffReport(await diffSources(given, spec, name, rules));
      return { body: { version: 1, ...report, rules: { revision: rules.revision } }, pass: report.pass };
    }
    case "precheck": {
      const checked = checkReport(await checkSource(spec, name, rules));
      const compared = given === undefined ? undefined : diffReport(await diffSources(given, spec, name, rules));
      const count = (n: number, what: string) => (n === 0 ? [] : [`${n} ${what}${n === 1 ? "" : "s"}`]);
      const reasons = [
        ...count(checked.summary.errors, "error"),
        ...count(compared?.summary.failing ?? 0, "breaking change"),
        ...new Set([...checked.problems, ...(compared?.problems ?? [])]),
      ];
      const pass = checked.pass && (compared?.pass ?? true);
      return { body: { version: 1, pass, reasons, check: checked, diff: compared ?? null, rules: { revision: rules.revision } }, pass };
    }
    case "upgrade":
      return { body: await upgrade(spec, text("to")) };
  }
}

// ---------------------------------------------------------------------------
// Input

const uriOf = (path: string) => new URL(path.split("/").map(encodeURIComponent).join("/"), ROOT).href;
const DEFINITION = /^\s*(?:extend\s+)?(?:type|schema|interface|enum|input|scalar|union|directive)\b[^:]*$/m;

async function readSource(value: unknown, field: string): Promise<Source> {
  if (value === undefined || value === null) throw bad(`"${field}" is missing: the API description`);
  const shape = `"${field}" must be the text of the description, or { "files": { "openapi.yaml": "…" }, "entry": "openapi.yaml" }`;
  let files: Record<string, string>;
  let entry: string | undefined;
  if (typeof value === "string") {
    const name = /^\s*\{/.test(value) ? "openapi.json" : packFor("openapi.yaml", value) === undefined && DEFINITION.test(value) ? "schema.graphql" : "openapi.yaml";
    files = { [name]: value };
    entry = name;
  } else if (isRecord(value)) {
    if (value["openapi"] !== undefined || value["swagger"] !== undefined) throw bad(`${shape}. Send the description as text, not as JSON inside JSON, so that results have the right line numbers`);
    const extra = Object.keys(value).find((k) => k !== "files" && k !== "entry");
    if (extra !== undefined) throw bad(`unknown field "${extra}" in "${field}"; ${shape}`);
    if (!isRecord(value["files"]) || Object.keys(value["files"]).length === 0) throw bad(shape);
    for (const [path, text] of Object.entries(value["files"])) {
      if (typeof text !== "string") throw bad(`"${path}" in "${field}" must have the text of the file`);
      if (path === "" || /^[/\\]|^[a-z][a-z0-9+.-]*:|\\/i.test(path) || path.split("/").some((s) => s === ".." || s === "." || s === "")) throw bad(`"${path}" in "${field}" must be a relative path with "/", such as "specs/openapi.yaml"`);
    }
    files = value["files"] as Record<string, string>;
    if (value["entry"] !== undefined) {
      if (typeof value["entry"] !== "string" || !Object.hasOwn(files, value["entry"])) throw bad(`"entry" in "${field}" must be the name of one of its files`);
      entry = value["entry"];
    }
  } else throw bad(shape);

  const host = new MemoryHost(new Map(Object.entries(files).map(([p, t]) => [uriOf(p), t])));
  const unknown = (what: string) => new RequestProblem(422, `${what} in "${field}" is not an OpenAPI or Swagger description, or a GraphQL schema`);
  if (entry !== undefined) {
    const pack = packFor(entry, files[entry] as string);
    if (pack === undefined) throw unknown(typeof value === "string" ? "the text" : `"${entry}"`);
    if (pack.assembleFiles !== undefined) return { host, pack, files: entryOnly(files, pack) };
    return { host, pack, entry: uriOf(entry) };
  }

  // The descriptions that no other one refers to
  const found = Object.keys(files).sort().flatMap((path) => {
    const pack = packFor(path, files[path] as string);
    return pack === undefined ? [] : [{ path, uri: uriOf(path), pack }];
  });
  const whole = found.filter((f) => f.pack.assembleFiles === undefined);
  const first = found[0];
  if (first === undefined) throw unknown("none of the files");
  if (whole.length === 0) return { host, pack: first.pack, files: found.map((f) => f.uri) };
  const used = new Set<string>();
  if (whole.length > 1) for (const f of whole) for (const uri of (await f.pack.assemble(f.uri, host)).documents.keys()) if (uri !== f.uri) used.add(uri);
  const roots = whole.filter((f) => !used.has(f.uri));
  const [root] = roots;
  if (root === undefined || roots.length > 1 || whole.length < found.length) throw bad(`"${field}" has several API descriptions (${(roots.length > 1 ? roots : found).map((f) => f.path).join(", ")}); name the one to use in "entry"`);
  return { host, pack: root.pack, entry: root.uri };
}

/** Every file of the same format is part of a GraphQL schema. */
function entryOnly(files: Readonly<Record<string, string>>, pack: FormatPack): string[] {
  return Object.keys(files).sort().filter((p) => packFor(p, files[p] as string) === pack).map(uriOf);
}

function packFor(path: string, text: string): FormatPack | undefined {
  return packs.find((p) => p.detect(uriOf(path), text) > 0.5);
}

// ---------------------------------------------------------------------------
// Results

/** Names of files as they were in the request. */
function clean(text: string): string {
  return text.replaceAll(ROOT, "");
}
const pathOf = (uri: string) => (uri.startsWith(ROOT) ? decodeURIComponent(uri.slice(ROOT.length)) : decodeURIComponent(uri));

async function checkSource(source: Source, name: string | undefined, rules: Rules): Promise<CheckResult> {
  const { run } = rules;
  const own = run.apis.find((a) => a.id === name);
  const api: ApiSpec = { ...own, id: name ?? "api", format: source.pack.id, ...(source.files !== undefined ? { files: source.files } : { entry: source.entry as string }) };
  return withProjectRules(
    run,
    (all: readonly Rule[]) =>
      check([api], { host: source.host, packs, context: rules.context, root: ROOT, rules: all, overrides: run.overrides, waivers: run.waivers, today: today(), recommended: run.recommended }),
    { timeoutMs: rules.ruleTimeoutMs },
  );
}

function checkReport(result: CheckResult) {
  const [api] = result.apis;
  const open = result.issues.filter((i) => i.suppressed === undefined);
  const count = (...severities: string[]) => open.filter((i) => severities.includes(i.severity)).length;
  return {
    pass: exitCode(result) === 0,
    api: { name: api?.api ?? "api", format: api?.format ?? null, version: api?.version ?? null },
    summary: { errors: count("error"), warnings: count("warn"), infos: count("info", "hint"), accepted: result.issues.length - open.length },
    problems: result.apis.flatMap((a) => [...a.toolErrors, ...(a.waiverProblems ?? []).map((w) => `ignored waiver: ${w.message}`)]).map(clean),
    issues: result.issues.map((i) => ({
      rule: i.ruleId,
      severity: i.severity,
      message: clean(i.message),
      why: i.why,
      ...(i.howToFix !== undefined ? { howToFix: i.howToFix } : {}),
      docs: i.docs,
      file: pathOf(i.location.uri),
      line: i.location.range.start.line,
      column: i.location.range.start.column,
      pointer: i.location.pointer,
      ...(i.suppressed !== undefined ? { accepted: { by: i.suppressed.kind, ...(i.suppressed.reason !== undefined ? { reason: i.suppressed.reason } : {}) } } : {}),
    })),
  };
}

async function diffSources(base: Source, spec: Source, name: string | undefined, rules: Rules): Promise<DiffResult> {
  const before = await loadGraph(base.pack, base.host, base.entry, base.files);
  const after = await loadGraph(spec.pack, spec.host, spec.entry, spec.files);
  const acknowledgements = rules.run.acceptedChanges.filter((w) => w.api === undefined || w.api === name);
  return diffApis(before, after, spec.pack, { today: today(), root: ROOT, acknowledgements });
}

type Place = NonNullable<DiffResult["changes"][number]["after"]>;

function diffReport(result: DiffResult) {
  const at = (l: Place) => ({ file: pathOf(l.uri), line: l.start.line, column: l.start.column, pointer: l.pointer });
  const { breaking, risky, safe, acknowledged, failing } = result.summary;
  return {
    pass: diffExitCode(result) === 0,
    from: result.beforeVersion ?? null,
    to: result.afterVersion ?? null,
    summary: { breaking, risky, safe, accepted: acknowledged, failing },
    problems: result.toolErrors.map(clean),
    changes: result.changes.map((c) => ({
      kind: c.kind,
      class: c.class,
      message: clean(c.message),
      why: c.why,
      ...(c.instead !== undefined ? { instead: c.instead } : {}),
      subject: c.subject,
      fails: c.fails,
      ...(c.before !== undefined ? { before: at(c.before) } : {}),
      ...(c.after !== undefined ? { after: at(c.after) } : {}),
      ...(c.acknowledged !== undefined ? { accepted: { reason: c.acknowledged.reason } } : {}),
    })),
  };
}

async function upgrade(source: Source, to: string | undefined) {
  if (to !== undefined && !["3.0", "3.1", "3.2"].includes(to)) throw bad(`"to" must be 3.0, 3.1 or 3.2`);
  if (source.entry === undefined) throw new RequestProblem(422, "a GraphQL schema has no version to upgrade to");
  const plan = await planUpgrade(source.entry, source.host, to);
  if ("reason" in plan) throw new RequestProblem(422, `the description ${clean(plan.reason).replace(" (apiward check shows where)", "")}`);
  const changes = [...new Set(plan.diff.changes.filter((c) => c.class !== "safe").map((c) => clean(c.message)))];
  return {
    version: 1,
    from: plan.from,
    to: plan.to,
    files: Object.fromEntries(plan.upgrade.files.map((f) => [pathOf(f.uri), f.after])),
    remarks: [
      ...plan.upgrade.remarks.map((r) => ({ message: clean(r.text), places: r.places.map((p) => ({ file: pathOf(p.uri), line: p.line })) })),
      ...plan.upgrade.files.filter((f) => !f.kept).map((f) => ({ message: "The comments could not be kept", places: [{ file: pathOf(f.uri), line: 1 }] })),
    ],
    newErrors: plan.newErrors.map((i) => ({ rule: i.ruleId, message: clean(i.message), file: pathOf(i.location.uri), line: i.location.range.start.line })),
    changesForClients: changes,
  };
}
