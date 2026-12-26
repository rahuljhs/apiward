import { CONCEPTS, conceptKey, type ApiGraph, type Concept, type Diagnostic, type FormatPack, type Target, type TypeDef, type VersionProblem } from "./format.ts";
import { HostError, type Host } from "./host.ts";
import { setFixes, type Fix } from "./fix.ts";
import { compareIssues, fingerprint, SEVERITY_ORDER, type Category, type Issue, type Severity } from "./issue.ts";
import { decodePointer, encodePointer, getEntry, positionAt, type ArrayNode, type Document, type ObjectNode, type Node, type PointerSegment } from "./model.ts";
import { applyBaseline, applyWaivers, inlineWaivers, versionless, type Baseline, type BaselineEntry, type Waiver, type WaiverProblem } from "./project/suppress.ts";
import { toolsLimit } from "./tools-limit.ts";
import { hiddenNames } from "./secrets/scan.ts";
import { Tracer, withoutNames } from "./trace.ts";
import { severityFor, type Ancestor, type SeveritySetting, type Rule, type RuleContext, type RuleVisitors, type Visit } from "./rules.ts";

export interface ApiSpec {
  readonly id: string;
  /** URI of the entry file, e.g. file:///repo/specs/orders.json (entry-plus-references formats). */
  readonly entry?: string;
  /** URIs of every file of a file-set API (GraphQL); used instead of `entry`. */
  readonly files?: readonly string[];
  /** URIs of files that are deployed with the API and that some rules read too (`readsCompanions`), such as Kong's plugins. Needs `entry`. */
  readonly companions?: readonly string[];
  /** Format pack ID; auto-detected when omitted. */
  readonly format?: string;
  /** Per-API severity overrides (FR-RU-4), on top of CheckOptions.overrides. */
  readonly overrides?: ReadonlyMap<string, SeveritySetting>;
  /** Per-API extra rules, on top of CheckOptions.rules. */
  readonly rules?: readonly Rule[];
  /** The most characters that it can have as tools of an AI agent (`tools.maxCharacters`). */
  readonly maxToolCharacters?: number;
  /** Known violations that don't fail the run (FR-BL-2). */
  readonly baseline?: Baseline;
}

export interface CheckOptions {
  readonly host: Host;
  readonly packs: readonly FormatPack[];
  /** Severity context (FR-RU-5); default "dev". */
  readonly context?: string;
  /** Extra rules on top of the packs' compliance rules. */
  readonly rules?: readonly Rule[];
  /** Also run each pack's `apiward:recommended` rules (FR-CP-1). Default false. */
  readonly recommended?: boolean;
  /** Also run these optional built-in packs, such as "kong" for `apiward:kong`. */
  readonly optional?: readonly string[];
  /** Project root URI; fingerprints use paths relative to it so they are portable. */
  readonly root?: string;
  /** Severity overrides by rule ID; locked rules can't be turned off (FR-SC-5). */
  readonly overrides?: ReadonlyMap<string, SeveritySetting>;
  /** Waivers from the waivers file; inline `x-apiward-waive` entries are always read. */
  readonly waivers?: readonly Waiver[];
  /** Today's date as YYYY-MM-DD (from the host clock), for waiver expiry. */
  readonly today?: string;
  /** Also say how each issue is reached: from which operations, and through which references. */
  readonly trace?: boolean;
}

export interface ApiResult {
  readonly api: string;
  readonly format?: string;
  readonly version?: string;
  readonly issues: readonly Issue[];
  /** Problems with the tool's input itself (missing file, unknown format): exit code 3. Messages don't repeat the API ID or path. */
  readonly toolErrors: readonly string[];
  readonly stats: { readonly documents: number; readonly nodesVisited: number };
  /** Baseline entries that no longer occur: progress, prunable (FR-BL-2). */
  readonly fixed?: readonly BaselineEntry[];
  /** Waivers past their expiry date that matched an issue (FR-WV-2). */
  readonly expiredWaivers?: readonly Waiver[];
  /** Malformed inline waivers. */
  readonly waiverProblems?: readonly WaiverProblem[];
}

export interface CheckResult {
  readonly apis: readonly ApiResult[];
  readonly issues: readonly Issue[];
}

/** Exit codes (FR-OUT-5): 0 ok, 1 rule violations, 3 tool or config error. (2 = breaking changes, later.) */
export function exitCode(result: CheckResult): 0 | 1 | 3 {
  if (result.apis.some((a) => a.toolErrors.length > 0)) return 3;
  if (result.issues.some((i) => i.severity === "error" && i.suppressed === undefined)) return 1;
  return 0;
}

