/**
 * `POST /v1/rules/test`: what changed rules would mean for the teams, before they are in use. The
 * rules come with the request, are used for it, and are forgotten. They are read from memory only,
 * and TypeScript rules run only if the service has the same ones: a request can't bring code.
 */
import { readFileSync } from "node:fs";
import { matchesGlob, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CONFIG_FILES, loadConfig, MemoryHost, type ConfigError, type ProjectConfig } from "@apiward/engine";
import { failedRules, gateFor } from "../gate.ts";
import type { PackFiles } from "../packs.ts";
import { ConfigProblem, prepareProject } from "../project.ts";
import { packs, resolveViews, verifyEngine, withProjectRules } from "../runner.ts";
import { bad, checkReport, checkWith, isRecord, readSource, ruleReasons, rulesFor, type Source } from "./operations.ts";
import { RequestProblem } from "./problem.ts";
import { serviceOf, type RuleInfo, type Rules, type Service, type View } from "./rules.ts";
import type { Snapshot } from "./snapshot.ts";

/** Where the files seem to be. Nothing is read from there. */
const FOLDER = resolve("/apiward-rules-in-request");
/** New issues of each API in the result. */
const ISSUES = 100;
/** Lines of each part of the report. */
const LINES = 10;

interface Wanted {
  readonly api?: string;
  readonly ruleset?: string;
  readonly source: Source;
}

interface Verdict {
  readonly pass: boolean;
  readonly reasons: readonly string[];
}

interface Checked extends Verdict {
  readonly issues: ReturnType<typeof checkReport>["issues"];
}

export async function testRules(request: unknown, service: Service, snapshot: Snapshot): Promise<{ readonly body: unknown; readonly pass: boolean }> {
  if (!isRecord(request)) throw bad("INVALID_REQUEST", 'send a JSON object with "rules" and "specs"');
  for (const key of Object.keys(request)) if (key !== "rules" && key !== "specs") throw bad("UNKNOWN_FIELD", `unknown field "${key}"; rules/test takes rules, specs`);
  const files = readRules(request["rules"]);
  const specs = await readSpecs(request["specs"]);
  const { service: changed, notes } = await load(files, snapshot);

  const before = await verdicts(service, specs, () => undefined);
  const after = await verdicts(changed, specs, (reason) => ({ pass: false, reasons: [reason], issues: [] }));
  const apis = specs.map((s, i) => {
    const [was, is] = [before[i] as Checked | undefined, after[i] as Checked];
    const known = new Set(was?.issues.map(keyOf));
    const fresh = is.issues.filter((x) => x.accepted === undefined && !known.has(keyOf(x)));
    const result = was === undefined ? (is.pass ? "passes" : "fails") : is.pass ? (was.pass ? "still-passes" : "newly-passes") : was.pass ? "newly-fails" : "still-fails";
    return {
      api: s.api ?? `specs[${i}]`,
      ruleset: s.ruleset ?? null,
      result,
      before: was === undefined ? null : { pass: was.pass, reasons: was.reasons },
      after: { pass: is.pass, reasons: is.reasons },
      newIssueCount: fresh.length,
      newIssues: fresh.slice(0, ISSUES),
    };
  });
  const count = (...results: string[]) => apis.filter((a) => results.includes(a.result)).length;
  const pass = count("newly-fails", "fails") === 0;
  const rules = changes(service, changed);
  const body = {
    version: 1,
    pass,
    report: report(pass, apis, rules, notes),
    summary: { apis: apis.length, newlyFailing: count("newly-fails"), newlyPassing: count("newly-passes"), failing: apis.filter((a) => !a.after.pass).length },
    revision: snapshot.revision,
    rules,
    notes,
    apis,
  };
  return { body, pass };
}

const keyOf = (i: Checked["issues"][number]) => `${i.rule}\0${i.file}\0${i.pointer}`;

// ---------------------------------------------------------------------------
// Input

