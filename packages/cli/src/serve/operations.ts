/** What the service can do with the files in a request. Nothing here touches a disk or the network. */
import {
  check,
  diffApis,
  diffExitCode,
  formatSarif,
  MemoryHost,
  readsCompanions,
  type ApiSpec,
  type CheckOptions,
  type CheckResult, type Issue,
  type DiffResult,
  type FormatPack,
  type Host,
  type ProjectConfig,
  type Rule,
} from "@apiward/engine";
import { compareWithGateway, planUpgrade } from "@apiward/format-openapi";
import { loadGraph } from "../diff.ts";
import { allowBreaking, BREAKING_CHANGES, comparesMandatory, failedRules, gatedExitCode, gateFor, trafficRulesIn } from "../gate.ts";
import { packs, today, VERSION, VERSIONS, withProjectRules } from "../runner.ts";
import { RequestProblem, type Code } from "./problem.ts";
import type { Rules, Service } from "./rules.ts";

/** Where the files of a request seem to be. */
const ROOT = "mem:///request/";

/** A description as it was sent: one file, or several by name. */
export interface Source {
  readonly host: Host;
  /** The names of the files, as they were sent. */
  readonly paths: ReadonlySet<string>;
  readonly pack: FormatPack;
  readonly entry?: string;
  readonly files?: readonly string[];
  /** decK files with the plugins, in the same host. */
  readonly companions?: readonly string[];
  /** The decK files that the config has for the API, and that the request doesn't have. */
  readonly missing?: readonly string[];
}

export type Operation = "check" | "diff" | "precheck" | "precheck/batch" | "compare" | "upgrade" | "rules/test";
export const OPERATIONS: Readonly<Record<Operation, readonly string[]>> = {
  check: ["spec", "api", "ruleset", "kong"],
  diff: ["spec", "base", "api", "ruleset"],
  precheck: ["spec", "base", "api", "ruleset", "kong", "acceptBreaking"],
  "precheck/batch": ["items"],
  compare: ["backend", "gateway", "gatewayPrefix", "backendPrefix"],
  upgrade: ["spec", "to"],
  "rules/test": ["rules", "specs"],
};

/** In `notChecked`: the gate has rules for recorded requests. */
const TRAFFIC = "traffic";
/** In `notChecked`: the API has plugin files, and the request didn't send all of them. */
const KONG = "kong";

