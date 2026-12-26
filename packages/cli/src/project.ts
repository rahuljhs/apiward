import { existsSync, glob } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import type { PackSet, RuleLayer } from "./packs.ts";
import {
  at,
  compileRules,
  CONFIG_FILES,
  encodePointer,
  HostError,
  loadConfig,
  parseBaseline,
  parseWaivers,
  positionAt,
  resolveUri,
  discoverApis,
  viewPointer,
  unusedCompanions,
  unusedFields,
  type CustomRule,
  type DiscoveredApi,
  type Discovery,
  type Document,
  type Node,
  type PointerSegment,
  type SeveritySetting,
  type ApiConfig,
  type ApiSpec,
  type ChangeWaiver,
  type ConfigError,
  type FormatPack,
  type Host,
  type ProjectConfig,
  type Waiver,
} from "@apiward/engine";

const globAsync = promisify(glob) as (pattern: string | string[], options: { cwd: string; exclude?: (p: string) => boolean }) => Promise<string[]>;

/** Directories that `init` never searches, and file globs only if they start there. */
export const IGNORED_DIRS = new Set(["node_modules", ".git", ".apiward", "dist", "build", "vendor", ".venv", "target", "local"]);

/** The folder that a pattern starts in, before its first wildcard: `vendor/shop/` of `vendor/shop/*.graphql`. */
export function startOf(pattern: string): string {
  const wild = pattern.search(/[*?[{]|[!+@]\(/);
  const fixed = wild === -1 ? pattern : pattern.slice(0, wild);
  return fixed.slice(0, fixed.lastIndexOf("/") + 1);
}

/** Whether a pattern leaves a path out. A folder that it starts in counts, and those below are skipped as always. */
export function skipsFor(dir: string, pattern: string): (path: string) => boolean {
  const start = resolve(dir, startOf(pattern));
  return (path) => {
    const below = relative(start, path);
    return !isAbsolute(below) && !below.startsWith("..") && below.split(sep).some((part) => IGNORED_DIRS.has(part));
  };
}

export class ConfigProblem extends Error {
  readonly errors: readonly ConfigError[];
  constructor(errors: readonly ConfigError[]) {
    super(errors.map((e) => e.message).join("\n"));
    this.errors = errors;
  }
}

/** Find `.apiward.yaml|.yml|.json` in `dir` or its parents. */
export function findConfig(dir: string): string | undefined {
  let cur = dir;
  for (;;) {
    for (const name of CONFIG_FILES) {
      const p = join(cur, name);
      if (existsSync(p)) return p;
    }
    const up = dirname(cur);
    if (up === cur) return undefined;
    cur = up;
  }
}

export async function readConfig(path: string, options: { readonly settingsOnly?: boolean } = {}): Promise<ProjectConfig> {
  const { config, errors } = loadConfig(await readFile(path, "utf8"), pathToFileURL(path).href, options);
  if (config === undefined) throw new ConfigProblem(errors);
  return config;
}

export interface ProjectRun {
  readonly apis: ApiSpec[];
  readonly waivers: Waiver[];
  /** Breaking changes that were accepted. */
  readonly acceptedChanges: ChangeWaiver[];
  /** Plain-language notes about the project setup (ignored baselines or waivers). */
  readonly notes: string[];
  /** Those of the notes that aren't about a mistake: what Apiward can't take from a Spectral ruleset. */
  readonly limits?: readonly string[];
  readonly recommended: boolean;
  /** Optional built-in packs in `extends`, such as "kong". */
  readonly optional: readonly string[];
  /** Tier 1 rules from the top-level `rules:` map. */
  readonly rules: CustomRule[];
  /** Severity overrides from the top-level `rules:` map. */
  readonly overrides: Map<string, SeveritySetting>;
  /** Where each of `overrides` is set. */
  readonly overridesFrom: ReadonlyMap<string, RuleLayer>;
  /** Tier 3 rule modules (`id: { module: path, options }`, or a pack's rule files); run in the host sandbox. */
  readonly modules: { readonly id?: string; readonly module: string; readonly options?: Record<string, unknown>; /** The file whose `rules` name it, for one with an ID. */ readonly declaredIn?: string }[];
  /** Notes about severities that do nothing, if it takes the IDs of the packs' rules in TypeScript to know. */
  readonly unused?: (loaded: readonly string[]) => string[];
  /** Files of the rule packs in use. */
  readonly packFiles: readonly string[];
}

/** Turn a loaded config into engine inputs: compiled rules (packs, then project), overrides, baselines, waivers. */
export async function prepareProject(
  config: ProjectConfig,
  host: Host,
  only: readonly string[] = [],
  packIds: readonly string[] = [],
  packSet?: PackSet,
): Promise<ProjectRun> {
  const notes: string[] = [...unusedFields(config), ...(packSet?.notes ?? [])];
  const errors: ConfigError[] = [...(packSet?.errors ?? [])];
  const unknown = only.filter((id) => !config.apis.some((a) => a.id === id));
  if (unknown.length > 0) {
    throw new ConfigProblem(unknown.map((id) => ({ uri: config.uri, pointer: "/apis", message: `no API named "${id}" in ${config.uri}` })));
  }
  const selected = config.apis.filter((a) => only.length === 0 || only.includes(a.id));

  const modules: ProjectRun["modules"] = (packSet?.modules ?? []).map((module) => ({ module }));
  const compile = (layer: RuleLayer, allowModules: boolean) => {
    const plain: Record<string, unknown> = {};
    for (const [id, value] of Object.entries(layer.defs)) {
      if (isRecord(value) && "module" in value) {
        if (!allowModules) {
          errors.push(errorIn(layer.doc, layer.uri, [...layer.pointer, id], `${id}: rule modules can only be declared in the top-level rules, or in those of a rule set`));
        } else if (typeof value["module"] !== "string") {
          errors.push(errorIn(layer.doc, layer.uri, [...layer.pointer, id, "module"], `${id}: module must be a path to a .ts or .js file`));
        } else {
          const options = value["options"];
          modules.push({ id, declaredIn: layer.uri, module: resolveUri(layer.baseUri, value["module"]), ...(isRecord(options) ? { options } : {}) });
        }
        continue;
      }
      plain[id] = value;
    }
    const result = compileRules(plain, { baseUri: layer.baseUri, formats: packIds, pointer: [...layer.pointer] });
    for (const e of result.errors) errors.push(errorIn(layer.doc, layer.uri, e.pointer, e.message));
    for (const w of result.warnings) if (!notes.includes(w.message)) notes.push(w.message);
    return result;
  };

  // Layers (docs/design/rules.md §1): packs in dependency order, then the project's own rules; later definitions win.
  const byId = new Map<string, CustomRule>();
  const overrides = new Map<string, SeveritySetting>();
  const overridesFrom = new Map<string, RuleLayer>();
  const projectLayer: RuleLayer = { defs: config.rules, doc: config.doc, uri: config.uri, pointer: [...viewPointer(config), "rules"], baseUri: config.uri };
  for (const layer of [...(packSet?.layers ?? []), projectLayer]) {
    const r = compile(layer, true);
    for (const rule of r.rules) byId.set(rule.meta.id, rule);
    for (const [id, sev] of r.overrides) {
      overrides.set(id, sev);
      overridesFrom.set(id, layer);
    }
  }

  const apis: ApiSpec[] = [];
  for (const api of selected) {
    const compiled = compile({ defs: api.rules ?? {}, doc: config.doc, uri: config.uri, pointer: ["apis", api.id, "rules"], baseUri: config.uri }, false);
    const spec: { -readonly [K in keyof ApiSpec]: ApiSpec[K] } = { id: api.id };
    if (api.format !== undefined) spec.format = api.format;
    if (api.entry !== undefined) spec.entry = api.entry;
    if (api.kong !== undefined) spec.companions = api.kong;
    if (api.maxToolCharacters !== undefined) spec.maxToolCharacters = api.maxToolCharacters;
    if (api.files !== undefined) spec.files = await expandGlobs(config.root, api.files);
    if (compiled.overrides.size > 0) spec.overrides = compiled.overrides;
    if (compiled.rules.length > 0) spec.rules = compiled.rules;
    const baseline = await readBaseline(api, host, notes, config.root);
    if (baseline !== undefined) spec.baseline = baseline;
    apis.push(spec);
  }
  if (errors.length > 0) throw new ConfigProblem(errors);
  const used = { optional: packSet?.optional ?? [], rules: [...byId.values()], overrides };
  notes.push(...unusedCompanions(config, used, apis));

  let waivers: Waiver[] = [];
  let acceptedChanges: ChangeWaiver[] = [];
  const file = await readOptional(host, config.waivers, config.root);
  if (file.error !== undefined) notes.push(`waivers ignored: ${file.error}`);
  if (file.text !== undefined) {
    const parsed = parseWaivers(file.text, config.waivers);
    waivers = parsed.waivers;
    acceptedChanges = parsed.changes;
    for (const p of parsed.problems) notes.push(`ignored waiver: ${p.message} (${p.source})`);
  }

  return {
    apis,
    waivers,
    acceptedChanges,
    notes,
    limits: packSet?.notes ?? [],
    recommended: packSet?.recommended ?? config.extends.includes("apiward:recommended"),
    ...used,
    overridesFrom,
    modules,
    packFiles: [...new Set([...(packSet?.layers ?? []).map((l) => l.uri), ...(packSet?.files ?? [])])],
  };
}

function errorIn(doc: Document, uri: string, pointer: readonly PointerSegment[], message: string): ConfigError {
  let node: Node | undefined;
  for (let n = pointer.length; n >= 0 && node === undefined; n--) node = at(doc.root, pointer.slice(0, n));
  return { uri, pointer: encodePointer(pointer), message, ...(node ? { start: positionAt(doc, node.range.start) } : {}) };
}


function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function decoded(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path; // Such as 50%.yaml
  }
}

/** A file that a project doesn't need to have. One that is there and can't be read is a mistake, and not the same as none. */
export async function readOptional(host: Host, uri: string, root: string): Promise<{ readonly text?: string; readonly error?: string }> {
  try {
    return { text: await host.readText(uri) };
  } catch (err) {
    if (err instanceof HostError && err.code === "not-found") return {};
    const path = uri.startsWith(root) ? decoded(uri.slice(root.length)) : uri;
    // The host's message can have the whole path in it
    const why = err instanceof HostError && err.code === "denied" ? "permission denied" : (err instanceof Error ? err.message : String(err)).replaceAll(uri, path);
    return { error: `${path} could not be read (${why})` };
  }
}

async function readBaseline(api: ApiConfig, host: Host, notes: string[], root: string) {
  const { text, error: unread } = await readOptional(host, api.baseline, root);
  if (unread !== undefined) notes.push(`${api.id}: baseline ignored: ${unread}`);
  if (text === undefined) return undefined;
  const { baseline, error } = parseBaseline(text, api.baseline);
  if (error !== undefined) notes.push(`${api.id}: baseline ignored: ${error}`);
  else if (baseline !== undefined && baseline.api !== api.id) notes.push(`${api.id}: baseline ignored: it belongs to API "${baseline.api}"`);
  else return baseline;
  return undefined;
}


/** Expand globs relative to the project root into sorted file URIs. */
export async function expandGlobs(rootUri: string, patterns: readonly string[]): Promise<string[]> {
  const cwd = fileURLToPath(rootUri);
  const files = await Promise.all(
    patterns.map((pattern) => {
      const skips = skipsFor(cwd, pattern);
      const named = new Set(startOf(pattern).split("/"));
      // It is also asked for names without their folder. Those only save time, and the paths decide
      return globAsync(pattern, { cwd, exclude: (p) => (p.includes(sep) ? skips(resolve(cwd, p)) : IGNORED_DIRS.has(p) && !named.has(p)) }).then((found) => found.filter((f) => !skips(resolve(cwd, f))));
    }),
  );
  return [...new Set(files.flat().map((f) => resolve(cwd, f)))].sort().map((f) => pathToFileURL(f).href);
}

// ---------------------------------------------------------------------------
// init (FR-IN-10)

/** Find the APIs in a project: descriptions that no other description refers to, and GraphQL schemas. */
export async function discover(dir: string, packs: readonly FormatPack[], host: Host): Promise<Discovery> {
  const files = await globAsync(["**/*.json", "**/*.yaml", "**/*.yml", "**/*.graphql", "**/*.graphqls", "**/*.gql"], {
    cwd: dir,
    exclude: (p) => p.split(sep).some((seg) => IGNORED_DIRS.has(seg) || (seg.startsWith(".") && seg.length > 1)),
  });
  const paths = files.map((f) => f.split(sep).join("/"));
  const found = await discoverApis(
    paths,
    { packs, host, uriOf: (path) => pathToFileURL(join(dir, path)).href, project: basename(dir) },
  );
  return { ...found, apis: found.apis.map((a) => (a.files === undefined ? a : { ...a, files: asGlob(a.files, paths) })) };
}

/** `schema/**\/*.graphql` instead of a long list, if that is exactly the same files: new files are then found too. */
function asGlob(files: readonly string[], all: readonly string[]): readonly string[] {
  if (files.length < 4) return files;
  const extension = /\.\w+$/.exec(files[0] ?? "")?.[0] ?? "";
  let dir = files[0] ?? "";
  do dir = dir.replace(/[^/]*\/?$/, "");
  while (!files.every((f) => f.startsWith(dir)));
  const matched = all.filter((f) => f.startsWith(dir) && f.endsWith(extension));
  return matched.length === files.length && files.every((f) => f.endsWith(extension)) ? [`${dir}**/*${extension}`] : files;
}

export function starterConfig(found: readonly DiscoveredApi[], packs: readonly string[] = ["apiward:recommended"]): string {
  const lines = [
    "# Apiward project configuration: https://github.com/rahuljhs/apiward/blob/main/docs/configuration.md",
    "# yaml-language-server: $schema=https://cdn.jsdelivr.net/npm/apiward/schema/config-v1.json",
    "extends:",
    ...packs.map((p) => `  - ${p}`),
    "",
    "apis:",
  ];
  if (found.length === 0) lines.push("  {}  # no API descriptions found; add them as  my-api: { entry: path/to/openapi.yaml }");
  for (const f of found) {
    lines.push(`  ${f.id}:`);
    if (f.entry !== undefined) lines.push(`    entry: ${yamlString(f.entry)}${f.version ? `   # ${f.format} ${f.version}` : ""}`);
    else lines.push(`    format: ${f.format}`, "    files:", ...(f.files ?? []).map((p) => `      - ${yamlString(p)}`));
  }
  lines.push(
    "",
    "# rules:",
    "#   apiward/operation-description: warn",
    "",
    "# Accept today's issues and fail only on new ones:  apiward baseline",
    "",
  );
  return lines.join("\n");
}

function yamlString(s: string): string {
  return /^[A-Za-z0-9_./-]+$/.test(s) ? s : JSON.stringify(s);
}

export function displayPath(uri: string, cwd: string): string {
  // The same text on every system, as tsc and git print it
  return uri.startsWith("file:") ? relative(cwd, fileURLToPath(uri)).split(sep).join("/") || "." : uri;
}
