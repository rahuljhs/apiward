/**
 * The playground's check: in-memory files in, plain serializable results out.
 * No DOM and no Node APIs, so it runs in a Web Worker and in Node tests alike.
 */
import {
  at,
  check,
  compileRules,
  encodePointer,
  describeUses,
  diffApis,
  editFor,
  fixAll,
  fixesFor,
  likelyFix,
  formatSarif,
  HostError,
  decodePointer,
  loadConfig,
  markOf,
  newErrors,
  placeOf,
  removedApi,
  parseBaseline,
  parseWaivers,
  parseYaml,
  positionAt,
  type ApiGraph,
  type ApiSpec,
  type Change,
  type ChangeWaiver,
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
import { openapiPack, planUpgrade, upgradesFrom } from "@apiward/format-openapi";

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

/** The version to compare with: files, or a URL. */
export interface OldVersion {
  readonly files: Readonly<Record<string, string>>;
  readonly url?: string;
  readonly fetch?: RunInput["fetch"];
}

export interface PlainChange {
  readonly kind: string;
  readonly class: Change["class"];
  readonly message: string;
  readonly why: string;
  readonly instead?: string;
  readonly api: string;
  readonly usedBy?: string;
  /** The reason in the waivers file. */
  readonly accepted?: string;
  /** Where it is in the new files; for something removed, the closest thing around it. */
  readonly path: string;
  readonly line: number;
  readonly column: number;
  readonly endLine: number;
  /** Where it was, for something removed. */
  readonly old?: { readonly path: string; readonly line: number };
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
  /** Titles of the fixes it has; `fixEdit` gives the edit. */
  readonly fixes?: readonly string[];
  readonly howToFix?: string;
}

export interface ApiSummary {
  readonly id: string;
  readonly format?: string;
  readonly version?: string;
  readonly entry?: string;
  /** Later versions that it can be upgraded to. */
  readonly upgrades?: readonly string[];
  readonly toolErrors: readonly string[];
}

export interface RunOutput {
  readonly apis: readonly ApiSummary[];
  readonly issues: readonly PlainIssue[];
  /** Set when there is an old version. */
  readonly changes?: readonly PlainChange[];
  /** Why an API was not compared. */
  readonly changeNotes: readonly string[];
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
  /** How many problems `fixEverything` can start with. */
  readonly fixable: number;
}

export const pathOf = (uri: string): string => (uri.startsWith(ROOT) ? decodeURIComponent(uri.slice(ROOT.length)) : uri);
export const uriOf = (path: string): string => new URL(path.split("/").map(encodeURIComponent).join("/"), ROOT).href;

function hostFor(source: OldVersion): { host: Host; memory: Map<string, string>; fetched: Record<string, string> } {
  const memory = new Map(Object.entries(source.files).map(([p, t]) => [uriOf(p), t]));
  const fetched: Record<string, string> = {};
  const doFetch = source.fetch ?? (globalThis.fetch as unknown as RunInput["fetch"]);
  const host: Host = {
    async readText(uri) {
      const text = memory.get(uri);
      if (text !== undefined) return text;
      if (/^https?:/.test(uri) && source.url !== undefined && doFetch !== undefined) {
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
  return { host, memory, fetched };
}

/** The old version, read once: it doesn't change while the new one is edited. */
export interface PreparedOld {
  readonly apis: readonly { readonly id: string; readonly entry?: string; readonly pack: FormatPack; readonly graph: ApiGraph }[];
  /** An API with this entry, also when the old files don't show that it is one. */
  find(entry: string, pack: FormatPack): Promise<ApiGraph | undefined>;
  readonly fetched: Readonly<Record<string, string>>;
}

export async function prepareOld(source: OldVersion, packs: readonly FormatPack[]): Promise<PreparedOld> {
  const { host, memory, fetched } = hostFor(source);
  const specs = source.url !== undefined ? [{ id: idForUrl(source.url), entry: source.url }] : await discover(source.files, packs, host);
  const apis: PreparedOld["apis"][number][] = [];
  for (const spec of specs as readonly ApiSpec[]) {
    let pack = packs.find((p) => p.id === spec.format);
    if (pack === undefined && spec.entry !== undefined) {
      const text = await host.readText(spec.entry); // says why when a URL can't be read
      pack = packs.find((p) => p.detect(spec.entry as string, text) > 0.5);
    }
    if (pack === undefined) continue;
    const graph = spec.files !== undefined && pack.assembleFiles !== undefined ? await pack.assembleFiles(spec.files, host) : await pack.assemble(spec.entry ?? "", host);
    apis.push({ id: spec.id, ...(spec.entry !== undefined ? { entry: spec.entry } : {}), pack, graph });
  }
  return { apis, find: async (entry, pack) => (memory.has(entry) ? pack.assemble(entry, host) : undefined), fetched };
}

function oldLine(before: ApiGraph, where: NonNullable<Change["before"]>): number {
  const doc = before.documents.get(where.uri);
  return doc === undefined ? where.start.line : markOf(doc, decodePointer(where.pointer) ?? []).start.line;
}

type Graphs = ReadonlyMap<string, { readonly pack: FormatPack; readonly graph: ApiGraph }>;
const sourceKey = (a: Pick<ApiSpec, "entry" | "files">) => a.files?.join("\n") ?? a.entry ?? "";

async function compare(old: PreparedOld, apis: readonly ApiSpec[], graphs: Graphs, accepted: readonly ChangeWaiver[], configUsed: boolean, today: string): Promise<{ changes: PlainChange[]; notes: string[] }> {
  const changes: PlainChange[] = [];
  const notes: string[] = [];
  const used = new Set<PreparedOld["apis"][number]>();
  if (old.apis.length === 0) return { changes, notes: ["No OpenAPI document or GraphQL schema found in the old version."] };
  for (const api of apis) {
    const now = graphs.get(sourceKey(api));
    if (now === undefined) continue; // not readable: the problems say why
    const candidates = old.apis.filter((o) => o.pack.id === now.pack.id && !used.has(o));
    const match =
      candidates.find((o) => o.entry !== undefined && o.entry === api.entry) ??
      candidates.find((o) => o.id === api.id) ??
      (candidates.length === 1 && apis.length === 1 ? candidates[0] : undefined) ??
      (api.files !== undefined ? candidates[0] : undefined);
    if (match !== undefined) used.add(match);
    const before = match?.graph ?? (api.entry !== undefined ? await old.find(api.entry, now.pack) : undefined);
    if (before === undefined) {
      notes.push(`${api.id} is not in the old version.`);
      continue;
    }
    if (newErrors(before, now.graph)) {
      notes.push(`${api.id} is compared again once its files have no errors: what follows a syntax error can look removed.`);
      continue;
    }
    const result = diffApis(before, now.graph, now.pack, { today, acknowledgements: accepted.filter((w) => w.api === undefined || w.api === api.id) });
    for (const e of result.toolErrors) notes.push(`${api.id}: ${e}`);
    const seen = new Set<string>();
    for (const c of result.changes) {
      const place = placeOf(c, before, now.graph);
      const plain: PlainChange = {
        kind: c.kind,
        class: c.class,
        message: c.message,
        why: c.why,
        ...(c.instead !== undefined ? { instead: c.instead } : {}),
        api: api.id,
        ...(c.usedBy ? { usedBy: describeUses(c.usedBy) } : {}),
        ...(c.acknowledged ? { accepted: c.acknowledged.reason } : {}),
        path: pathOf(place?.uri ?? api.entry ?? api.files?.[0] ?? ""),
        line: place?.start.line ?? 1,
        column: place?.start.column ?? 1,
        endLine: place?.end.line ?? 1,
        ...(c.after === undefined && c.before !== undefined ? { old: { path: pathOf(c.before.uri), line: oldLine(before, c.before) } } : {}),
      };
      // The same change in JSON, XML and form data
      const key = `${c.class} ${c.kind} ${c.message} ${plain.path}:${plain.line}`;
      if (!seen.has(key)) changes.push(plain);
      seen.add(key);
    }
  }
  // With a config, the old files can have specs that it never listed
  if (!configUsed) {
    for (const o of old.apis.filter((x) => !used.has(x))) {
      const uri = o.entry ?? o.graph.roots?.[0]?.uri ?? "";
      for (const c of removedApi(o.id, pathOf(uri), false).changes) changes.push({ kind: c.kind, class: c.class, message: c.message.replace("project", "files"), why: c.why, ...(c.instead !== undefined ? { instead: c.instead } : {}), api: o.id, path: "", line: 1, column: 1, endLine: 1, old: { path: pathOf(uri), line: 1 } });
    }
  }
  const rank = { breaking: 0, risky: 1, safe: 2 };
  return { changes: changes.sort((a, b) => rank[a.class] - rank[b.class]), notes };
}

export async function run(input: RunInput, packs: readonly FormatPack[], toolVersion: string, old?: PreparedOld): Promise<RunOutput> {
  const started = performance.now();
  const { host, memory, fetched } = hostFor(input);

  const notes: string[] = [];
  const configErrors: Problem[] = [];
  const ruleErrors: Problem[] = [];
  const packIds = packs.map((p) => p.id);
  let apis: ApiSpec[] = [];
  let rules: Rule[] = [];
  const overrides = new Map<string, SeveritySetting>();
  let waivers: Waiver[] = [];
  let accepted: ChangeWaiver[] = [];
  let recommended = input.recommended;
  let context = "dev";
  let configUsed = false;

  const configPath = input.url === undefined && input.useConfig ? CONFIG_NAMES.find((n) => input.files[n] !== undefined) : undefined;
  if (input.url !== undefined) {
    apis = [{ id: idForUrl(input.url), entry: input.url }];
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
        accepted = parsed.changes;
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
  let comparison: { changes: PlainChange[]; notes: string[] } | undefined;
  if (configErrors.length === 0 && apis.length > 0) {
    // Keep what the check reads, so that comparing doesn't read it again
    const graphs = new Map<string, { pack: FormatPack; graph: ApiGraph }>();
    const keep = (source: Pick<ApiSpec, "entry" | "files">, pack: FormatPack, graph: ApiGraph) => (graphs.set(sourceKey(source), { pack, graph }), graph);
    const noting = packs.map((pack): FormatPack => ({
      ...pack,
      assemble: async (entry, from) => keep({ entry }, pack, await pack.assemble(entry, from)),
      ...(pack.assembleFiles !== undefined ? { assembleFiles: async (files: readonly string[], from: Host) => keep({ files }, pack, await (pack.assembleFiles as NonNullable<FormatPack["assembleFiles"]>)(files, from)) } : {}),
    }));
    result = await check(apis, { host, packs: old === undefined ? packs : noting, rules, recommended, overrides, waivers, context, root: ROOT, today: input.today });
    if (old !== undefined) comparison = await compare(old, apis, graphs, accepted, configUsed, input.today);
  }

  const fixesOf = (i: Issue) => (i.suppressed === undefined && i.location.uri.startsWith(ROOT) ? fixesFor(i) : []);
  const issues: PlainIssue[] = result.issues.map((i) => ({
    ruleId: i.ruleId,
    severity: i.severity,
    category: i.category,
    message: i.message,
    why: i.why,
    ...(i.howToFix !== undefined ? { howToFix: i.howToFix } : {}),
    docs: i.docs,
    api: i.api,
    path: pathOf(i.location.uri),
    pointer: i.location.pointer,
    line: i.location.range.start.line,
    column: i.location.range.start.column,
    endLine: i.location.range.end.line,
    endColumn: i.location.range.end.column,
    ...(i.suppressed ? { suppressed: { kind: i.suppressed.kind, ...(i.suppressed.reason ? { reason: i.suppressed.reason } : {}) } } : {}),
    ...((titles) => (titles.length > 0 ? { fixes: titles } : {}))(fixesOf(i).map((f) => f.title)),
  }));
  const summaries: ApiSummary[] = result.apis.map((a) => {
    const spec = apis.find((s) => s.id === a.api);
    return {
      id: a.api,
      ...(a.format ? { format: a.format } : {}),
      ...(a.version ? { version: a.version } : {}),
      ...(a.format === "openapi" && a.version ? { upgrades: upgradesFrom(a.version) } : {}),
      ...(spec?.entry ? { entry: pathOf(spec.entry) } : {}),
      toolErrors: a.toolErrors,
    };
  });
  for (const a of result.apis) for (const w of a.waiverProblems ?? []) notes.push(`ignored inline waiver: ${w.message}`);

  const output: RunOutput = {
    apis: summaries,
    issues,
    ...(comparison !== undefined ? { changes: comparison.changes } : {}),
    changeNotes: comparison?.notes ?? [],
    notes,
    configErrors,
    ruleErrors,
    fetched,
    configUsed,
    ms: Math.round(performance.now() - started),
    sarif: formatSarif(result, { toolVersion, root: ROOT }),
    fixable: result.issues.filter((i) => likelyFix(fixesOf(i)) !== undefined).length,
  };
  checked.set(output, result.issues);
  return output;
}

/** Make every fix that is most likely right, also those for problems that come to light on the way. */
export async function fixEverything(input: RunInput, packs: readonly FormatPack[]): Promise<{ files: Record<string, string>; fixed: { path: string; line: number; title: string }[] }> {
  const { files, fixed } = await fixAll(
    hostFor(input).host,
    async (host) => {
      const now = Object.fromEntries(await Promise.all(Object.keys(input.files).map(async (p) => [p, await host.readText(uriOf(p))] as const)));
      return { apis: [], issues: checked.get(await run({ ...input, files: now }, packs, "")) ?? [] };
    },
    (uri) => uri.startsWith(ROOT),
    likelyFix,
  );
  return { files: Object.fromEntries(files.map((f) => [pathOf(f.uri), f.after])), fixed: fixed.map((f) => ({ path: pathOf(f.uri), line: f.line, title: f.title })) };
}

/** Something to look at after an upgrade. */
export interface UpgradeNote {
  readonly text: string;
  readonly places: readonly { readonly path: string; readonly line: number }[];
}

export interface Upgraded {
  /** All files, also those that stay the same. */
  readonly files: Record<string, string>;
  readonly entry?: string;
  readonly done: readonly { readonly api: string; readonly from: string; readonly to: string }[];
  readonly notes: readonly UpgradeNote[];
  /** Nothing changes for clients. */
  readonly same: boolean;
}

/** Write every OpenAPI description that is older than `to` in that version. */
export async function upgradeEverything(input: RunInput, apis: readonly ApiSummary[], to: string): Promise<Upgraded> {
  const source = hostFor(input);
  const changed = new Map<string, string>(); // APIs can share files
  const host: Host = { readText: async (uri) => changed.get(uri) ?? source.host.readText(uri) };
  const done: { api: string; from: string; to: string }[] = [];
  const found = new Map<string, UpgradeNote["places"][number][]>();
  const note = (text: string, places: readonly { uri: string; line: number }[]) => found.set(text, [...(found.get(text) ?? []), ...places.map((p) => ({ path: nameIn(p.uri), line: p.line }))]);
  let same = true;

  // Fetched files become files of their own, named as they are next to each other
  let base = ROOT;
  const nameIn = (uri: string) => (uri.startsWith(base) ? decodeURIComponent(uri.slice(base.length).replace(/[?#].*$/, "")) : pathOf(uri));
  if (input.url !== undefined) {
    for (const a of apis) if (a.entry !== undefined) await openapiPack.assemble(a.entry, host);
    const folders = Object.keys(source.fetched).map((u) => u.replace(/[?#].*$/, "").replace(/[^/]*$/, ""));
    base = folders.reduce((x, y) => {
      while (!y.startsWith(x)) x = x.replace(/[^/]*\/$/, "");
      return x;
    }, folders[0] ?? ROOT);
  }

  for (const a of apis) {
    if (a.entry === undefined || !a.upgrades?.includes(to)) continue;
    const plan = await planUpgrade(input.url !== undefined ? a.entry : uriOf(a.entry), host, to);
    if ("reason" in plan) throw new Error(`${a.id} ${plan.reason.replace(" (apiward check shows where)", "")}`);
    for (const f of plan.upgrade.files) {
      changed.set(f.uri, f.after);
      if (!f.kept) note("The comments could not be kept", [{ uri: f.uri, line: 1 }]);
    }
    done.push({ api: a.id, from: plan.from, to: plan.to });
    for (const r of plan.upgrade.remarks) note(r.text, r.places);
    for (const i of plan.newErrors) note(`OpenAPI ${to} is stricter: ${i.message}`, [{ uri: i.location.uri, line: i.location.range.start.line }]);
    for (const c of plan.diff.changes) {
      if (c.class === "safe") continue;
      same = false;
      note(`This changes for clients: ${c.message}`, c.after === undefined ? [] : [{ uri: c.after.uri, line: c.after.start.line }]);
    }
  }
  const all = [...source.memory, ...Object.entries(source.fetched)];
  const files = Object.fromEntries(all.map(([uri, text]) => [nameIn(uri), changed.get(uri) ?? text]));
  for (const [path, text] of Object.entries(files)) {
    if (!/^\.apiward/.test(path) && !/waivers|baseline/.test(path)) continue;
    const at = text.search(/\b(?:swagger2|oas3\.[01])\//);
    if (at !== -1) note("Rule IDs start with the OpenAPI version. Change the ones in this file to the new version", [{ uri: uriOf(path), line: text.slice(0, at).split("\n").length }]);
  }
  const entry = apis.find((a) => a.entry !== undefined && a.upgrades?.includes(to))?.entry;
  return { files, ...(entry !== undefined ? { entry: input.url !== undefined ? nameIn(entry) : entry } : {}), done, notes: [...found].map(([text, places]) => ({ text, places })), same };
}

const checked = new WeakMap<RunOutput, readonly Issue[]>();

export interface FixEdit {
  readonly path: string;
  /** Offsets in the text that was checked. */
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

/** The edit of fix `fix` of `output.issues[issue]`. Worked out when it is asked for, because each one is verified by reading the whole file again. */
export function fixEdit(output: RunOutput, issue: number, fix: number): FixEdit | undefined {
  const found = checked.get(output)?.[issue];
  const chosen = found && fixesFor(found)[fix];
  const edit = chosen && editFor(chosen.doc, chosen.change);
  return chosen && edit && { path: pathOf(chosen.doc.uri), start: edit.start, end: edit.end, text: edit.text };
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

function idForUrl(url: string): string {
  // Branch names in raw-file URLs (…/acme/orders/main/openapi.yaml) make poor API names.
  const path = new URL(url).pathname.split("/").filter((seg) => seg !== "" && !/^(main|master|HEAD|refs|heads|raw|blob)$/.test(seg));
  return idFor(path.join("/"));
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
