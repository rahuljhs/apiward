/** Running a project's rules, shared by the commands and the language server. */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { builtInIds, check, mergeResults, misplacedEndpoint, NEEDS_LIMIT, planApi, satisfies, severityOverrides, TOOLS_LIMIT, TRAFFIC_RULES, tier3Rules, tier3Warnings, unusedCompanions, unusedRules, unusedSets, viewsOf, type ApiPlan, type BuiltInIds, type CheckOptions, type CheckResult, type FormatPack, type Host, type ProjectConfig, type Rule, type RuleMeta, type Tier3Module } from "@apiward/engine";
import { GRAPHQL_EDITION, graphqlPack } from "@apiward/format-graphql";
import { openapiPack } from "@apiward/format-openapi";
import { NodeHost } from "./node-host.ts";
import { checkLock, LOCK_FILE, OPTIONAL_PACKS, resolvePacks, type PackFiles, type PackSet, type ResolvedPack } from "./packs.ts";
import { ConfigProblem, prepareProject, readOptional, type ProjectRun } from "./project.ts";
import { createSandbox, sandboxUnsupported } from "./sandbox/index.ts";

export const packs: readonly FormatPack[] = [openapiPack, graphqlPack];

export const VERSION = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;

export const host = new NodeHost();

/** Today as YYYY-MM-DD in UTC (waiver expiry); APIWARD_TODAY pins it for tests. */
export function today(): string {
  return process.env["APIWARD_TODAY"] ?? new Date().toISOString().slice(0, 10);
}

/** The format that an API has, by what is set or by its file. */
export function packOf(entry: string, content: string, format?: string): FormatPack | undefined {
  if (format !== undefined) return packs.find((p) => p.id === format);
  return packs.map((p) => ({ p, score: p.detect(entry, content) })).filter((x) => x.score > 0.5).sort((a, b) => b.score - a.score)[0]?.p;
}

/** An `endpoint` for an API whose file turns out not to be GraphQL. */
async function checkEndpoints(config: ProjectConfig, ids: ReadonlySet<string>): Promise<void> {
  const errors = [];
  for (const { id, entry, format, endpoint } of config.apis) {
    if (endpoint === undefined || entry === undefined || format !== undefined || !ids.has(id)) continue;
    // One that can't be read is reported where it is needed
    const { text } = await readOptional(host, entry, config.root);
    if (text !== undefined && packOf(entry, text)?.id === "openapi") errors.push(misplacedEndpoint(config.doc, id));
  }
  if (errors.length > 0) throw new ConfigProblem(errors);
}

/** The project's own rules, or those of one rule set, with the APIs that use them. */
export interface View {
  readonly config: ProjectConfig;
  readonly run: ProjectRun;
  readonly packs: readonly ResolvedPack[];
  /** Spectral rulesets that are used as they are. */
  readonly rulesets: readonly string[];
}

/** Packs (extends), the lock file, the engine pin, then rules, baselines and waivers. `readOnly` never writes a lock file, `recommended` is for `--recommended`, and `context` for `--context`. `all` is the whole config, if this is a part of it. */
export async function prepare(config: ProjectConfig, only: readonly string[], options: { readonly readOnly?: boolean; readonly recommended?: boolean; readonly context?: string | undefined; readonly all?: ProjectConfig } = {}): Promise<View[]> {
  const unknown = only.filter((id) => !config.apis.some((a) => a.id === id));
  if (unknown.length > 0) throw new ConfigProblem(unknown.map((id) => ({ uri: config.uri, pointer: "/apis", message: `no API named "${id}" in ${config.uri}` })));
  const views: View[] = [];
  for (const { config: view, packSet } of await loadPacks(config, options)) {
    const mine = only.filter((id) => view.apis.some((a) => a.id === id));
    if (only.length > 0 && mine.length === 0) continue;
    const run = await prepareProject(view, host, mine, packs.map((p) => p.id), packSet);
    await checkEndpoints(view, new Set(run.apis.map((a) => a.id)));
    const apis = (options.all ?? config).apis.filter((a) => a.ruleset === view.ruleset);
    const unused = (loaded: readonly string[]) => unusedIn(view, apis, run, packSet, options.recommended === true, loaded);
    // Rules in TypeScript that packs have get their IDs when they are loaded
    const later = run.modules.some((m) => m.id === undefined);
    if (!later) run.notes.push(...unused([]));
    const prepared: View = { config: view, run: later ? { ...run, unused } : run, packs: packSet.packs, rulesets: rulesetsIn(packSet) };
    await noteCompanions(prepared, host, options.context ?? config.context);
    views.push(prepared);
  }
  return views;
}