export async function check(apis: readonly ApiSpec[], options: CheckOptions): Promise<CheckResult> {
  const host = cachingHost(options.host);
  const results: ApiResult[] = [];
  for (const api of apis) results.push(await checkApi(api, { ...options, host }));
  const issues = results.flatMap((r) => r.issues).sort(compareIssues);
  return { apis: results, issues };
}

/** Puts the results of several checks together, with the APIs in the given order. */
export function mergeResults(results: readonly CheckResult[], order: readonly string[]): CheckResult {
  const [only] = results;
  if (results.length === 1 && only !== undefined) return only;
  const apis = results.flatMap((r) => r.apis).sort((a, b) => order.indexOf(a.api) - order.indexOf(b.api));
  return { apis, issues: apis.flatMap((a) => a.issues).sort(compareIssues) };
}

/** A description that was read, so that its rules can run. */
interface Opened {
  readonly pack: FormatPack;
  readonly version: string;
  readonly graph: ApiGraph;
  readonly entry: Document;
  readonly reporter: Reporter;
}

/** What `check` does before any rule runs. If none can run, the result says why. */
async function openApi(api: ApiSpec, options: CheckOptions): Promise<Opened | { readonly stopped: ApiResult }> {
  const stop = (stopped: ApiResult) => ({ stopped });
  const empty = { documents: 0, nodesVisited: 0 };

  const first = api.files !== undefined ? api.files[0] : api.entry;
  if (first === undefined) {
    return stop({ api: api.id, issues: [], toolErrors: [api.files ? "no files matched" : "no entry file given"], stats: empty });
  }
  let text: string;
  try {
    text = await options.host.readText(first);
  } catch (err) {
    const reason = err instanceof HostError && err.code === "not-found" ? `file not found: ${first}` : String(err);
    return stop({ api: api.id, issues: [], toolErrors: [api.files || !reason.includes(": ") ? reason : reason.slice(0, reason.indexOf(": "))], stats: empty });
  }

  const pack = pickPack(api, first, text, options.packs);
  if (pack === undefined) {
    const known = options.packs.map((p) => p.id).join(", ");
    return stop({
      api: api.id,
      issues: [],
      toolErrors: [`not a recognized API description (supported formats: ${known})`],
      stats: empty,
    });
  }

  if (api.files !== undefined && pack.assembleFiles === undefined) {
    return stop({ api: api.id, issues: [], toolErrors: [`${pack.id} APIs need an entry file, not a file list`], stats: empty });
  }
  const assembled =
    api.files !== undefined && pack.assembleFiles !== undefined
      ? await pack.assembleFiles(api.files, options.host)
      : await pack.assemble(first, options.host);
  const reporter = new Reporter(api.id, pack.id, options.root);
  const companions: Document[] = [];
  let unreadable = false;
  for (const uri of new Set(api.companions)) {
    let text: string;
    try {
      text = await options.host.readText(uri);
    } catch (err) {
      return stop({ api: api.id, format: pack.id, issues: [], toolErrors: [err instanceof HostError && err.code === "not-found" ? `file not found: ${uri}` : `${uri} can't be read`], stats: empty });
    }
    const { doc, diagnostics } = pack.parse(text, uri);
    for (const d of diagnostics) reporter.diagnostic(d, doc, text);
    if (doc === undefined) unreadable = true;
    else companions.push(doc);
  }
  const graph: ApiGraph = companions.length > 0 ? { ...assembled, companions } : assembled;
  for (const d of graph.diagnostics) {
    // A file with a syntax error has no document, but its text is needed to say where the error is
    const text = graph.documents.has(d.uri) ? undefined : await options.host.readText(d.uri).catch(() => "");
    reporter.diagnostic(d, graph.documents.get(d.uri), text);
  }

  const base = { api: api.id, format: pack.id, toolErrors: [] as string[] };
  // File-set formats have no meaningful entry; the first file anchors whole-API reports (ADR 0009).
  const entry = graph.entry ?? graph.roots?.[0];
  if (entry === undefined) {
    return stop({ ...base, issues: reporter.issues(), stats: { documents: graph.documents.size, nodesVisited: 0 } });
  }
  const version = pack.version(graph);
  if (version === undefined) {
    if (graph.diagnostics.length === 0) {
      reporter.diagnostic(
        {
          ruleId: "apiward/version-missing",
          uri: entry.uri,
          message: `Could not determine the ${pack.id} version of this document`,
        },
        entry,
      );
    }
    return stop({ ...base, issues: reporter.issues(), stats: { documents: graph.documents.size, nodesVisited: 0 } });
  }
  if (!pack.supports(version)) {
    const ruleId = "apiward/unsupported-version";
    const wrong = pack.misspelledVersion?.(graph, version);
    if (wrong !== undefined) reporter.version(ruleId, wrong, entry);
    else reporter.diagnostic({ ruleId, uri: entry.uri, message: `${pack.id} ${version} is not supported yet` }, entry);
    return stop({ ...base, version, issues: reporter.issues(), stats: { documents: graph.documents.size, nodesVisited: 0 } });
  }

  // Without what is in the file, the rules that need it would report what isn't wrong
  if (unreadable) return stop({ ...base, version, issues: reporter.issues(), stats: { documents: graph.documents.size, nodesVisited: 0 } });

  return { pack, version, graph, entry, reporter };
}