export const bad = (code: Code, detail: string) => new RequestProblem(400, code, detail);
export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** `request` is the parsed JSON body. */
export async function perform(operation: Exclude<Operation, "rules/test" | "precheck/batch">, request: unknown, service: Service, options: { readonly sarif?: boolean } = {}): Promise<{ readonly body: unknown; readonly pass?: boolean }> {
  if (!isRecord(request)) throw bad("INVALID_REQUEST", 'send a JSON object, such as { "spec": "…" }');
  const known = OPERATIONS[operation];
  // A typo in "base" must not skip the comparison
  for (const key of Object.keys(request)) if (!known.includes(key)) throw bad("UNKNOWN_FIELD", `unknown field "${key}"; ${operation} takes ${known.join(", ")}`);
  const text = (key: string) => {
    const value = request[key];
    if (value === undefined || value === null) return undefined;
    if (typeof value !== "string" || value === "") throw bad("INVALID_FIELD", `"${key}" must be a text`);
    return value;
  };
  if (operation === "compare") {
    const prefix = (key: string) => {
      const value = request[key];
      if (value === undefined || value === null) return undefined;
      if (typeof value !== "string" || !/^(?:\/.*[^/])?$/s.test(value)) throw bad("INVALID_FIELD", `"${key}" must be a path such as "/shop", or "" for none`);
      return value;
    };
    return compare(await readSource(request["backend"], "backend"), await readSource(request["gateway"], "gateway"), prefix("gatewayPrefix"), prefix("backendPrefix"));
  }
  const name = text("api");
  const rules = rulesFor(service, name, text("ruleset"));
  const used = { revision: rules.revision, ruleset: rules.ruleset ?? null };
  const spec = await withPlugins(await readSource(request["spec"], "spec"), request["kong"], rules, name);
  const given = request["base"] === undefined || request["base"] === null ? undefined : await readSource(request["base"], "base");
  if (given !== undefined && given.pack !== spec.pack) throw new RequestProblem(422, "FORMATS_DIFFER", `"base" is ${given.pack.id} and "spec" is ${spec.pack.id}, so they can't be compared`);

  const gate = gateFor(rules.config, name);
  const missing = spec.missing ?? [];
  const traffic = trafficRulesIn(gate);
  const skipped = [...(missing.length > 0 ? [KONG] : []), ...(traffic.length > 0 ? [TRAFFIC] : [])];
  const skippedNotes = [...(missing.length === 0 ? [] : [spec.companions === undefined ? `Kong's plugins were not checked: this API has ${missing.join(", ")}, and the request has no "kong"` : `Kong's plugins were not all checked: this API also has ${missing.join(", ")}, and "kong" in the request doesn't`]), ...(traffic.length === 0 ? [] : [`${traffic.join(", ")} can only be checked with recorded requests: see apiward verify`])];

  switch (operation) {
    case "check": {
      const result = await checkSource(spec, name, rules);
      if (options.sarif) return { body: JSON.parse(clean(formatSarif(result, { toolVersion: VERSION, root: ROOT, notChecked: skippedNotes }))), pass: gatedExitCode(result, rules.config) === 0 };
      const report = checkReport(result, rules.config);
      return { body: { version: 1, ...report, notChecked: skipped, rules: used }, pass: report.pass };
    }
    case "diff": {
      if (given === undefined) throw bad("MISSING_FIELD", '"base" is missing: the version to compare with');
      const result = await diffSources(given, spec, name, rules);
      const report = diffReport(comparesMandatory(gate) ? result : allowBreaking(result));
      return { body: { version: 1, ...report, rules: used }, pass: report.pass };
    }
    case "precheck": {
      const reason = text("acceptBreaking")?.trim();
      if (reason === "") throw bad("INVALID_FIELD", '"acceptBreaking" must be the reason for the breaking changes');
      const result = await checkSource(spec, name, rules);
      const checked = checkReport(result, rules.config);
      const found = given === undefined ? undefined : await diffSources(given, spec, name, rules);
      const allowed = gate?.acceptBreaking ?? false;
      const accepting = reason !== undefined && allowed;
      const compared = found && diffReport(!comparesMandatory(gate) ? allowBreaking(found) : accepting ? allowBreaking(found, reason) : found, found);
      const failed = gate === undefined ? undefined : failedRules(result.issues, gate);
      const breaking = compared?.summary.failing ?? 0;
      const uncompared = given === undefined && comparesMandatory(gate);
      const needsBase = uncompared && gate?.requireBase === true;
      const reasons = [
        ...ruleReasons(checked, failed),
        ...count(breaking, "breaking change"),
        ...(needsBase ? ['"base" is missing, so breaking changes could not be checked'] : []),
        ...new Set([...checked.problems, ...(compared?.problems ?? [])]),
      ];
      const advice = [
        ...(needsBase ? ['Send the previous version as "base". For the first version of an API, send the description itself'] : []),
        ...(breaking > 0 && reason !== undefined ? ["This service doesn't accept breaking changes on request"] : []),
        ...(breaking > 0 ? [`If it is intended, deprecate first and remove later, or publish a new version${allowed ? ', or send the reason as "acceptBreaking"' : ""}`] : []),
      ];
      const pass = checked.pass && (compared?.pass ?? true) && !needsBase;
      const decided = gate === undefined ? null : { mandatory: gate.mandatory, failed: [...(failed ?? []).map((f) => f.rule), ...(breaking > 0 || needsBase ? [BREAKING_CHANGES] : [])] };
      const report = printable(name, pass, { ruleset: rules.ruleset, uncompared, skippedNotes, blocking: checked.issues.filter((_, n) => (failed === undefined ? result.issues[n]?.severity === "error" && result.issues[n]?.suppressed === undefined : failed.some((f) => f.issues.includes(result.issues[n] as Issue)))), checked, compared, advice, problems: [...new Set([...checked.problems, ...(compared?.problems ?? [])])] });
      return { body: { version: 1, pass, reasons, advice, report, notChecked: [...(uncompared ? [BREAKING_CHANGES] : []), ...skipped], gate: decided, check: checked, diff: compared ?? null, rules: used }, pass };
    }
    case "upgrade":
      return { body: await upgrade(spec, text("to")) };
  }
}

