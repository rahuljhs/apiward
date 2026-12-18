/**
 * The playground's check: in-memory files in, plain serializable results out.
 * No DOM and no Node APIs, so it runs in a Web Worker and in Node tests alike.
 */
import {
  at,
  check,
  compileRules,
  encodePointer,
  formatSarif,
  HostError,
  loadConfig,
  parseBaseline,
  parseWaivers,
  parseYaml,
  positionAt,
  type ApiSpec,
  type CheckResult,
  type Document,
  type FormatPack,
  type Host,
  type Issue,
  type PointerSegment,
  type Rule,
  type SeveritySetting,
  type Waiver,
} from "@apiward/engine";

/** Files are addressed by these URIs; paths shown to people are relative to it. */
export const ROOT = "mem:///project/";
const CONFIG_NAMES = [".apiward.yaml", ".apiward.yml", ".apiward.json"];

export interface RunInput {
  /** Relative path ("specs/orders.yaml") → text. */
  readonly files: Readonly<Record<string, string>>;
  /** Check an API at this http(s) URL; its relative $refs are fetched too. */
  readonly url?: string;
  /** Run apiward:recommended when there's no config (a config's `extends` decides otherwise). */
  readonly recommended: boolean;
  /** Use a dropped .apiward.yaml (APIs, rules, waivers, baselines). */
  readonly useConfig: boolean;
  /** Extra Tier 1 rules typed into the playground (YAML, with or without a top-level `rules:`). */
  readonly rules?: string;
  readonly today: string;
  /** Override for tests; defaults to globalThis.fetch. */
  readonly fetch?: (url: string) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;
}

export interface Problem {
  readonly path: string;
  readonly line?: number;
  readonly column?: number;
  readonly message: string;
}

export interface PlainIssue {
  readonly ruleId: string;
  readonly severity: Issue["severity"];
  readonly category: string;
  readonly message: string;
  readonly why: string;
  readonly docs: string;
  readonly api: string;
  /** Relative path, or the URL for fetched files. */
  readonly path: string;
  readonly pointer: string;
  readonly line: number;
  readonly column: number;
  readonly endLine: number;
  readonly endColumn: number;
  readonly suppressed?: { readonly kind: string; readonly reason?: string };
}

export interface ApiSummary {
  readonly id: string;
  readonly format?: string;
  readonly version?: string;
  readonly entry?: string;
  readonly toolErrors: readonly string[];
}

export interface RunOutput {
  readonly apis: readonly ApiSummary[];
  readonly issues: readonly PlainIssue[];
  /** Things the playground skipped or couldn't do, in plain language. */
  readonly notes: readonly string[];
  readonly configErrors: readonly Problem[];
  /** Problems in the playground's own rules box (path "rules"). */
  readonly ruleErrors: readonly Problem[];
  /** Files fetched from the network in URL mode, so the viewer can show them. */
  readonly fetched: Readonly<Record<string, string>>;
  /** Whether a config file was used. */
  readonly configUsed: boolean;
  readonly ms: number;
  readonly sarif: string;
}

export const pathOf = (uri: string): string => (uri.startsWith(ROOT) ? decodeURIComponent(uri.slice(ROOT.length)) : uri);
export const uriOf = (path: string): string => new URL(path.split("/").map(encodeURIComponent).join("/"), ROOT).href;