/** Where a rule comes from: the specification, a built-in pack such as "recommended", `tools.maxCharacters`, or rules of the project or of this API. */
export type RuleOrigin = { readonly kind: "specification" | "tools-limit" | "project" | "api" } | { readonly kind: "built-in"; readonly pack: string };

/** What becomes of a rule for one API. */
export interface PlannedRule {
  readonly rule: Rule;
  readonly origin: RuleOrigin;
  /** Set if it is for another format, or another version of it: then it doesn't run. */
  readonly notFor?: "format" | "version";
  /** In the context of the run. "off": it doesn't run. */
  readonly severity: Severity | "off";
  /** What `severity` is taken from. */
  readonly setting: SeveritySetting;
  /** Whose setting it is: the rule's own, that of the project (`CheckOptions.overrides`), or that of the API. */
  readonly setBy: "rule" | "project" | "api";
  /** It was turned off, and can't be. */
  readonly keptOn?: true;
}

/** Every rule that is in use for an API, in the order in which they run. `checkApi` runs exactly what this says. */
function planRules(pack: FormatPack, version: string, api: ApiSpec, options: CheckOptions): PlannedRule[] {
  const context = options.context ?? "dev";
  const from = (origin: RuleOrigin, rules: readonly Rule[] | undefined) => (rules ?? []).map((rule) => ({ origin, rule }));
  return [
    ...from({ kind: "specification" }, pack.compliance(version)),
    ...(options.recommended === true ? from({ kind: "built-in", pack: "recommended" }, pack.recommended?.(version)) : []),
    ...[...new Set(options.optional ?? [])].flatMap((name) => from({ kind: "built-in", pack: name }, pack.optional?.[name]?.(version))),
    ...(api.maxToolCharacters !== undefined && pack.tools !== undefined ? from({ kind: "tools-limit" }, [toolsLimit(api.maxToolCharacters, pack.tools)]) : []),
    ...from({ kind: "project" }, options.rules),
    ...from({ kind: "api" }, api.rules),
  ].map(({ rule, origin }): PlannedRule => {
    const { id, formats, versions, locked } = rule.meta;
    const notFor = formats !== undefined && !formats.includes(pack.id) ? "format" : versions !== undefined && !versions.some((v) => version === v || version.startsWith(`${v}.`)) ? "version" : undefined;
    // The last one that sets it wins
    const own = api.overrides?.get(id);
    const project = options.overrides?.get(id);
    const setBy = own !== undefined ? "api" : project !== undefined ? "project" : "rule";
    const setting = own ?? project ?? rule.meta.severity;
    const wanted = severityFor(setting, context);
    const keptOn = wanted === "off" && locked === true; // locked rules can't be turned off (FR-SC-5)
    return { rule, origin, setBy, setting, severity: keptOn ? "error" : wanted, ...(keptOn ? { keptOn } : {}), ...(notFor !== undefined ? { notFor } : {}) };
  });
}

export interface ApiPlan {
  readonly api: string;
  readonly format?: string;
  readonly version?: string;
  /** Undefined if no rule can run, and `stopped` says why. */
  readonly rules?: readonly PlannedRule[];
  /** What `check` reports instead of running rules. */
  readonly stopped?: ApiResult;
}

/** Which rules `checkApi` runs with the same arguments, and how severe each is, without running them. */
export async function planApi(api: ApiSpec, options: CheckOptions): Promise<ApiPlan> {
  const opened = await openApi(api, options);
  if ("stopped" in opened) {
    const { format, version } = opened.stopped;
    return { api: api.id, ...(format !== undefined ? { format } : {}), ...(version !== undefined ? { version } : {}), stopped: opened.stopped };
  }
  const { pack, version } = opened;
  return { api: api.id, format: pack.id, version, rules: planRules(pack, version, api, options) };
}