/** Notes about decK files that no rule looks at. */
export async function noteCompanions(view: Pick<View, "config" | "run">, host: Host, context: string): Promise<void> {
  view.run.notes.push(...(await unusedCompanions(view.config, view.run.apis, optionsOf(view, view.run.rules, { host, context }), VERSIONS)));
}

/** What isn't in a folder with a manifest is a ruleset. */
function rulesetsIn(packSet: PackSet): string[] {
  const inPacks = new Set(packSet.packs.flatMap((p) => p.hashed.map((path) => pathToFileURL(path).href)));
  return packSet.layers.map((l) => l.uri).filter((uri) => !inPacks.has(uri));
}

export const VERSIONS = ["2.0", "3.0.0", "3.1.0", "3.2.0", GRAPHQL_EDITION];
let ids: BuiltInIds | undefined;

/** Why a built-in rule doesn't run for an API, and what it would need. */
export interface Missing {
  readonly why: "format" | "version" | "pack" | "limit" | "verify";
  readonly needs: readonly string[];
}

const known = new Map<string, BuiltInIds>();
function idsFor(pack: FormatPack, version: string): BuiltInIds {
  const key = `${pack.id} ${version}`;
  const found = known.get(key) ?? builtInIds([pack], [version]);
  known.set(key, found);
  return found;
}

/** For a rule that isn't among those of the API; undefined if it isn't a built-in one. */
export function whyMissing(id: string, format: string, version: string): Missing | undefined {
  // Neither is in a pack's list of rules. Not every format has them
  const special = id === TOOLS_LIMIT.id ? { part: "tools", missing: { why: "limit", needs: [NEEDS_LIMIT] } } as const : Object.values(TRAFFIC_RULES).some((r) => r.id === id) ? { part: "traffic", missing: { why: "verify", needs: ["apiward verify"] } } as const : undefined;
  if (special !== undefined) {
    const able = packs.filter((p) => p[special.part] !== undefined).map((p) => p.id);
    return able.includes(format) ? special.missing : { why: "format", needs: able };
  }
  const having = packs.flatMap((p) => {
    const versions = VERSIONS.filter((v) => p.supports(v) && idsFor(p, v).has(id));
    return versions.length === 0 ? [] : [{ pack: p, versions }];
  });
  if (having.length === 0) return undefined;
  const mine = having.find((h) => h.pack.id === format);
  if (mine === undefined) return { why: "format", needs: having.map((h) => h.pack.id) };
  const here = idsFor(mine.pack, version);
  if (!here.has(id)) return { why: "version", needs: mine.versions.map((v) => v.split(".").slice(0, 2).join(".")) };
  return { why: "pack", needs: [here.get(id) ?? "apiward:recommended"] };
}