export async function run(input: RunInput, packs: readonly FormatPack[], toolVersion: string): Promise<RunOutput> {
  const started = performance.now();
  const memory = new Map(Object.entries(input.files).map(([p, t]) => [uriOf(p), t]));
  const fetched: Record<string, string> = {};
  const doFetch = input.fetch ?? (globalThis.fetch as unknown as RunInput["fetch"]);
  const host: Host = {
    async readText(uri) {
      const text = memory.get(uri);
      if (text !== undefined) return text;
      if (/^https?:/.test(uri) && input.url !== undefined && doFetch !== undefined) {
        if (fetched[uri] !== undefined) return fetched[uri];
        let res;
        try {
          res = await doFetch(uri);
        } catch {
          throw new HostError("io", uri, `could not fetch ${uri} (offline, or the server doesn't allow cross-origin requests)`);
        }
        if (!res.ok) throw new HostError(res.status === 404 ? "not-found" : "io", uri, `fetching ${uri} returned HTTP ${res.status}`);
        return (fetched[uri] = await res.text());
      }
      throw new HostError("not-found", uri, `${pathOf(uri)} is not loaded`);
    },
  };

  const notes: string[] = [];
  const configErrors: Problem[] = [];
  const ruleErrors: Problem[] = [];
  const packIds = packs.map((p) => p.id);
  let apis: ApiSpec[] = [];
  let rules: Rule[] = [];
  const overrides = new Map<string, SeveritySetting>();
  let waivers: Waiver[] = [];
  let recommended = input.recommended;
  let context = "dev";
  let configUsed = false;

  const configPath = input.url === undefined && input.useConfig ? CONFIG_NAMES.find((n) => input.files[n] !== undefined) : undefined;
  if (input.url !== undefined) {
    // Branch names in raw-file URLs (…/acme/orders/main/openapi.yaml) make poor API names.
    const path = new URL(input.url).pathname.split("/").filter((seg) => seg !== "" && !/^(main|master|HEAD|refs|heads|raw|blob)$/.test(seg));
    apis = [{ id: idFor(path.join("/")), entry: input.url }];
  } else if (configPath !== undefined) {
    configUsed = true;
    const uri = uriOf(configPath);
    const { config, errors } = loadConfig(input.files[configPath] ?? "", uri);
    for (const e of errors) configErrors.push({ path: configPath, ...(e.start ? { line: e.start.line, column: e.start.column } : {}), message: e.message });
    if (config !== undefined) {
      context = config.context;
      recommended = config.extends.includes("apiward:recommended");
      for (const e of config.extends.filter((x) => x !== "apiward:recommended")) {
        notes.push(`extends: ${e} is skipped: the playground only has apiward:recommended (rule packs work in the CLI)`);
      }
      const compileLayer = (defs: Readonly<Record<string, unknown>>, pointer: PointerSegment[]) => {
        const plain: Record<string, unknown> = {};
        for (const [id, value] of Object.entries(defs)) {
          if (typeof value === "object" && value !== null && "module" in value) {
            notes.push(`${id} is skipped: TypeScript rules run in the CLI's sandbox, not in the browser`);
          } else plain[id] = value;
        }
        const r = compileRules(plain, { baseUri: uri, formats: packIds, pointer });
        for (const e of r.errors) configErrors.push(problemAt(config.doc, configPath, e.pointer, e.message));
        return r;
      };
      const top = compileLayer(config.rules, ["rules"]);
      rules = top.rules;
      for (const [id, s] of top.overrides) overrides.set(id, s);
      for (const api of config.apis) {
        const r = compileLayer(api.rules ?? {}, ["apis", api.id, "rules"]);
        const spec: { -readonly [K in keyof ApiSpec]: ApiSpec[K] } = { id: api.id };
        if (api.format !== undefined) spec.format = api.format;
        if (api.entry !== undefined) spec.entry = api.entry;
        if (api.files !== undefined) {
          const base = pathOf(config.root);
          const matchers = api.files.map((g) => globRegex(joinPath(base, g)));
          spec.files = Object.keys(input.files).filter((p) => matchers.some((m) => m.test(p))).sort().map(uriOf);
        }
        if (r.rules.length > 0) spec.rules = r.rules;
        if (r.overrides.size > 0) spec.overrides = r.overrides;
        const baselineText = memory.get(api.baseline);
        if (baselineText !== undefined) {
          const b = parseBaseline(baselineText, api.baseline);
          if (b.baseline) spec.baseline = b.baseline;
          else notes.push(`${pathOf(api.baseline)} is ignored: ${b.error}`);
        }
        apis.push(spec);
      }
      const waiverText = memory.get(config.waivers);
      if (waiverText !== undefined) {
        const parsed = parseWaivers(waiverText, config.waivers);
        waivers = parsed.waivers;
        for (const p of parsed.problems) notes.push(`ignored waiver: ${p.message} (${pathOf(p.source)})`);
      }
    }
  } else {
    apis = await discover(input.files, packs, host);
    if (apis.length === 0 && Object.keys(input.files).length > 0) {
      notes.push("No OpenAPI document or GraphQL schema found in the loaded files.");
    }
  }

  // The playground's rules box: compiled last, so its definitions win.
  if (input.rules !== undefined && input.rules.trim() !== "") {
    const parsed = parseYaml(input.rules, "mem:///rules.yaml");
    if (parsed.doc === undefined || parsed.diagnostics.length > 0) {
      const d = parsed.diagnostics[0];
      ruleErrors.push({ path: "rules", message: d?.message ?? "not valid YAML", ...(d?.start !== undefined && parsed.doc ? lineOf(parsed.doc, d.start) : {}) });
    } else {
      const root = parsed.doc.root;
      const hasRulesKey = root.kind === "object" && at(root, ["rules"]) !== undefined;
      const node = hasRulesKey ? (at(root, ["rules"]) ?? root) : root;
      const r = compileRules(node, { baseUri: "mem:///rules.yaml", formats: packIds, pointer: hasRulesKey ? ["rules"] : [] });
      for (const e of r.errors) ruleErrors.push(problemAt(parsed.doc, "rules", e.pointer, e.message));
      const ids = new Set(r.rules.map((x) => x.meta.id));
      rules = [...rules.filter((x) => !ids.has(x.meta.id)), ...r.rules];
      for (const [id, s] of r.overrides) overrides.set(id, s);
    }
  }

  let result: CheckResult = { apis: [], issues: [] };
  if (configErrors.length === 0 && apis.length > 0) {
    result = await check(apis, { host, packs, rules, recommended, overrides, waivers, context, root: ROOT, today: input.today });
  }

  const issues: PlainIssue[] = result.issues.map((i) => ({
    ruleId: i.ruleId,
    severity: i.severity,
    category: i.category,
    message: i.message,
    why: i.why,
    docs: i.docs,
    api: i.api,
    path: pathOf(i.location.uri),
    pointer: i.location.pointer,
    line: i.location.range.start.line,
    column: i.location.range.start.column,
    endLine: i.location.range.end.line,
    endColumn: i.location.range.end.column,
    ...(i.suppressed ? { suppressed: { kind: i.suppressed.kind, ...(i.suppressed.reason ? { reason: i.suppressed.reason } : {}) } } : {}),
  }));
  const summaries: ApiSummary[] = result.apis.map((a) => {
    const spec = apis.find((s) => s.id === a.api);
    return {
      id: a.api,
      ...(a.format ? { format: a.format } : {}),
      ...(a.version ? { version: a.version } : {}),
      ...(spec?.entry ? { entry: pathOf(spec.entry) } : {}),
      toolErrors: a.toolErrors,
    };
  });
  for (const a of result.apis) for (const w of a.waiverProblems ?? []) notes.push(`ignored inline waiver: ${w.message}`);

  return {
    apis: summaries,
    issues,
    notes,
    configErrors,
    ruleErrors,
    fetched,
    configUsed,
    ms: Math.round(performance.now() - started),
    sarif: formatSarif(result, { toolVersion, root: ROOT }),
  };
}