/**
 * Whether a rule that runs for the API looks at its `companions`. What `planApi` says, for each of `versions`; only if
 * it depends on the version, the API is read. True if that can't be told, such as for an API without a file.
 */
export async function readsCompanions(api: ApiSpec, options: CheckOptions, versions: readonly string[]): Promise<boolean> {
  const isRead = (rules: readonly PlannedRule[]) => rules.some((r) => r.rule.readsCompanions === true && r.notFor === undefined && r.severity !== "off");
  // Only formats with an entry file have companions
  const pack = options.packs.find((p) => (api.format !== undefined ? p.id === api.format : p.assembleFiles === undefined));
  const found = new Set(versions.filter((v) => pack?.supports(v)).map((v) => isRead(planRules(pack as FormatPack, v, api, options))));
  if (found.size < 2 || api.entry === undefined) return found.has(true);
  const { companions: _notNeeded, ...alone } = api;
  const { rules } = await planApi(alone, options);
  return rules === undefined || isRead(rules);
}

export async function checkApi(api: ApiSpec, options: CheckOptions): Promise<ApiResult> {
  const opened = await openApi(api, options);
  if ("stopped" in opened) return opened.stopped;
  const { pack, version, graph, entry, reporter } = opened;
  const base = { api: api.id, format: pack.id, toolErrors: [] as string[] };
  const rules = planRules(pack, version, api, options).flatMap(({ rule, severity, notFor }) => (notFor !== undefined || severity === "off" ? [] : [{ rule, severity }]));
  const walked = walk(graph, entry, pack, version, rules, options.context ?? "dev", reporter, { id: api.id, format: pack.id, version });
  await Promise.all(walked.asyncEnds.map((f) => f()));
  const nodesVisited = walked.count;

  // Waivers first (explicit decisions), then the baseline (FR-WV-1, FR-BL-2).
  const nameOf = versionless(pack.versionNamespaces);
  const inline = inlineWaivers(graph.documents.values(), api.id);
  // The project's own first: they count where one in the description does not (a gate's mandatory rules)
  const waivers = [...(options.waivers ?? []), ...inline.waivers];
  let issues = reporter.issues();
  let expiredWaivers: Waiver[] = [];
  if (waivers.length > 0) {
    const w = applyWaivers(issues, waivers, options.today ?? "0000-00-00", nameOf, { root: options.root, companions: new Set(api.companions) });
    issues = w.issues;
    expiredWaivers = w.expired;
  }
  let fixed: BaselineEntry[] | undefined;
  if (api.baseline !== undefined) {
    const b = applyBaseline(issues, api.baseline, nameOf);
    issues = b.issues;
    fixed = b.fixed;
  }
  if (options.trace === true && issues.length > 0) issues = withTraces(issues, graph, pack, version);
  return {
    ...base,
    version,
    issues,
    stats: { documents: graph.documents.size, nodesVisited },
    ...(fixed !== undefined ? { fixed } : {}),
    ...(expiredWaivers.length > 0 ? { expiredWaivers } : {}),
    ...(inline.problems.length > 0 ? { waiverProblems: inline.problems } : {}),
  };
}

/** The worst issues first: they keep their traces if all together are too large. */
function withTraces(issues: readonly Issue[], graph: ApiGraph, pack: FormatPack, version: string): Issue[] {
  const tracer = Tracer.for(graph, pack, version, (doc) => doc.uri);
  if (tracer === undefined) return [...issues];
  const isSecret = hiddenNames(graph);
  const traced = new Map<Issue, Issue>();
  for (const issue of issues.toSorted((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity])) {
    const doc = graph.documents.get(issue.location.uri);
    const trace = doc && tracer.trace({ doc, pointer: decodePointer(issue.location.pointer) ?? [] });
    if (trace !== undefined) traced.set(issue, { ...issue, trace: isSecret === undefined ? trace : withoutNames(trace, isSecret) });
  }
  return issues.map((i) => traced.get(i) ?? i);
}

function pickPack(api: ApiSpec, uri: string, text: string, packs: readonly FormatPack[]): FormatPack | undefined {
  if (api.format !== undefined) return packs.find((p) => p.id === api.format);
  let best: FormatPack | undefined;
  let bestScore = 0.5; // require reasonable confidence
  for (const p of packs) {
    const score = p.detect(uri, text);
    if (score > bestScore) {
      best = p;
      bestScore = score;
    }
  }
  return best;
}

// ---------------------------------------------------------------------------
// Single-pass typed walk (ADR 0005)