const count = (n: number, what: string) => (n === 0 ? [] : [`${n} ${what}${n === 1 ? "" : "s"}`]);

export const ruleReasons = (checked: ReturnType<typeof checkReport>, failed: ReturnType<typeof failedRules> | undefined): string[] =>
  failed === undefined ? count(checked.summary.errors, "error") : failed.map((f) => `${f.rule} failed in ${count(f.places, "place")[0]}`);

/** `*` stands for any text. */
const matches = (pattern: string, name: string) => new RegExp(`^${pattern.split("*").map((s) => s.replace(/[\\^$.|?+()[\]{}]/g, "\\$&")).join(".*")}$`, "s").test(name);

export function rulesFor(service: Service, api: string | undefined, wanted: string | undefined): Rules {
  const listed = api === undefined ? undefined : service.rulesetOf.get(api);
  // A request can't get around what the owner of the rules decided for an API
  if (listed !== undefined && wanted !== undefined && wanted !== listed) throw bad("RULESET_NOT_ALLOWED", `the API "${api}" uses the rule set "${listed}" here; leave "ruleset" out`);
  const found = service.sets.get(wanted ?? listed);
  const only = wanted === undefined || listed !== undefined ? undefined : found?.config?.rulesets[wanted]?.onlyFor;
  if (only !== undefined && !only.some((pattern) => matches(pattern, api ?? ""))) {
    throw bad("RULESET_NOT_ALLOWED", `the rule set "${wanted}" is only for ${only.join(", ")} here; ${api === undefined ? 'name the API in "api"' : `"${api}" uses the general rules, so leave "ruleset" out`}`);
  }
  if (found !== undefined) return found;
  const names = [...service.sets.keys()].filter((n) => n !== undefined);
  throw bad("UNKNOWN_RULESET", `there is no rule set "${wanted}"; ${names.length === 0 ? "this service has none" : `this service has ${names.join(", ")}`}`);
}

// ---------------------------------------------------------------------------
// Input

const uriOf = (path: string) => new URL(path.split("/").map(encodeURIComponent).join("/"), ROOT).href;
const DEFINITION = /^\s*(?:extend\s+)?(?:type|schema|interface|enum|input|scalar|union|directive)\b[^:]*$/m;

function readFiles(files: unknown, field: string, shape: string): Record<string, string> {
  if (files === undefined || files === null) throw bad("MISSING_FIELD", `"files" is missing in "${field}"; ${shape}`);
  if (!isRecord(files) || Object.keys(files).length === 0) throw bad("INVALID_FIELD", shape);
  for (const [path, text] of Object.entries(files)) {
    if (typeof text !== "string") throw bad("INVALID_FIELD", `"${path}" in "${field}" must have the text of the file`);
    if (path === "" || /^[/\\]|^[a-z][a-z0-9+.-]*:|\\/i.test(path) || path.split("/").some((s) => s === ".." || s === "." || s === "")) throw bad("INVALID_FIELD", `"${path}" in "${field}" must be a relative path with "/", such as "specs/openapi.yaml"`);
  }
  return files as Record<string, string>;
}