/** APIs in a set of loose files: specs no other spec references, plus all GraphQL files as one API. */
async function discover(files: Readonly<Record<string, string>>, packs: readonly FormatPack[], host: Host): Promise<ApiSpec[]> {
  const candidates: { path: string; uri: string; pack: FormatPack }[] = [];
  const graphql: string[] = [];
  for (const path of Object.keys(files).sort()) {
    if (path.split("/").some((seg) => seg.startsWith(".") && seg.length > 1) || path.startsWith("node_modules/")) continue;
    const uri = uriOf(path);
    const pack = packs.find((p) => p.detect(uri, files[path] ?? "") > 0.5);
    if (pack === undefined) continue;
    if (pack.assembleFiles !== undefined) graphql.push(uri);
    else candidates.push({ path, uri, pack });
  }
  const referenced = new Set<string>();
  for (const c of candidates) {
    const graph = await c.pack.assemble(c.uri, host);
    for (const uri of graph.documents.keys()) if (uri !== c.uri) referenced.add(uri);
  }
  const ids = new Set<string>();
  const unique = (id: string) => {
    let out = id;
    for (let n = 2; ids.has(out); n++) out = `${id}-${n}`;
    ids.add(out);
    return out;
  };
  const apis: ApiSpec[] = candidates.filter((c) => !referenced.has(c.uri)).map((c) => ({ id: unique(idFor(c.path)), entry: c.uri, format: c.pack.id }));
  if (graphql.length > 0) apis.push({ id: unique(graphql.length === 1 ? idFor(pathOf(graphql[0] ?? "")) : "graphql"), files: graphql, format: "graphql" });
  return apis;
}

/** specs/orders/v2/openapi.yaml → orders-v2; petstore.json → petstore (same rules as `apiward init`). */
export function idFor(rel: string): string {
  const parts = rel.split("/");
  const file = (parts.pop() ?? "api").replace(/\.(json|ya?ml|graphqls?|gql)$/i, "");
  const generic = /^(openapi|swagger|api|spec|schema|index|main)([.-].*)?$/i.test(file);
  const dirs = parts.filter((p) => !/^(specs?|apis?|openapi|docs?|contracts?|src|resources?)$/i.test(p));
  const words = generic ? dirs.slice(-2) : [...dirs.slice(-1).filter((d) => /^v\d+/i.test(d) === false), file];
  if (generic && words.length === 2 && !/^v\d+/i.test(words[1] ?? "")) words.shift();
  const id = (words.length > 0 ? words : [file])
    .join("-")
    .toLowerCase()
    .replace(/[^a-z0-9.-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return id === "" ? "api" : id;
}

/** Glob (`*`, `**`, `?`) → regex over "/"-separated relative paths. */
export function globRegex(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i] as string;
    if (c === "*" && glob[i + 1] === "*") {
      re += glob[i + 2] === "/" ? "(?:.*/)?" : ".*";
      i += glob[i + 2] === "/" ? 2 : 1;
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

function joinPath(base: string, rel: string): string {
  const out = base === "" ? [] : base.replace(/\/$/, "").split("/");
  for (const seg of rel.replace(/^\.\//, "").split("/")) {
    if (seg === "..") out.pop();
    else if (seg !== ".") out.push(seg);
  }
  return out.join("/");
}

function lineOf(doc: Document, offset: number): { line: number; column: number } {
  const p = positionAt(doc, offset);
  return { line: p.line, column: p.column };
}

function problemAt(doc: Document, path: string, pointer: readonly PointerSegment[], message: string): Problem {
  let node;
  for (let n = pointer.length; n >= 0 && node === undefined; n--) node = at(doc.root, pointer.slice(0, n));
  return { path, message, ...(node ? lineOf(doc, node.range.start) : {}), ...(node ? {} : { message: `${message} (${encodePointer(pointer)})` }) };
}