interface ActiveRule {
  readonly rule: Rule;
  readonly severity: Severity;
  readonly visitors: RuleVisitors;
}

interface Above extends Ancestor {
  readonly above: Above | undefined;
}

/** A node whose children are being visited, or the pointer to go back to after a reference. */
type Frame =
  | { readonly doc: Document; readonly node: ObjectNode | ArrayNode; readonly type: string; readonly def: TypeDef; readonly above: Above | undefined; next: number; inside?: boolean }
  | { readonly pointer: PointerSegment[] }
  /** The target of a reference beside the rest of a node, which comes first. */
  | { readonly target: Target; readonly type: string; readonly via: readonly Concept[] | undefined; readonly above: Above | undefined };

/** Few rules look at the ancestors, and after a chain of references there are many: they are listed when asked for. */
class WalkVisit implements Visit {
  readonly doc: Document;
  readonly node: Node;
  readonly type: string;
  readonly pointer: readonly PointerSegment[];
  declare readonly concept?: Concept;
  readonly #above: Above | undefined;
  #ancestors: Visit["ancestors"] | undefined;

  constructor(doc: Document, node: Node, type: string, pointer: readonly PointerSegment[], above: Above | undefined, concept: Concept | undefined) {
    this.doc = doc;
    this.node = node;
    this.type = type;
    this.pointer = pointer;
    this.#above = above;
    if (concept !== undefined) this.concept = concept;
  }

  get parent(): Ancestor | undefined {
    return this.#above;
  }