export async function readSource(value: unknown, field: string): Promise<Source> {
  if (value === undefined || value === null) throw bad("MISSING_FIELD", `"${field}" is missing: the API description`);
  const shape = `"${field}" must be the text of the description, or { "files": { "openapi.yaml": "…" }, "entry": "openapi.yaml" }`;
  let files: Record<string, string>;
  let entry: string | undefined;
  if (typeof value === "string") {
    const name = /^\s*\{/.test(value) ? "openapi.json" : packFor("openapi.yaml", value) === undefined && DEFINITION.test(value) ? "schema.graphql" : "openapi.yaml";
    files = { [name]: value };
    entry = name;
  } else if (isRecord(value)) {
    if (value["openapi"] !== undefined || value["swagger"] !== undefined) throw bad("INVALID_FIELD", `${shape}. Send the description as text, not as JSON inside JSON, so that results have the right line numbers`);
    const extra = Object.keys(value).find((k) => k !== "files" && k !== "entry");
    if (extra !== undefined) throw bad("UNKNOWN_FIELD", `unknown field "${extra}" in "${field}"; ${shape}`);
    files = readFiles(value["files"], field, shape);
    if (value["entry"] !== undefined) {
      if (typeof value["entry"] !== "string" || !Object.hasOwn(files, value["entry"])) throw bad("INVALID_FIELD", `"entry" in "${field}" must be the name of one of its files`);
      entry = value["entry"];
    }
  } else throw bad("INVALID_FIELD", shape);

  const paths = new Set(Object.keys(files));
  const host = new MemoryHost(new Map(Object.entries(files).map(([p, t]) => [uriOf(p), t])));
  const unknown = (what: string) => new RequestProblem(422, "DESCRIPTION_UNREADABLE", `${what} in "${field}" is not an OpenAPI or Swagger description, or a GraphQL schema`);
  if (entry !== undefined) {
    const pack = packFor(entry, files[entry] as string);
    if (pack === undefined) throw unknown(typeof value === "string" ? "the text" : `"${entry}"`);
    if (pack.assembleFiles !== undefined) return { host, paths, pack, files: entryOnly(files, pack) };
    return { host, paths, pack, entry: uriOf(entry) };
  }

  // The descriptions that no other one refers to
  const found = Object.keys(files).sort().flatMap((path) => {
    const pack = packFor(path, files[path] as string);
    return pack === undefined ? [] : [{ path, uri: uriOf(path), pack }];
  });
  const whole = found.filter((f) => f.pack.assembleFiles === undefined);
  const first = found[0];
  if (first === undefined) throw unknown("none of the files");
  if (whole.length === 0) return { host, paths, pack: first.pack, files: found.map((f) => f.uri) };
  const used = new Set<string>();
  if (whole.length > 1) for (const f of whole) for (const uri of (await f.pack.assemble(f.uri, host)).documents.keys()) if (uri !== f.uri) used.add(uri);
  const roots = whole.filter((f) => !used.has(f.uri));
  const [root] = roots;
  if (root === undefined || roots.length > 1 || whole.length < found.length) throw bad("AMBIGUOUS_ENTRY", `"${field}" has several API descriptions (${(roots.length > 1 ? roots : found).map((f) => f.path).join(", ")}); name the one to use in "entry"`);
  return { host, paths, pack: root.pack, entry: root.uri };
}

/** The description with the decK files that were sent as `kong`. */
async function withPlugins(source: Source, value: unknown, rules: Rules, api: string | undefined): Promise<Source> {
  // The service has the names of an API's plugin files, and not what is in them
  const own = rules.run.apis.find((a) => a.id === api);
  const isRead = ((value !== undefined && value !== null) || own?.companions !== undefined) && (await readsCompanions(specOf(source, api, rules), optionsOf(source, rules, rules.run.rules), VERSIONS));
  const configured = isRead ? (own?.companions ?? []).map((uri) => pathOf(uri, rules.config?.root)) : [];
  if (value === undefined || value === null) return { ...source, missing: configured };
  const shape = '"kong" must be the text of a decK file, or { "files": { "plugins.yaml": "…" } }';
  if (source.entry === undefined) throw new RequestProblem(422, "DESCRIPTION_NOT_SUPPORTED", '"kong" is only for OpenAPI and Swagger descriptions');
  // Ignoring it would pass what nobody looked at
  if (!isRead) throw bad("RULESET_NOT_ALLOWED", `"kong" needs rules with apiward:kong or apiward:secrets in extends, or a rule with "secret", that run for this description${rules.ruleset === undefined ? '; name a rule set that has one in "ruleset"' : `, and the rule set "${rules.ruleset}" has none`}`);
  if (value === "" || (typeof value !== "string" && !isRecord(value))) throw bad("INVALID_FIELD", shape);
  const extra = typeof value === "string" ? undefined : Object.keys(value).find((k) => k !== "files");
  if (extra !== undefined) throw bad("UNKNOWN_FIELD", `unknown field "${extra}" in "kong"; ${shape}`);
  const files = readFiles(typeof value === "string" ? { [nameFor(value, configured, source)]: value } : value["files"], "kong", shape);
  const sent = Object.keys(files);
  const missing = configured.length === 1 && sent.length === 1 ? [] : configured.filter((path) => !sent.includes(path));
  const plugins = new Map(Object.entries(files).map(([path, text]) => [uriOf(path), text]));
  for (const path of Object.keys(files)) if (source.paths.has(path)) throw bad("INVALID_FIELD", `"${path}" is in "spec" and in "kong"; give one of them another name`);
  const sentHost = new MemoryHost(plugins);
  return { ...source, missing, companions: [...plugins.keys()], host: { readText: (uri) => (plugins.has(uri) ? sentHost : source.host).readText(uri) } };
}

/** A text is the API's only plugin file, so that waivers for that file count. */
function nameFor(text: string, configured: readonly string[], source: Source): string {
  const isJson = /^\s*\{/.test(text);
  const [only] = configured;
  if (configured.length === 1 && only !== undefined && !/^[a-z]+:/i.test(only) && !source.paths.has(only) && /\.json$/i.test(only) === isJson) return only;
  return isJson ? "kong.json" : "kong.yaml";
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
function pathOf(uri: string, root = ROOT): string {
  const path = uri.startsWith(root) ? uri.slice(root.length) : uri;
  try {
    return decodeURIComponent(path);
  } catch {
    return path; // a name with a % of its own
  }
}

async function checkSource(source: Source, name: string | undefined, rules: Rules): Promise<CheckResult> {
  return withProjectRules(rules.run, (all) => checkWith(source, name, rules, all), { timeoutMs: rules.ruleTimeoutMs });
}

/** `all`: the rules of the project, with the ones in TypeScript started. */
export async function checkWith(source: Source, name: string | undefined, rules: Rules, all: readonly Rule[]): Promise<CheckResult> {
  return check([specOf(source, name, rules)], optionsOf(source, rules, all));
}

function specOf(source: Source, name: string | undefined, rules: Rules): ApiSpec {
  const { companions: _sentWithTheRequest, ...own } = rules.run.apis.find((a) => a.id === name) ?? { id: "" };
  return { ...own, id: name ?? "api", format: source.pack.id, ...(source.files !== undefined ? { files: source.files } : { entry: source.entry as string }), ...(source.companions !== undefined ? { companions: source.companions } : {}) };
}

const optionsOf = (source: Source, { run, context }: Rules, rules: readonly Rule[]): CheckOptions =>
  ({ host: source.host, packs, context, root: ROOT, rules, overrides: run.overrides, waivers: run.waivers, today: today(), recommended: run.recommended, optional: run.optional });

export function checkReport(result: CheckResult, config: ProjectConfig | undefined) {
  const [api] = result.apis;
  const open = result.issues.filter((i) => i.suppressed === undefined);
  const count = (...severities: string[]) => open.filter((i) => severities.includes(i.severity)).length;
  return {
    pass: gatedExitCode(result, config) === 0,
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

/** At most this many places of each rule: a pipeline's log isn't the place for thousands. */
const PLACES = 10;

/** What a person needs to see in the log of a pipeline. Everything else is in the JSON. */
function printable(
  name: string | undefined,
  pass: boolean,
  found: { readonly ruleset: string | undefined; readonly uncompared: boolean; readonly skippedNotes: readonly string[]; readonly blocking: ReturnType<typeof checkReport>["issues"]; readonly checked: ReturnType<typeof checkReport>; readonly compared: ReturnType<typeof diffReport> | undefined; readonly advice: readonly string[]; readonly problems: readonly string[] },
): string {
  const { ruleset, uncompared, skippedNotes, blocking, checked, compared, advice, problems } = found;
  const at = (p: { file: string; line: number; column: number } | undefined) => (p === undefined ? "" : `${p.file}:${p.line}:${p.column}  `);
  const places = (list: readonly string[]) => [...list.slice(0, PLACES).map((l) => `  ${l}`), ...(list.length > PLACES ? [`  … and ${list.length - PLACES} more`] : [])];
  const rules = new Map<string, typeof checked.issues>();
  for (const i of blocking) rules.set(i.rule, [...(rules.get(i.rule) ?? []), i]);
  const changes = (compared?.changes ?? []).filter((c) => c.fails);
  const { errors, warnings, infos } = checked.summary;
  const open = blocking.filter((i) => i.accepted === undefined);
  const rest = [
    [errors - open.filter((i) => i.severity === "error").length, "error"],
    [warnings - open.filter((i) => i.severity === "warn").length, "warning"],
    [infos - open.filter((i) => i.severity === "info" || i.severity === "hint").length, "info"],
  ] as const;
  const others = rest.filter(([n]) => n > 0).map(([n, what]) => `${n} ${what}${n === 1 || what === "info" ? "" : "s"}`);
  const blocksOfText = [
    `${pass ? "✔" : "✖"} ${name ?? "The API"} ${pass ? "passed" : "did not pass"}${ruleset !== undefined ? ` (rule set ${ruleset})` : ""}`,
    ...(problems.length > 0 ? [problems.join("\n")] : []),
    ...[...rules].map(([rule, issues]) => [rule, ...places(issues.map((i) => `${at(i)}${i.message}`)), ...(issues[0]?.howToFix !== undefined ? [`  How to fix: ${issues[0].howToFix}`] : [])].join("\n")),
    ...(changes.length > 0 ? [["Breaking changes", ...places(changes.map((c) => `${c.after === undefined && c.before !== undefined ? "base " : ""}${at(c.after ?? c.before)}${c.message}`)), ...advice.map((a) => `  ${a}`)].join("\n")] : []),
    ...(uncompared ? [["Breaking changes were not checked: there was no previous version in \"base\"", ...advice.map((a) => `  ${a}`)].join("\n")] : []),
    ...skippedNotes,
    ...(others.length > 0 ? [`Also found, but not a reason to stop: ${others.join(", ")}`] : []),
  ];
  return `${blocksOfText.join("\n\n")}\n`;
}

async function diffSources(base: Source, spec: Source, name: string | undefined, rules: Rules): Promise<DiffResult> {
  const before = await loadGraph(base.pack, base.host, base.entry, base.files);
  const after = await loadGraph(spec.pack, spec.host, spec.entry, spec.files);
  const acknowledgements = rules.run.acceptedChanges.filter((w) => w.api === undefined || w.api === name);
  return diffApis(before, after, spec.pack, { today: today(), root: ROOT, acknowledgements, descriptions: rules.run.optional.includes("agents") });
}

type Place = NonNullable<DiffResult["changes"][number]["after"]>;

/** `found` is the result before the request accepted anything. */
function diffReport(result: DiffResult, found: DiffResult = result) {
  const at = (l: Place) => ({ file: pathOf(l.uri), line: l.start.line, column: l.start.column, pointer: l.pointer });
  const { breaking, risky, safe, acknowledged, failing } = result.summary;
  return {
    pass: diffExitCode(result) === 0,
    from: result.beforeVersion ?? null,
    to: result.afterVersion ?? null,
    summary: { breaking, risky, safe, accepted: acknowledged, failing },
    problems: result.toolErrors.map(clean),
    changes: result.changes.map((c, i) => ({
      kind: c.kind,
      class: c.class,
      message: clean(c.message),
      why: c.why,
      ...(c.instead !== undefined ? { instead: c.instead } : {}),
      subject: c.subject,
      fails: c.fails,
      ...(c.before !== undefined ? { before: at(c.before) } : {}),
      ...(c.after !== undefined ? { after: at(c.after) } : {}),
      ...(c.text !== undefined ? { text: c.text } : {}),
      ...(c.details !== undefined ? { details: c.details } : {}),
      ...(c.acknowledged !== undefined ? { accepted: { by: found.changes[i]?.acknowledged === undefined ? "request" : "waiver", reason: c.acknowledged.reason } } : {}),
    })),
  };
}

async function compare(backend: Source, gateway: Source, gatewayPrefix: string | undefined, backendPrefix: string | undefined) {
  if (backend.entry === undefined || gateway.entry === undefined) throw new RequestProblem(422, "DESCRIPTION_NOT_SUPPORTED", "only OpenAPI and Swagger descriptions can be compared with a gateway");
  const r = compareWithGateway(await loadGraph(backend.pack, backend.host, backend.entry, undefined), await loadGraph(gateway.pack, gateway.host, gateway.entry, undefined), {
    ...(gatewayPrefix !== undefined ? { gatewayPrefix } : {}),
    ...(backendPrefix !== undefined ? { backendPrefix } : {}),
    root: ROOT,
  });
  const at = (l: Place) => ({ file: pathOf(l.uri), line: l.start.line, column: l.start.column, pointer: l.pointer });
  const difference = (c: DiffResult["changes"][number]) => ({
    kind: c.kind,
    class: c.class,
    message: clean(c.message),
    subject: c.subject,
    ...(c.before !== undefined ? { gateway: at(c.before) } : {}),
    ...(c.after !== undefined ? { backend: at(c.after) } : {}),
  });
  const operations = (list: typeof r.withoutBackend) => list.map((o) => ({ operation: o.operation, ...at(o.place) }));
  const breaking = r.differences.filter((c) => c.class === "breaking").length;
  const pass = r.problems.length === 0 && r.shared > 0 && r.withoutBackend.length === 0 && breaking === 0;
  return {
    pass,
    body: {
      version: 1,
      pass,
      gatewayPrefix: r.gatewayPrefix,
      backendPrefix: r.backendPrefix,
      summary: { shared: r.shared, withoutBackend: r.withoutBackend.length, notPublished: r.notPublished.length, breaking, outsidePrefix: r.outside.length },
      problems: [...r.problems.map(clean), ...(r.problems.length === 0 && r.shared === 0 ? ['the two have no operation in common; if the gateway publishes them below another path, name it in "gatewayPrefix" or "backendPrefix"'] : [])],
      withoutBackend: operations(r.withoutBackend),
      notPublished: operations(r.notPublished),
      differences: r.differences.map(difference),
      security: r.security.map(difference),
      outsidePrefix: r.outside,
    },
  };
}

const NO_UPGRADE = { unreadable: "DESCRIPTION_UNREADABLE", unsupported: "DESCRIPTION_NOT_SUPPORTED", impossible: "UPGRADE_NOT_POSSIBLE" } as const;

async function upgrade(source: Source, to: string | undefined) {
  if (to !== undefined && !["3.0", "3.1", "3.2"].includes(to)) throw bad("INVALID_FIELD", `"to" must be 3.0, 3.1 or 3.2`);
  if (source.entry === undefined) throw new RequestProblem(422, "DESCRIPTION_NOT_SUPPORTED", "a GraphQL schema has no version to upgrade to");
  const plan = await planUpgrade(source.entry, source.host, to);
  if ("reason" in plan) throw new RequestProblem(422, NO_UPGRADE[plan.kind], `the description ${clean(plan.reason).replace(" (apiward check shows where)", "")}`);
  const changes = [...new Set(plan.diff.changes.filter((c) => c.class !== "safe").map((c) => clean(c.message)))];
  return {
    version: 1,
    from: plan.from,
    to: plan.to,
    files: Object.fromEntries(plan.upgrade.files.map((f) => [pathOf(f.uri), f.after])),
    remarks: [
      ...plan.upgrade.remarks.map((r) => ({ message: clean(r.text), places: r.places.map((p) => ({ file: pathOf(p.uri), line: p.line })) })),
      ...plan.upgrade.files.filter((f) => !f.kept).map((f) => ({ message: "The comments could not be kept", places: [{ file: pathOf(f.uri), line: 1 }] })),
      // No changes for clients doesn't mean that there are none then
      ...plan.diff.toolErrors.map((e) => ({ message: `The new version could not be compared with the old one: ${clean(e)}`, places: [] })),
    ],
    newErrors: plan.newErrors.map((i) => ({ rule: i.ruleId, message: clean(i.message), file: pathOf(i.location.uri), line: i.location.range.start.line })),
    changesForClients: changes,
  };
}