function readRules(value: unknown): ReadonlyMap<string, string> {
  if (value === undefined || value === null) throw bad("MISSING_FIELD", '"rules" is missing: the text of the changed .apiward.yaml, or { "files": { ".apiward.yaml": "…" } } if it uses other files');
  const shape = '"rules" must be the text of .apiward.yaml, or { "files": { ".apiward.yaml": "…" } }';
  const extra = isRecord(value) ? Object.keys(value).find((k) => k !== "files") : undefined;
  if (extra !== undefined) throw bad("UNKNOWN_FIELD", `unknown field "${extra}" in "rules"; ${shape}`);
  if (isRecord(value) && (value["files"] === undefined || value["files"] === null)) throw bad("MISSING_FIELD", `"files" is missing in "rules"; ${shape}`);
  const files = typeof value === "string" ? { ".apiward.yaml": value } : isRecord(value) ? value["files"] : undefined;
  if (!isRecord(files)) throw bad("INVALID_FIELD", shape);
  const out = new Map<string, string>();
  for (const [path, text] of Object.entries(files)) {
    if (typeof text !== "string") throw bad("INVALID_FIELD", `"${path}" in "rules" must have the text of the file`);
    if (/^[/\\]|^[a-z][a-z0-9+.-]*:|[\\\0]/i.test(path) || path.split("/").some((s) => s === ".." || s === "." || s === "")) throw bad("INVALID_FIELD", `"${path}" in "rules" must be a path relative to the folder of the rules, with "/"`);
    out.set(resolve(FOLDER, path), text);
  }
  return out;
}

async function readSpecs(value: unknown): Promise<Wanted[]> {
  const shape = '"specs" must be a list of the descriptions to try the rules on: [{ "api": "orders", "spec": "…" }]';
  if (value === undefined || value === null) throw bad("MISSING_FIELD", `"specs" is missing: ${shape}`);
  if (!Array.isArray(value) || value.length === 0) throw bad("INVALID_FIELD", shape);
  return Promise.all(
    value.map(async (item: unknown, i): Promise<Wanted> => {
      if (!isRecord(item)) throw bad("INVALID_FIELD", shape);
      for (const key of Object.keys(item)) if (!["api", "ruleset", "spec"].includes(key)) throw bad("UNKNOWN_FIELD", `unknown field "${key}" in "specs[${i}]"; it takes api, ruleset, spec`);
      const text = (key: string) => {
        const v = item[key];
        if (v === undefined || v === null) return undefined;
        if (typeof v !== "string" || v === "") throw bad("INVALID_FIELD", `"${key}" in "specs[${i}]" must be a text`);
        return v;
      };
      const [api, ruleset] = [text("api"), text("ruleset")];
      return { ...(api !== undefined ? { api } : {}), ...(ruleset !== undefined ? { ruleset } : {}), source: await readSource(item["spec"], `specs[${i}].spec`) };
    }),
  );
}