  get ancestors(): Visit["ancestors"] {
    if (this.#ancestors === undefined) {
      const list: Ancestor[] = [];
      for (let a = this.#above; a !== undefined; a = a.above) list.push(a);
      this.#ancestors = list.reverse();
    }
    return this.#ancestors;
  }
}

function walk(
  graph: ApiGraph,
  entry: Document,
  pack: FormatPack,
  version: string,
  rules: readonly { readonly rule: Rule; readonly severity: Severity }[],
  context: string,
  reporter: Reporter,
  api: RuleContext["api"],
): { count: number; asyncEnds: (() => Promise<void>)[] } {
  const tree = pack.types(version);
  const active: ActiveRule[] = [];
  for (const { rule, severity } of rules) {
    const ctx = contextFor(rule, severity, { api, context, graph, pack, reporter });
    active.push({ rule, severity, visitors: guardVisitors(rule, ctx, entry, reporter) });
  }

  const byType = new Map<string, { visitor: (n: Node, v: Visit) => void }[]>();
  const refListeners: NonNullable<RuleVisitors["reference"]>[] = [];
  for (const a of active) {
    for (const [type, fn] of Object.entries(a.visitors.visit)) {
      let list = byType.get(type);
      if (list === undefined) byType.set(type, (list = []));
      list.push({ visitor: fn as (n: Node, v: Visit) => void });
    }
    if (a.visitors.reference) refListeners.push(a.visitors.reference);
  }
  // Shared-concept visitors (`concept:Field`); concept dispatch is skipped entirely when none exist.
  const conceptListeners = new Map<Concept, { visitor: (n: Node, v: Visit) => void }[]>();
  for (const c of CONCEPTS) {
    const list = byType.get(conceptKey(c));
    if (list !== undefined) conceptListeners.set(c, list);
  }
  const wantsConcepts = conceptListeners.size > 0;
  const conceptSeen = new WeakMap<Node, Set<Concept>>();

  const seen = new WeakMap<Node, Set<string>>();
  let pointer: PointerSegment[] = [];
  let above: Above | undefined;
  const frames: Frame[] = [];
  let count = 0;

  /** Each concept fires once per node, however many routes reach it. */
  const dispatchConcepts = (doc: Document, node: Node, type: string, concepts: readonly Concept[] | undefined) => {
    if (concepts === undefined) return;
    for (const c of concepts) {
      const listeners = conceptListeners.get(c);
      if (listeners === undefined) continue;
      let done = conceptSeen.get(node);
      if (done === undefined) conceptSeen.set(node, (done = new Set()));
      if (done.has(c)) continue;
      done.add(c);
      const v = makeVisit(doc, node, type, c);
      for (const l of listeners) l.visitor(node, v);
    }
  };

  /**
   * Everything about one node except its children, which go on the list. Where it refers to another node, that one
   * comes next. No calls for either: a chain of references can be longer than the stack.
   */
  const enter = (doc: Document, node: Node, declared: string, via: readonly Concept[] | undefined): Target | undefined => {
    // Discriminated types (ADR 0009): the node's own key picks the type.
    let type = declared;
    let def = tree.types[type];
    if (def?.select !== undefined) {
      const sel = def.select;
      const k = sel.key === undefined ? node : node.kind === "object" ? getEntry(node, sel.key)?.value : undefined;
      const picked = k?.kind === "scalar" && k.value !== null ? sel.types[String(k.value)] : undefined;
      if (picked !== undefined) {
        type = picked;
        def = tree.types[type];
      }
    }

    // Each (node, type) pair is visited once: stops $ref cycles and repeat work.
    let types = seen.get(node);
    if (types === undefined) seen.set(node, (types = new Set()));
    if (types.has(type)) {
      // Reached again by another route that adds concepts (a component schema used as a property).
      if (wantsConcepts && via !== undefined && pack.refOf(node) === undefined) dispatchConcepts(doc, node, type, via);
      return undefined;
    }
    types.add(type);

    const refer = (ref: string, key?: string): Target | undefined => {
      const target = graph.resolve(doc, ref, node);
      if (refListeners.length > 0) {
        const v = makeVisit(doc, node, type);
        for (const l of refListeners) l(node, ref, v, target, key);
      }
      return target;
    };
    const beside = pack.refBeside?.(node, type, version);
    if (beside !== undefined) {
      const target = refer(beside.ref, beside.key);
      if (target !== undefined) frames.push({ target, type: declared, via, above });
    }
    const ref = pack.refOf(node);
    if (ref !== undefined) return refer(ref);
    count++;

    const listeners = byType.get(type);
    if (listeners !== undefined) {
      const v = makeVisit(doc, node, type);
      for (const l of listeners) l.visitor(node, v);
    }
    if (wantsConcepts) {
      dispatchConcepts(doc, node, type, def?.concepts);
      dispatchConcepts(doc, node, type, via);
    }

    if (def !== undefined && (node.kind === "object" || (node.kind === "array" && def.items !== undefined))) frames.push({ doc, node, type, def, next: 0, above });
    return undefined;
  };

  const visitNode = (doc: Document, node: Node, declared: string, via: readonly Concept[] | undefined): void => {
    for (let target = enter(doc, node, declared, via); target !== undefined; target = enter(target.doc, target.node, declared, via)) {
      frames.push({ pointer });
      pointer = [...target.pointer];
    }
  };

  const visitAll = (root: Document): void => {
    visitNode(root, root.root, tree.root, undefined);
    for (let f = frames.at(-1); f !== undefined; f = frames.at(-1)) {
      if ("pointer" in f) {
        pointer = f.pointer;
        frames.pop();
        continue;
      }
      if ("target" in f) {
        frames.pop();
        frames.push({ pointer });
        pointer = [...f.target.pointer];
        above = f.above;
        visitNode(f.target.doc, f.target.node, f.type, f.via);
        continue;
      }
      const { doc, node, type, def } = f;
      if (f.inside) {
        pointer.pop();
        f.inside = false;
      }
      let key: PointerSegment;
      let child: Node;
      let childType: string | undefined;
      let concepts = def.childConcepts;
      if (node.kind === "object") {
        const entry = node.entries[f.next++];
        if (entry === undefined) {
          frames.pop();
          continue;
        }
        key = entry.key;
        child = entry.value;
        const own = def.properties?.[entry.key];
        if (own !== undefined) {
          childType = own;
          concepts = undefined;
        } else if (def.keyPattern === undefined || def.keyPattern.test(entry.key)) childType = def.additionalProperties;
      } else {
        const item = node.items[f.next];
        if (item === undefined) {
          frames.pop();
          continue;
        }
        key = f.next++;
        child = item;
        childType = def.items;
      }
      if (childType === undefined) continue;
      pointer.push(key);
      f.inside = true;
      above = { type, node, key, above: f.above };
      visitNode(doc, child, childType, concepts);
    }
    above = undefined;
  };

  const makeVisit = (doc: Document, node: Node, type: string, concept?: Concept): Visit => new WalkVisit(doc, node, type, pointer.slice(), above, concept);

  for (const root of graph.roots ?? [entry]) visitAll(root);

  // Concepts the type tree can't express (they depend on names): computed by the pack.
  if (wantsConcepts && pack.concepts !== undefined) {
    for (const c of pack.concepts(graph, version)) {
      const listeners = conceptListeners.get(c.concept);
      if (listeners === undefined) continue;
      let done = conceptSeen.get(c.node);
      if (done === undefined) conceptSeen.set(c.node, (done = new Set()));
      if (done.has(c.concept)) continue;
      done.add(c.concept);
      const v: Visit = { doc: c.doc, node: c.node, type: c.type ?? c.concept, pointer: c.pointer, ancestors: [], concept: c.concept };
      for (const l of listeners) l.visitor(c.node, v);
    }
  }
  for (const a of active) a.visitors.end?.();
  const asyncEnds = active.flatMap((a) => (a.visitors.endAsync ? [a.visitors.endAsync] : []));
  return { count, asyncEnds };
}

/**
 * What a rule can use. In a function of its own, as the fixes of an issue keep it: from within the walk, it would keep
 * all rules and everything that they and the walk remember, for as long as somebody has the issue.
 */
function contextFor(rule: Rule, severity: Severity, { api, context, graph, pack, reporter }: Pick<RuleContext, "api" | "context" | "graph"> & { readonly pack: FormatPack; readonly reporter: Reporter }): RuleContext {
  return {
    api,
    context,
    graph,
    report: (visit, r) => {
      const node = r.node ?? visit.node;
      const pointer = r.path ? [...visit.pointer, ...r.path] : visit.pointer;
      reporter.rule(rule, severity, visit.doc, pointer, node, r.message, r.onKey, r.fixes);
    },
    reportAt: (doc, pointer, node, message, keyOf, fixes, detail) => reporter.rule(rule, severity, doc, pointer, node, message, keyOf, fixes, detail),
    resolve: (doc, node) => {
      const ref = pack.refOf(node);
      return ref === undefined ? undefined : graph.resolve(doc, ref, node);
    },
    resolveName: (name) => pack.resolveName?.(graph, name),
  };
}

/** A crashing rule becomes an issue instead of aborting the run. */
function guardVisitors(rule: Rule, ctx: RuleContext, entry: Document, reporter: Reporter): RuleVisitors {
  const crashed = (err: unknown, doc: Document, pointer: readonly PointerSegment[], node: Node) =>
    reporter.crash(rule, doc, pointer, node, err);
  let visitors: RuleVisitors;
  try {
    visitors = rule.create(ctx);
  } catch (err) {
    reporter.crash(rule, entry, [], entry.root, err);
    return { visit: {} };
  }
  const visit: Record<string, (n: Node, v: Visit) => void> = {};
  for (const [type, fn] of Object.entries(visitors.visit)) {
    visit[type] = (n, v) => {
      try {
        fn(n, v);
      } catch (err) {
        crashed(err, v.doc, v.pointer, n);
      }
    };
  }
  const ref = visitors.reference;
  const end = visitors.end;
  const endAsync = visitors.endAsync;
  return {
    visit,
    ...(ref && {
      reference: (n: Node, r: string, v: Visit, t: Target | undefined, key?: string) => {
        try {
          ref(n, r, v, t, key);
        } catch (err) {
          crashed(err, v.doc, v.pointer, n);
        }
      },
    }),
    ...(end && {
      end: () => {
        try {
          end();
        } catch (err) {
          crashed(err, entry, [], entry.root);
        }
      },
    }),
    ...(endAsync && {
      endAsync: async () => {
        try {
          await endAsync();
        } catch (err) {
          crashed(err, entry, [], entry.root);
        }
      },
    }),
  };
}

// ---------------------------------------------------------------------------
// Turning findings into issues

class Reporter {
  private readonly byFingerprint = new Map<string, Issue>();
  private readonly api: string;
  private readonly format: string;
  private readonly root: string | undefined;
  constructor(api: string, format: string, root: string | undefined) {
    this.api = api;
    this.format = format;
    this.root = root;
  }

