import { existsSync, glob } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import type { PackSet, RuleLayer } from "./packs.ts";
import {
  at,
  compileRules,
  CONFIG_FILES,
  encodePointer,
  loadConfig,
  parseBaseline,
  parseWaivers,
  positionAt,
  resolveUri,
  type CustomRule,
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

/** Directories never searched by `init` or file globs. */
export const IGNORED_DIRS = new Set(["node_modules", ".git", ".apiward", "dist", "build", "vendor", ".venv", "target", "local"]);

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

export async function readConfig(path: string): Promise<ProjectConfig> {
  const { config, errors } = loadConfig(await readFile(path, "utf8"), pathToFileURL(path).href);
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
  readonly recommended: boolean;
  /** Tier 1 rules from the top-level `rules:` map. */
  readonly rules: CustomRule[];
  /** Severity overrides from the top-level `rules:` map. */
  readonly overrides: Map<string, SeveritySetting>;
  /** Tier 3 rule modules (`id: { module: path, options }`, or a pack's rule files); run in the host sandbox. */
  readonly modules: { readonly id?: string; readonly module: string; readonly options?: Record<string, unknown> }[];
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
  const notes: string[] = [];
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
          errors.push(errorIn(layer.doc, layer.uri, [...layer.pointer, id], `${id}: rule modules can only be declared in the top-level rules`));
        } else if (typeof value["module"] !== "string") {
          errors.push(errorIn(layer.doc, layer.uri, [...layer.pointer, id, "module"], `${id}: module must be a path to a .ts or .js file`));
        } else {
          const options = value["options"];
          modules.push({ id, module: resolveUri(layer.baseUri, value["module"]), ...(isRecord(options) ? { options } : {}) });
        }
        continue;
      }
      plain[id] = value;
    }
    const result = compileRules(plain, { baseUri: layer.baseUri, formats: packIds, pointer: [...layer.pointer] });
    for (const e of result.errors) errors.push(errorIn(layer.doc, layer.uri, e.pointer, e.message));
    return result;
  };

  // Layers (docs/design/rules.md §1): packs in dependency order, then the project's own rules; later definitions win.
  const byId = new Map<string, CustomRule>();
  const overrides = new Map<string, SeveritySetting>();
  const projectLayer: RuleLayer = { defs: config.rules, doc: config.doc, uri: config.uri, pointer: ["rules"], baseUri: config.uri };
  for (const layer of [...(packSet?.layers ?? []), projectLayer]) {
    const r = compile(layer, true);
    for (const rule of r.rules) byId.set(rule.meta.id, rule);
    for (const [id, sev] of r.overrides) overrides.set(id, sev);
  }

  const apis: ApiSpec[] = [];
  for (const api of selected) {
    const compiled = compile({ defs: api.rules ?? {}, doc: config.doc, uri: config.uri, pointer: ["apis", api.id, "rules"], baseUri: config.uri }, false);
    const spec: { -readonly [K in keyof ApiSpec]: ApiSpec[K] } = { id: api.id };
    if (api.format !== undefined) spec.format = api.format;
    if (api.entry !== undefined) spec.entry = api.entry;
    if (api.files !== undefined) spec.files = await expandGlobs(config.root, api.files);
    if (compiled.overrides.size > 0) spec.overrides = compiled.overrides;
    if (compiled.rules.length > 0) spec.rules = compiled.rules;
    const baseline = await readBaseline(api, host, notes);
    if (baseline !== undefined) spec.baseline = baseline;
    apis.push(spec);
  }
  if (errors.length > 0) throw new ConfigProblem(errors);

  let waivers: Waiver[] = [];
  let acceptedChanges: ChangeWaiver[] = [];
  try {
    const parsed = parseWaivers(await host.readText(config.waivers), config.waivers);
    waivers = parsed.waivers;
    acceptedChanges = parsed.changes;
    for (const p of parsed.problems) notes.push(`ignored waiver: ${p.message} (${p.source})`);
  } catch {
    // No waivers file: nothing waived.
  }

  return {
    apis,
    waivers,
    acceptedChanges,
    notes,
    recommended: packSet?.recommended ?? config.extends.includes("apiward:recommended"),
    rules: [...byId.values()],
    overrides,
    modules,
    packFiles: [...new Set((packSet?.layers ?? []).map((l) => l.uri))],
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

async function readBaseline(api: ApiConfig, host: Host, notes: string[]) {
  let text: string;
  try {
    text = await host.readText(api.baseline);
  } catch {
    return undefined;
  }
  const { baseline, error } = parseBaseline(text, api.baseline);
  if (error !== undefined) notes.push(`${api.id}: baseline ignored: ${error}`);
  else if (baseline !== undefined && baseline.api !== api.id) notes.push(`${api.id}: baseline ignored: it belongs to API "${baseline.api}"`);
  else return baseline;
  return undefined;
}


/** Expand globs relative to the project root into sorted file URIs. */
export async function expandGlobs(rootUri: string, patterns: readonly string[]): Promise<string[]> {
  const cwd = fileURLToPath(rootUri);
  const files = await globAsync([...patterns], { cwd, exclude: (p) => p.split(sep).some((seg) => IGNORED_DIRS.has(seg)) });
  return [...new Set(files.map((f) => resolve(cwd, f)))].sort().map((f) => pathToFileURL(f).href);
}

// ---------------------------------------------------------------------------
// init (FR-IN-10)

export interface Discovered {
  readonly id: string;
  readonly entry: string;
  readonly format: string;
  readonly version?: string;
}

/**
 * Find root specs: files a pack recognizes with confidence > 0.5 that no other
 * recognized spec references (fragments reached via $ref are not roots).
 */
export async function discover(dir: string, packs: readonly FormatPack[], host: Host): Promise<Discovered[]> {
  const files = await globAsync(["**/*.json", "**/*.yaml", "**/*.yml"], {
    cwd: dir,
    exclude: (p) => p.split(sep).some((seg) => IGNORED_DIRS.has(seg) || (seg.startsWith(".") && seg.length > 1)),
  });
  const candidates: { uri: string; rel: string; pack: FormatPack }[] = [];
  for (const rel of files.sort()) {
    const uri = pathToFileURL(join(dir, rel)).href;
    let text: string;
    try {
      text = await host.readText(uri);
    } catch {
      continue;
    }
    if (text.length > 64 * 1024 * 1024) continue;
    const pack = packs.find((p) => p.detect(uri, text) > 0.5);
    if (pack !== undefined) candidates.push({ uri, rel, pack });
  }

  const referenced = new Set<string>();
  const versions = new Map<string, string | undefined>();
  for (const c of candidates) {
    const graph = await c.pack.assemble(c.uri, host);
    versions.set(c.uri, c.pack.version(graph));
    for (const uri of graph.documents.keys()) if (uri !== c.uri) referenced.add(uri);
  }

  const roots = candidates.filter((c) => !referenced.has(c.uri));
  const ids = new Set<string>();
  return roots.map((c) => {
    const id = uniqueId(idFor(c.rel), ids);
    const version = versions.get(c.uri);
    return { id, entry: c.rel.split(sep).join("/"), format: c.pack.id, ...(version !== undefined ? { version } : {}) };
  });
}

/** specs/orders/v2/openapi.yaml → orders-v2; api/petstore.json → petstore. */
export function idFor(rel: string): string {
  const parts = rel.split(/[\\/]/);
  const file = (parts.pop() ?? "api").replace(/\.(json|ya?ml)$/i, "");
  const generic = /^(openapi|swagger|api|spec|schema|index|main)([.-].*)?$/i.test(file);
  const dirs = parts.filter((p) => !/^(specs?|apis?|openapi|docs?|contracts?|src|resources?)$/i.test(p));
  const words = generic ? dirs.slice(-2) : [...dirs.slice(-1).filter((d) => /^v\d+/i.test(d) === false), file];
  if (generic && words.length === 2 && !/^v\d+/i.test(words[1] ?? "")) words.shift();
  const id = (words.length > 0 ? words : [file])
    .join("-")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return id || "api";
}

function uniqueId(base: string, taken: Set<string>): string {
  let id = base;
  for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
  taken.add(id);
  return id;
}

export function starterConfig(found: readonly Discovered[], packs: readonly string[] = ["apiward:recommended"]): string {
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
    lines.push(`  ${f.id}:`, `    entry: ${yamlString(f.entry)}${f.version ? `   # ${f.format} ${f.version}` : ""}`);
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
  return uri.startsWith("file:") ? relative(cwd, fileURLToPath(uri)) || "." : uri;
}