/** Severities that do nothing, in the config and in packs from a folder. Those from npm aren't the project's to change. */
function unusedIn(view: ProjectConfig, apis: ProjectConfig["apis"], run: ProjectRun, packSet: PackSet, recommended: boolean, loaded: readonly string[]): string[] {
  const builtIn = (ids ??= builtInIds(packs, VERSIONS));
  // Also those of APIs that aren't checked this time
  const defined = apis.flatMap((a) => { const set = severityOverrides(a.rules ?? {}); return Object.keys(a.rules ?? {}).filter((id) => !set.has(id)); });
  const own = new Set([...run.rules.map((r) => r.meta.id), ...run.modules.flatMap((m) => m.id ?? []), ...loaded, ...defined]);
  const extended = new Set([...(run.recommended || recommended ? ["apiward:recommended"] : []), ...run.optional.map((name) => `apiward:${name}`), ...(apis.some((a) => a.maxToolCharacters !== undefined) ? [NEEDS_LIMIT] : [])]);
  const inSet = view.ruleset === undefined ? "" : `rulesets.${view.ruleset}.`;
  const file = view.uri.replace(/^.*\//, "");
  const from = { builtIn, own, extended, extendIn: `${inSet}extends` };
  const local = new Map(packSet.packs.filter((p) => p.source === "local").flatMap((p) => p.hashed.map((path) => [pathToFileURL(path).href, p.manifest.name])));
  return [
    ...packSet.layers.flatMap((l) => {
      const pack = local.get(l.uri);
      // A pack can set rules for those who extend their pack too
      return pack === undefined ? [] : unusedRules(severityOverrides(l.defs), { builtIn, own, extended, where: `rules in ${l.uri.replace(/^.*\//, "")} of ${pack}` });
    }),
    ...unusedRules(severityOverrides(view.rules), { ...from, where: `${inSet}rules in ${file}` }),
    ...view.apis.flatMap((a) => unusedRules(severityOverrides(a.rules ?? {}), { ...from, where: `apis.${a.id}.rules in ${file}` })),
  ].map((u) => u.note).concat(unusedSets(packSet.own, apis, packs, VERSIONS));
}

/** Waivers in descriptions that can't be used. Those in the waivers file are in the notes. */
export const unusableWaivers = (result: CheckResult): string[] => result.apis.flatMap((a) => (a.waiverProblems ?? []).map((p) => `${a.api}: ignored waiver: ${p.message} (${p.source})`));

/** The notes of all views: what is about the project as a whole comes once. */
export const notesOf = (views: readonly View[]): string[] => [...new Set(views.flatMap((v) => v.run.notes))];

export interface ViewOptions {
  readonly host: Host;
  readonly context: string;
  readonly recommended?: boolean;
  readonly trace?: boolean;
}

/** What each API of a view is checked with. */
const optionsOf = ({ config, run }: Pick<View, "config" | "run">, rules: readonly Rule[], options: ViewOptions): CheckOptions => ({
  host: options.host,
  packs,
  context: options.context,
  root: config.root,
  rules,
  overrides: run.overrides,
  waivers: run.waivers,
  today: today(),
  recommended: run.recommended || options.recommended === true,
  optional: run.optional,
  ...(options.trace === true ? { trace: true } : {}),
});

/** Which rules `checkViews` runs for each API of a view, without running them. `before` can refuse the rules. */
export async function planView(view: View, options: ViewOptions, before: (view: View, rules: readonly Rule[]) => void = () => {}): Promise<ApiPlan[]> {
  return withProjectRules(view.run, async (rules) => {
    before(view, rules);
    const plans: ApiPlan[] = [];
    for (const api of view.run.apis) plans.push(await planApi(api, optionsOf(view, rules, options)));
    return plans;
  });
}

/** Check the APIs of each view with its rules. `before` can refuse the rules. */
export async function checkViews(
  views: readonly View[],
  options: ViewOptions & { readonly order: readonly string[] },
  before: (view: View, rules: readonly Rule[]) => void = () => {},
): Promise<CheckResult> {
  const results: CheckResult[] = [];
  for (const view of views) {
    results.push(
      await withProjectRules(view.run, (rules) => {
        before(view, rules);
        return check(view.run.apis, optionsOf(view, rules, options));
      }),
    );
  }
  return mergeResults(results, options.order);
}

/** The packs of each rule set, without a look at the lock file. */
export async function resolveViews(config: ProjectConfig, files?: PackFiles): Promise<{ config: ProjectConfig; packSet: PackSet }[]> {
  const views: { config: ProjectConfig; packSet: PackSet }[] = [];
  for (const view of viewsOf(config)) views.push({ config: view, packSet: await resolvePacks(view, VERSION, files) });
  return views;
}

/** Every pack once: rule sets can share them, and the lock file is for the whole project. */
export const packsOf = (views: readonly { readonly packSet: PackSet }[]) => ({ packs: [...new Map(views.flatMap((v) => v.packSet.packs).map((p) => [p.ref, p])).values()] });

export function verifyEngine(config: ProjectConfig): void {
  if (config.engine !== undefined && !satisfies(VERSION, config.engine)) {
    throw new ConfigProblem([{ uri: config.uri, pointer: "/apiward", message: `this project needs Apiward ${config.engine}; this is Apiward ${VERSION}` }]);
  }
}

let writesLock = true;
/** For the whole process. Only `mcp/read-only.ts` calls it. */
export function neverWriteLock(): void {
  writesLock = false;
}

export async function loadPacks(config: ProjectConfig, options: { readonly readOnly?: boolean } = {}): Promise<{ config: ProjectConfig; packSet: PackSet }[]> {
  verifyEngine(config);
  const views = await resolveViews(config);
  if (views.every((v) => v.packSet.errors.length === 0)) {
    const all = packsOf(views);
    const lock = await checkLock(config, all, false, options.readOnly ?? !writesLock);
    if (lock.errors.length > 0) throw new ConfigProblem(lock.errors);
    if (lock.wrote) process.stderr.write(`apiward: wrote ${LOCK_FILE} (pins ${all.packs.filter((p) => p.source === "npm").length} npm pack(s)); commit it\n`);
  }
  return views;
}

/**
 * Project rules plus Tier 3 modules, which run in a sandboxed child process
 * (no file, network or process access) for the duration of `fn`.
 */
export async function withProjectRules<T>(run: ProjectRun, fn: (rules: readonly Rule[]) => Promise<T>, options: { readonly timeoutMs?: number } = {}): Promise<T> {
  if (run.modules.length === 0) return fn(run.rules);
  const unsupported = sandboxUnsupported();
  if (unsupported !== undefined) {
    throw new ConfigProblem(
      run.modules.map((m) => ({
        uri: m.module,
        pointer: "",
        message: `TypeScript/JavaScript rules need a sandbox that blocks files, network and processes, and ${unsupported}. Upgrade Node or remove the rule.`,
      })),
    );
  }
  const sandbox = createSandbox({ ...options, modules: run.modules.map((m) => m.module) });
  try {
    const described = await sandbox.describe([]);
    const problems = described.errors.map((e) => ({ uri: e.module, pointer: "", message: e.message }));
    const byUri = new Map(described.modules.map((m) => [m.module, m]));
    const modules: Tier3Module[] = [];
    for (const m of run.modules) {
      const loaded = byUri.get(m.module);
      if (loaded === undefined) {
        // Never run without a rule silently: one that didn't load is an error, also if the sandbox didn't say why
        if (!described.errors.some((e) => e.module === m.module)) problems.push({ uri: m.module, pointer: "", message: "the rule sandbox didn't load this module" });
        continue;
      }
      if (m.id !== undefined && loaded.definition.id !== m.id) {
        problems.push({ uri: m.module, pointer: "", message: `the module defines rule "${loaded.definition.id}", but the config names it "${m.id}"` });
        continue;
      }
      for (const w of tier3Warnings(loaded.definition)) if (!run.notes.includes(w)) run.notes.push(w);
      modules.push({ ...loaded, ...(m.options ? { options: m.options } : {}) });
    }
    if (problems.length > 0) throw new ConfigProblem(problems);
    for (const note of run.unused?.(modules.map((m) => m.definition.id)) ?? []) if (!run.notes.includes(note)) run.notes.push(note);
    return await fn([...run.rules, ...tier3Rules(modules, sandbox).rules]);
  } finally {
    await sandbox.close();
  }
}

/** For a view that isn't checked: whether its config has severities for rules that aren't there, also when only its rules in TypeScript can tell. */
export async function findUnused(run: ProjectRun): Promise<void> {
  if (run.unused === undefined || run.unused([]).length === 0 || sandboxUnsupported() !== undefined) return;
  try {
    await withProjectRules(run, async () => undefined);
  } catch (err) {
    if (!(err instanceof ConfigProblem)) throw err; // rules that can't be loaded stop the check that needs them
  }
}

/** The rules of `choose` for every version, by ID. */
function rulesOf(choose: (pack: FormatPack, version: string) => readonly Rule[]): Map<string, RuleMeta> {
  const metas = new Map<string, RuleMeta>();
  for (const pack of packs) {
    for (const version of VERSIONS) {
      if (pack.supports(version)) for (const { meta } of choose(pack, version)) {
        const formats = metas.get(meta.id)?.formats;
        // Some rules are there for several formats, and are explained as for the first one
        const others = formats === undefined || meta.formats === undefined ? [] : meta.formats.filter((f) => !formats.includes(f));
        if (formats === undefined || formats.length === 1 && others.length === 0) metas.set(meta.id, meta);
        else if (others.length > 0) metas.set(meta.id, { ...(metas.get(meta.id) as RuleMeta), formats: [...formats, ...others] });
      }
    }
  }
  return metas;
}

let compliance: ReadonlyMap<string, RuleMeta> | undefined;
/** The rules that come from the specifications. */
export function complianceRules(): ReadonlyMap<string, RuleMeta> {
  return (compliance ??= rulesOf((pack, version) => pack.compliance(version)));
}

export function recommendedRules(): ReadonlyMap<string, RuleMeta> {
  return rulesOf((pack, version) => pack.recommended?.(version) ?? []);
}

/** The rules of one optional pack, such as "kong". */
export function optionalRules(name: string): ReadonlyMap<string, RuleMeta> {
  return rulesOf((pack, version) => pack.optional?.[name]?.(version) ?? []);
}

/** Every built-in rule, by ID. */
export function builtInRules(): Map<string, RuleMeta> {
  return new Map([[TOOLS_LIMIT.id, TOOLS_LIMIT], ...Object.values(TRAFFIC_RULES).map((r) => [r.id, r] as const), ...complianceRules(), ...recommendedRules(), ...OPTIONAL_PACKS.flatMap((name) => [...optionalRules(name)])]);
}