  rule(
    rule: Rule,
    severity: Severity,
    doc: Document,
    pointer: readonly PointerSegment[],
    node: Node,
    message: string,
    keyOf?: string,
    fixes?: () => readonly Fix[],
    detail?: string,
  ): void {
    const range = keyOf !== undefined ? (getEntry(node, keyOf)?.keyRange ?? node.range) : node.range;
    this.add({
      ruleId: rule.meta.id,
      severity,
      category: rule.meta.category,
      message,
      why: rule.meta.why,
      ...(rule.meta.howToFix !== undefined && { howToFix: rule.meta.howToFix }),
      docs: rule.meta.docs,
      doc,
      pointer: encodePointer(keyOf !== undefined ? [...pointer, keyOf] : pointer),
      start: range.start,
      end: range.end,
      ...(fixes && { fixes }),
      ...(detail !== undefined && { detail }),
    });
  }

  diagnostic(d: Diagnostic, doc: Document | undefined, text = ""): void {
    this.add({
      ruleId: d.ruleId,
      severity: d.severity ?? "error",
      category: d.ruleId.endsWith("/syntax") ? "syntax" : "compliance",
      message: d.message,
      why: d.why ?? "Tools can't read the contract reliably until this is fixed.",
      ...(HOW_TO_READ[d.ruleId] !== undefined && { howToFix: HOW_TO_READ[d.ruleId] as string }),
      docs: d.docs ?? "",
      doc: doc ?? { uri: d.uri, text, root: { kind: "scalar", value: null, range: { file: d.uri, start: 0, end: 0 } } },
      pointer: "",
      start: d.start ?? 0,
      end: d.end ?? d.start ?? 0,
    });
  }