async function load(files: ReadonlyMap<string, string>, snapshot: Snapshot): Promise<{ service: Service; notes: readonly string[] }> {
  const name = CONFIG_FILES.find((n) => files.has(resolve(FOLDER, n)));
  if (name === undefined) throw bad("MISSING_FIELD", '"rules" has no .apiward.yaml');
  const path = resolve(FOLDER, name);
  try {
    const { config: read, errors } = loadConfig(files.get(path) as string, pathToFileURL(path).href, { settingsOnly: true });
    if (read === undefined) throw new ConfigProblem(errors);
    verifyEngine(read);
    const config: ProjectConfig = { ...read, apis: read.apis.map(({ entry: _entry, files: _files, ...api }) => api) };
    const memory: PackFiles = {
      read: (p) => files.get(p),
      glob: async (patterns, dir) => [...files.keys()].map((p) => relative(dir, p).split(sep).join("/")).filter((p) => !p.startsWith("../") && patterns.some((g) => matchesGlob(p, g.replace(/^\.\//, "")))),
    };
    // Waivers and baselines grow in the service's folder, so the ones there count unless others are sent
    const texts = new Map([...files].map(([p, text]) => [pathToFileURL(p).href, text]));
    const root = snapshot.config?.root;
    for (const [uri, text] of snapshot.files) {
      if (root === undefined || !uri.startsWith(root)) continue;
      const here = new URL(uri.slice(root.length), config.root).href;
      if (!texts.has(here)) texts.set(here, text);
    }
    const host = new MemoryHost(texts);
    const views: View[] = [];
    for (const { config: view, packSet } of await resolveViews(config, memory)) {
      const run = await prepareProject(view, host, [], packs.map((p) => p.id), packSet);
      views.push({ config: view, run: { ...run, modules: run.modules.map((m) => ({ ...m, module: sameModule(m.module, files, config, snapshot) })) } });
    }
    const service = await serviceOf(views, config, { // --context of the service wins over both configs
      context: snapshot.context !== (snapshot.config?.context ?? "dev") ? snapshot.context : config.context,
      revision: "", timeoutMs: snapshot.timeoutMs });
    return { service, notes: [...new Set(views.flatMap((v) => v.run.notes))] };
  } catch (err) {
    if (!(err instanceof ConfigProblem)) throw err;
    throw new RequestProblem(422, "RULES_INVALID", `the rules have a mistake: ${err.errors.map(shown).join("; ")}`);
  }
}

const nameOf = (uri: string) => relative(FOLDER, fileURLToPath(uri)).split(sep).join("/");
const shown = (e: ConfigError) => `${e.uri.startsWith("file:") ? `${nameOf(e.uri)}${e.start !== undefined ? `:${e.start.line}:${e.start.column}` : ""}: ` : ""}${e.message}`;

/** The service's own copy of a rule in TypeScript or JavaScript, if it is the same. */
function sameModule(uri: string, files: ReadonlyMap<string, string>, config: ProjectConfig, snapshot: Snapshot): string {
  const fail = (message: string) => new ConfigProblem([{ uri, pointer: "", message }]);
  const sent = files.get(fileURLToPath(uri));
  if (sent === undefined) throw fail('this file is needed too; add it to "files"');
  const copy = snapshot.config === undefined || !uri.startsWith(config.root) ? undefined : snapshot.modules.get(new URL(uri.slice(config.root.length), snapshot.config.root).href);
  if (copy === undefined || readFileSync(new URL(copy), "utf8") !== sent) throw fail("new or changed rules in TypeScript or JavaScript can't be tried here, because a request can't bring code; start a second service with the new rules for that");
  return copy;
}

// ---------------------------------------------------------------------------
// Comparing

/** The result of each description. `without` is for one whose rule set isn't there. */
async function verdicts(service: Service, specs: readonly Wanted[], without: (reason: string) => Checked | undefined): Promise<(Checked | undefined)[]> {
  const out: (Checked | undefined)[] = specs.map(() => undefined);
  const groups = new Map<Rules, number[]>();
  specs.forEach((s, i) => {
    try {
      const rules = rulesFor(service, s.api, s.ruleset);
      groups.set(rules, [...(groups.get(rules) ?? []), i]);
    } catch (err) {
      if (!(err instanceof RequestProblem)) throw err;
      out[i] = without(err.message);
    }
  });
  for (const [rules, members] of groups) {
    await withProjectRules(
      rules.run,
      async (all) => {
        for (const i of members) {
          const { api, source } = specs[i] as Wanted;
          const result = await checkWith(source, api, rules, all);
          const checked = checkReport(result, rules.config);
          const gate = gateFor(rules.config, api);
          out[i] = { pass: checked.pass, reasons: [...ruleReasons(checked, gate === undefined ? undefined : failedRules(result.issues, gate)), ...checked.problems], issues: checked.issues };
        }
      },
      { timeoutMs: rules.ruleTimeoutMs },
    );
  }
  return out;
}

interface RuleChanges {
  readonly ruleset: string | null;
  readonly added: readonly string[];
  readonly removed: readonly string[];
  /** Entries of the gate. */
  readonly mandatory: { readonly added: readonly string[]; readonly removed: readonly string[] };
  readonly severity: readonly { readonly rule: string; readonly from: RuleInfo["severity"]; readonly to: RuleInfo["severity"] }[];
}

function changes(before: Service, after: Service): RuleChanges[] {
  return [...new Set([...Object.keys(before.infos), ...Object.keys(after.infos)])].flatMap((name): RuleChanges[] => {
    const active = (list: readonly RuleInfo[] | undefined) => new Map((list ?? []).filter((r) => r.severity !== "off").map((r) => [r.id, r.severity]));
    const [was, is] = [active(before.infos[name]), active(after.infos[name])];
    const added = [...is.keys()].filter((id) => !was.has(id));
    const removed = [...was.keys()].filter((id) => !is.has(id));
    const severity = [...is].flatMap(([rule, to]) => {
      const from = was.get(rule);
      return from !== undefined && JSON.stringify(from) !== JSON.stringify(to) ? [{ rule, from, to }] : [];
    });
    const gate = (service: Service) => service.sets.get(name === "" ? undefined : name)?.config?.gate?.mandatory ?? [];
    const mandatory = { added: gate(after).filter((m) => !gate(before).includes(m)), removed: gate(before).filter((m) => !gate(after).includes(m)) };
    return added.length + removed.length + severity.length + mandatory.added.length + mandatory.removed.length === 0 ? [] : [{ ruleset: name === "" ? null : name, added, removed, mandatory, severity }];
  });
}

function report(pass: boolean, apis: readonly { api: string; ruleset: string | null; result: string; after: Verdict; newIssues: Checked["issues"] }[], rules: readonly RuleChanges[], notes: readonly string[]): string {
  const some = (lines: readonly string[]) => [...lines.slice(0, LINES).map((l) => `  ${l}`), ...(lines.length > LINES ? [`  … and ${lines.length - LINES} more`] : [])];
  const of = (...results: string[]) => apis.filter((a) => results.includes(a.result));
  const title = (a: { api: string; ruleset: string | null }) => `${a.api}${a.ruleset === null ? "" : ` (${a.ruleset})`}`;
  const failing = of("newly-fails", "fails");
  const severity = (s: RuleInfo["severity"]) => (typeof s === "string" ? s : JSON.stringify(s));
  const parts = [
    pass ? `✔ None of the ${apis.length} API${apis.length === 1 ? "" : "s"} would start to fail` : `✖ ${failing.length} of ${apis.length} API${apis.length === 1 ? "" : "s"} would start to fail`,
    ...failing.slice(0, LINES).map((a) => [title(a), ...some(a.after.reasons)].join("\n")),
    ...(failing.length > LINES ? [`… and ${failing.length - LINES} more APIs`] : []),
    ...(of("newly-passes").length > 0 ? [["Would pass from now on", ...some(of("newly-passes").map(title))].join("\n")] : []),
    ...(of("still-fails").length > 0 ? [["Fail already, with the rules in use", ...some(of("still-fails").map(title))].join("\n")] : []),
    ...rules.map((r) => [`Rules${r.ruleset === null ? "" : ` of ${r.ruleset}`}`, ...some([...r.added.map((id) => `+ ${id}`), ...r.removed.map((id) => `- ${id}`), ...r.severity.map((s) => `  ${s.rule}: ${severity(s.from)} → ${severity(s.to)}`), ...r.mandatory.added.map((m) => `  mandatory: ${m}`), ...r.mandatory.removed.map((m) => `  no longer mandatory: ${m}`)])].join("\n")),
    ...(notes.length > 0 ? [["Notes", ...some(notes)].join("\n")] : []),
  ];
  return `${parts.join("\n\n")}\n`;
}