  version(ruleId: string, p: VersionProblem, doc: Document): void {
    const { start, end } = p.node.range;
    this.add({ ruleId, severity: "error", category: "compliance", message: p.message, why: p.why, howToFix: p.howToFix, docs: p.docs, doc, pointer: "", start, end, fixes: p.fixes });
  }

  crash(rule: Rule, doc: Document, pointer: readonly PointerSegment[], node: Node, err: unknown): void {
    const detail = err instanceof Error ? err.message : String(err);
    this.add({
      ruleId: "apiward/rule-crashed",
      severity: "error",
      category: "governance",
      message: `Rule ${rule.meta.id} crashed: ${detail}`,
      why: "A crashing rule can hide real problems; report this to the rule's author.",
      docs: rule.meta.docs,
      doc,
      pointer: encodePointer(pointer),
      start: node.range.start,
      end: node.range.end,
    });
  }

  issues(): Issue[] {
    return [...this.byFingerprint.values()].sort(compareIssues);
  }

  private add(f: {
    ruleId: string;
    severity: Severity;
    category: Category;
    message: string;
    why: string;
    howToFix?: string;
    docs: string;
    doc: Document;
    pointer: string;
    start: number;
    end: number;
    fixes?: () => readonly Fix[];
    detail?: string;
  }): void {
    const relative = this.root !== undefined && f.doc.uri.startsWith(this.root) ? f.doc.uri.slice(this.root.length) : f.doc.uri;
    const fp = fingerprint([f.ruleId, this.api, relative, f.pointer, f.message]);
    if (this.byFingerprint.has(fp)) return;
    const issue: Issue = {
      ruleId: f.ruleId,
      severity: f.severity,
      category: f.category,
      message: f.message + (f.detail ?? ""),
      why: f.why,
      ...(f.howToFix !== undefined && { howToFix: f.howToFix }),
      docs: f.docs,
      api: this.api,
      format: this.format,
      location: {
        uri: f.doc.uri,
        pointer: f.pointer,
        range: { start: positionAt(f.doc, f.start), end: positionAt(f.doc, f.end) },
      },
      fingerprint: fp,
    };
    if (f.fixes !== undefined) setFixes(issue.location, f.fixes);
    this.byFingerprint.set(fp, issue);
  }
}

const SYNTAX = "Correct the text here. The cause is often just before this place: the indentation, or a missing quote, comma or bracket.";

/** How to fix problems that are found while files are read, before any rule runs. */
const HOW_TO_READ: Readonly<Record<string, string>> = {
  "yaml/syntax": SYNTAX,
  "yaml/under-indented": "Indent the line more than the line where the string or the collection begins.",
  "json/syntax": SYNTAX,
  "graphql/syntax": SYNTAX,
  "yaml/duplicate-key": "Remove one of the two, or merge what is in them. Most tools use only the last one.",
  "json/duplicate-key": "Remove one of the two, or merge what is in them. Most tools use only the last one.",
  "openapi/file-unreadable": "Correct the path in the reference, or add the file.",
  "graphql/file-unreadable": "Correct the path in the configuration, or add the file.",
  "yaml/alias-limit": "Use fewer aliases inside each other, or write the repeated parts as components with `$ref`.",
  "apiward/version-missing": "Add the version at the top, such as `openapi: 3.1.0`.",
  "apiward/unsupported-version": "Change it to a version that Apiward can check, such as 3.1.0.",
  "graphql/executable-definition": "Move queries, mutations and fragments to another file. A schema has only type definitions.",
};

/** Avoid re-reading the same file when detection and assembly both need it. */
function cachingHost(host: Host): Host {
  const cache = new Map<string, Promise<string>>();
  return {
    readText(uri) {
      let p = cache.get(uri);
      if (p === undefined) cache.set(uri, (p = host.readText(uri)));
      return p;
    },
  };
}
