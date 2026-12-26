import { basename, dirname } from "node:path";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { at, check, decodePointer, editFor, fixesFor, get, getEntry, HostError, isString, positionAt, type ApiConfig, type ApiGraph, type ApiSpec, type Change, type CheckOptions, type Document, type FormatPack, type Host, type Issue, type Node, type Place, type Position, type ProjectConfig, type RuleMeta, type Target } from "@apiward/engine";
import { openapiPack } from "@apiward/format-openapi";
import { ConfigProblem, findConfig, readConfig, type ProjectRun } from "../project.ts";
import { builtInRules, host as disk, notesOf, packs, prepare, today, VERSION, withProjectRules, type View } from "../runner.ts";
import { sandboxUnsupported } from "../sandbox/index.ts";
import { baseState, findBase, type Base } from "../base.ts";
import { accepting } from "./accept.ts";
import { Baseline } from "./breaking.ts";
import { readMessages, writeMessage, type Message } from "./rpc.ts";

/**
 * Language server: the same checks as `apiward check`, on the text in the editor.
 *
 * A file that belongs to a project (a folder with `.apiward.yaml`) gets the project's
 * results. Without a project, an OpenAPI file is checked by itself with
 * `apiward:recommended`.
 */

interface LspRange {
  readonly start: { readonly line: number; readonly character: number };
  readonly end: { readonly line: number; readonly character: number };
}

interface Diagnostic {
  readonly range: LspRange;
  readonly severity: 1 | 2 | 3 | 4;
  readonly source: "apiward";
  readonly message: string;
  readonly code?: string;
  readonly codeDescription?: { readonly href: string };
}

type Found = Map<string, Diagnostic[]>;

/** What has to be checked together: a project, or one file. */
interface Unit {
  readonly key: string;
  readonly configPath?: string;
  config?: ProjectConfig;
  views?: View[];
  /** Files each API reads, and what was found in them. */
  readonly apis: Map<string, { readonly reads: Set<string>; readonly found: Found; readonly issues: readonly Issue[] }>;
  /** What breaking changes are measured against. */
  baseline?: Baseline;
  /** Where git's branches were when `baseline` was found. */
  baseState?: string;
  /** APIs that are gone, shown in the configuration. */
  removed?: Found;
  /** Files with diagnostics in the editor now. */
  published: Set<string>;
}

const DEBOUNCE_MS = 200;
const SEVERITY = { error: 1, warn: 2, info: 3, hint: 4 } as const;
const SPEC_FILE = /\.(ya?ml|json|graphqls?|gql)$/i;
/** Rule modules, when the project uses them. */
const RULE_FILE = /\.(ts|js|mts|mjs)$/i;
/** Files that can change a project's setup. Other JSON files only matter when an API reads them. */
const SETUP_FILE = /(\.(ya?ml|graphqls?|gql)|\/apiward\.lock|\/\.apiward\.json|\/\.apiward\/[^/]+(\/[^/]+)*)$/i;

export class Server {
  private readonly send: (m: Message) => void;
  private readonly debounceMs: number;
  /** Open files: normalized URI → text, and the URI the editor uses. */
  private readonly open = new Map<string, { text: string; readonly uri: string }>();
  private readonly units = new Map<string, Unit>();
  /** Units to check: "all" APIs, or those that read one of these files. */
  private readonly dirty = new Map<string, "all" | Set<string>>();
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private trusted = true;
  /** A git revision, "" for the main branch, or "off". */
  private compareWith = "";
  /** The editor can create a file as part of a fix. */
  private canCreate = false;
  /** The changes that a problem in a project is about. */
  private readonly changesOf = new WeakMap<Diagnostic, { readonly api: string; readonly changes: readonly Change[] }>();
  private toldAboutModules = false;
  private canWatch = false;
  private stopped = false;
  askedToStop = false;

  constructor(send: (m: Message) => void, debounceMs = DEBOUNCE_MS) {
    this.send = send;
    this.debounceMs = debounceMs;
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  async handle(m: Message): Promise<void> {
    if (m.method === undefined) return; // a reply to one of our requests
    const isRequest = m.id !== undefined && m.id !== null;
    try {
      const result = await this.dispatch(m.method, (m.params ?? {}) as Record<string, any>);
      if (isRequest) {
        if (result === NOT_FOUND) this.send({ id: m.id as number, error: { code: -32601, message: `unknown method ${m.method}` } });
        else this.send({ id: m.id as number, result: result ?? null });
      }
    } catch (err) {
      if (isRequest) this.send({ id: m.id as number, error: { code: -32603, message: (err as Error).message } });
      else this.log(1, `${m.method}: ${(err as Error).stack ?? String(err)}`);
    }
  }

  private async dispatch(method: string, params: Record<string, any>): Promise<unknown> {
    switch (method) {
      case "initialize": {
        this.trusted = params["initializationOptions"]?.trusted !== false;
        this.compareWith = String(params["initializationOptions"]?.compareWith ?? "").trim();
        const edits = params["capabilities"]?.workspace?.workspaceEdit;
        this.canCreate = edits?.documentChanges === true && edits.resourceOperations?.includes("create") === true;
        this.canWatch = params["capabilities"]?.workspace?.didChangeWatchedFiles?.dynamicRegistration === true;
        return {
          capabilities: { positionEncoding: "utf-16", textDocumentSync: { openClose: true, change: 1, save: true }, definitionProvider: true, hoverProvider: true, codeActionProvider: { codeActionKinds: ["quickfix"] } },
          serverInfo: { name: "apiward", version: VERSION },
        };
      }
      case "initialized":
        if (this.canWatch) {
          const watchers = ["**/*.{yaml,yml,json,graphql,graphqls,gql}", "**/*.{ts,js,mts,mjs}", "**/apiward.lock"].map((globPattern) => ({ globPattern }));
          this.send({ id: "watch", method: "client/registerCapability", params: { registrations: [{ id: "files", method: "workspace/didChangeWatchedFiles", registerOptions: { watchers } }] } });
        }
        return undefined;
      case "shutdown":
        this.askedToStop = true;
        this.stop();
        return null;
      case "textDocument/didOpen": {
        const uri = normalize(params["textDocument"].uri);
        if (uri === undefined || !SPEC_FILE.test(uri)) return undefined;
        this.open.set(uri, { text: params["textDocument"].text, uri: params["textDocument"].uri });
        this.changed(uri);
        return undefined;
      }
      case "textDocument/didChange": {
        const uri = normalize(params["textDocument"].uri);
        const file = uri === undefined ? undefined : this.open.get(uri);
        const text = params["contentChanges"].at(-1)?.text;
        if (uri === undefined || file === undefined || typeof text !== "string") return undefined;
        file.text = text;
        this.changed(uri);
        return undefined;
      }
      case "textDocument/didClose": {
        const uri = normalize(params["textDocument"].uri);
        if (uri === undefined || !this.open.delete(uri)) return undefined;
        const unit = this.unitOf(uri);
        if (unit !== undefined && ![...this.open.keys()].some((u) => this.unitOf(u) === unit)) {
          this.units.delete(unit.key);
          this.dirty.delete(unit.key);
          this.publish(unit, new Map());
        } else this.changed(uri); // unsaved edits are gone
        return undefined;
      }
      case "textDocument/didSave":
        this.fileChanged(normalize(params["textDocument"].uri));
        return undefined;
      case "workspace/didChangeWatchedFiles":
        for (const c of params["changes"]) this.fileChanged(normalize(c.uri));
        return undefined;
      case "textDocument/definition":
        return this.definition(params["textDocument"].uri, params["position"]);
      case "textDocument/hover":
        return this.hover(params["textDocument"].uri, params["position"]);
      case "textDocument/codeAction":
        return this.quickFixes(params["textDocument"].uri, params["range"], params["context"]?.only);
      case "exit":
        return undefined;
      default:
        return method.startsWith("$/") ? undefined : NOT_FOUND;
    }
  }

  private log(type: 1 | 2 | 3 | 4, message: string): void {
    this.send({ method: "window/logMessage", params: { type, message } });
  }

  // -------------------------------------------------------------------------
  // What to check

  private unitOf(uri: string): Unit | undefined {
    const configPath = findConfig(dirname(fileURLToPath(uri)));
    const key = configPath ?? uri;
    let unit = this.units.get(key);
    if (unit === undefined) {
      if (!this.open.has(uri)) return undefined;
      unit = { key, ...(configPath !== undefined ? { configPath } : {}), apis: new Map(), published: new Set() };
      this.units.set(key, unit);
    }
    return unit;
  }

  /** An open file has other text. */
  private changed(uri: string): void {
    const unit = this.unitOf(uri);
    if (unit === undefined) return;
    const known = this.dirty.get(unit.key);
    if (unit.apis.size === 0) this.dirty.set(unit.key, "all");
    else if (known === undefined) this.dirty.set(unit.key, new Set([uri]));
    else if (known !== "all") known.add(uri);
    this.schedule();
  }

  /** A file changed on disk. */
  private fileChanged(uri: string | undefined): void {
    if (uri === undefined || /\/(node_modules|\.git)\//.test(uri)) return;
    const path = fileURLToPath(uri);
    // A new or removed config can move open files to another project
    if (/^\.apiward\.(ya?ml|json)$/.test(basename(path))) {
      for (const unit of this.units.values()) this.publish(unit, new Map());
      this.units.clear();
      this.dirty.clear();
      for (const u of this.open.keys()) this.changed(u);
      return;
    }
    for (const unit of this.units.values()) {
      if ([...unit.apis.values()].some((a) => a.reads.has(uri))) {
        if (this.open.has(uri)) continue; // the editor's text is what counts, and it's checked already
        const known = this.dirty.get(unit.key);
        if (known === undefined) this.dirty.set(unit.key, new Set([uri]));
        else if (known !== "all") known.add(uri);
      } else if (unit.configPath !== undefined && (SETUP_FILE.test(uri) || (RULE_FILE.test(uri) && (unit.views?.some((v) => v.run.modules.some((m) => m.module === uri)) ?? true)))) {
        delete unit.views;
        this.dirty.set(unit.key, "all");
      }
    }
    if (this.dirty.size > 0) this.schedule();
  }

  private schedule(): void {
    if (this.stopped) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.pass(), this.debounceMs);
  }

  private async pass(): Promise<void> {
    if (this.running) return this.schedule();
    this.running = true;
    try {
      const work = [...this.dirty];
      this.dirty.clear();
      for (const [key, what] of work) {
        const unit = this.units.get(key);
        if (unit === undefined) continue;
        try {
          await (unit.configPath === undefined ? this.checkFile(unit) : this.checkProject(unit, what));
        } catch (err) {
          if (err instanceof ConfigProblem) this.showConfigProblem(unit, err);
          else this.log(1, `${key}: ${(err as Error).stack ?? String(err)}`);
        }
      }
    } finally {
      this.running = false;
    }
  }

  /** Files as the editor has them, remembering which were read. */
  private host(reads: Set<string>): Host {
    return {
      readText: async (uri) => {
        reads.add(uri);
        return this.open.get(uri)?.text ?? disk.readText(uri);
      },
    };
  }

  private async checkFile(unit: Unit): Promise<void> {
    const text = this.open.get(unit.key)?.text;
    if (text === undefined || openapiPack.detect(unit.key, text) <= 0.5) return this.publish(unit, new Map());
    const root = pathToFileURL(`${dirname(fileURLToPath(unit.key))}/`).href;
    const id = basename(fileURLToPath(unit.key));
    await this.findBaseline(unit, { uri: unit.key, root, apis: [{ id, entry: unit.key } as ApiConfig] });
    await this.checkApi(unit, { id, entry: unit.key }, { packs, root, today: today(), recommended: true });
    this.publishAll(unit);
  }

  private async checkProject(unit: Unit, what: "all" | Set<string>): Promise<void> {
    if (unit.views === undefined || unit.config === undefined) {
      unit.config = await readConfig(unit.configPath as string);
      unit.views = (await prepare(unit.config, [], { readOnly: true })).map((v) => ({ ...v, run: this.withoutUnsupportedModules(v.run) }));
      for (const n of notesOf(unit.views)) this.log(2, n);
      unit.apis.clear();
      delete unit.baseline;
      delete unit.baseState;
      what = "all";
    }
    const { config, views } = unit;
    if (await this.findBaseline(unit, config)) what = "all";
    for (const { run } of views) await this.checkView(unit, config, run, what);
    this.publishAll(unit);
  }

  private async checkView(unit: Unit, config: ProjectConfig, run: ProjectRun, what: "all" | Set<string>): Promise<void> {
    const apis = run.apis.filter((api) => {
      const reads = unit.apis.get(api.id)?.reads;
      return what === "all" || reads === undefined || [...what].some((u) => reads.has(u));
    });
    if (apis.length === 0) return;
    await withProjectRules(run, async (rules) => {
      for (const api of apis) {
        await this.checkApi(unit, api, { packs, context: config.context, root: config.root, rules, overrides: run.overrides, waivers: run.waivers, today: today(), recommended: run.recommended, optional: run.optional }, config);
        // Let newer edits in between two APIs
        await new Promise((resolve) => setImmediate(resolve));
      }
    });
  }

  private withoutUnsupportedModules(run: ProjectRun): ProjectRun {
    if (run.modules.length === 0) return run;
    const reason = this.trusted ? sandboxUnsupported() : "this folder isn't trusted";
    if (reason === undefined) return run;
    this.log(2, `${run.modules.length} TypeScript or JavaScript rule(s) are skipped in the editor: ${reason}. "apiward check" still runs them on Node 26 or later.`);
    if (this.trusted && !this.toldAboutModules) {
      this.toldAboutModules = true;
      this.send({ method: "window/showMessage", params: { type: 3, message: "Apiward: rules written in TypeScript or JavaScript are skipped in the editor, because they need Node 26 or later. Set apiward.nodePath to use them here." } });
    }
    return { ...run, modules: [] };
  }

  /** True when the base is another commit than last time: a commit, a pull, or another branch. */
  private async findBaseline(unit: Unit, config: Pick<ProjectConfig, "uri" | "root" | "apis">): Promise<boolean> {
    // Git runs programs that a repository's own settings name, so not in a folder that isn't trusted
    if (this.compareWith === "off" || !this.trusted) return false;
    const cwd = dirname(fileURLToPath(config.uri));
    let base: Base | undefined;
    try {
      // Asked before each check, so this must be quick
      const state = await baseState(cwd, this.compareWith);
      if (state !== undefined && state === unit.baseState) return false;
      delete unit.baseState;
      base = await findBase(cwd, this.compareWith);
      if (state !== undefined) unit.baseState = state;
    } catch (err) {
      this.log(2, `git couldn't be asked what to compare with: ${(err as Error).message}`);
      return false; // what was known stays, and the next check asks again
    }
    if (base?.sha === unit.baseline?.base.sha) return false;
    delete unit.baseline;
    delete unit.removed;
    if (base === undefined) return true;
    try {
      unit.baseline = new Baseline(base, config, cwd);
      this.log(3, `Breaking changes are compared with ${base.name} (${base.sha.slice(0, 7)})`);
      if (unit.views !== undefined) {
        const found: Found = (unit.removed = new Map());
        for (const { api, result } of await unit.baseline.removed(today(), unit.views[0]?.run.acceptedChanges ?? [])) {
          for (const change of result?.changes ?? []) if (change.fails) add(found, config.uri, this.changeDiagnostic([change], TOP, base.name, api));
        }
      }
    } catch (err) {
      this.log(2, `Breaking changes aren't shown: ${(err as Error).message}`);
    }
    return true;
  }

  /** Breaking changes are extra: a problem in finding them never hides the other results. */
  private async breakingChanges(unit: Unit, api: ApiSpec, graph: ApiGraph, pack: FormatPack, project: boolean): Promise<Found> {
    const found: Found = new Map();
    const { baseline } = unit;
    if (baseline === undefined) return found;
    try {
      // Changes of one kind at one place, such as twenty removed operations, are one diagnostic
      const groups = new Map<string, { place: Place; changes: Change[] }>();
      for (const { change, place } of await baseline.changes(api.id, graph, pack, today(), unit.views?.[0]?.run.acceptedChanges ?? [])) {
        const key = `${place.uri} ${place.start.line}:${place.start.column} ${change.kind} ${change.fails}`;
        const group = groups.get(key);
        if (group === undefined) groups.set(key, { place, changes: [change] });
        else if (!group.changes.some((c) => c.message === change.message)) group.changes.push(change);
      }
      for (const { place, changes } of groups.values()) add(found, place.uri, this.changeDiagnostic(changes, rangeOf(place.start, place.end), baseline.base.name, project ? api.id : undefined));
    } catch (err) {
      this.log(2, `${api.id}: breaking changes aren't shown: ${(err as Error).message}`);
    }
    return found;
  }

  private changeDiagnostic(changes: readonly Change[], range: LspRange, base: string, api: string | undefined): Diagnostic {
    const d = changeDiagnostic(changes, range, base, api);
    if (api !== undefined && changes[0]?.fails) this.changesOf.set(d, { api, changes });
    return d;
  }

  private async checkApi(unit: Unit, api: ApiSpec, options: Omit<CheckOptions, "host">, config?: ProjectConfig): Promise<void> {
    const reads = new Set<string>();
    // Keep what the check reads, so that comparing doesn't read it again
    let read: { graph: ApiGraph; pack: FormatPack } | undefined;
    const noting = packs.map((pack): FormatPack => {
      const keep = (graph: ApiGraph) => ((read = { graph, pack }), graph);
      const { assembleFiles } = pack;
      return {
        ...pack,
        assemble: async (entry, from) => keep(await pack.assemble(entry, from)),
        ...(assembleFiles !== undefined ? { assembleFiles: async (uris: readonly string[], from: Host) => keep(await assembleFiles.call(pack, uris, from)) } : {}),
      };
    });
    const result = await check([api], { ...options, packs: noting, host: this.host(reads) });
    const found: Found = new Map();
    const issues = result.issues.filter((i) => i.suppressed === undefined);
    for (const issue of issues) add(found, issue.location.uri, diagnosticOf(issue));
    for (const message of result.apis.flatMap((a) => a.toolErrors)) {
      const key = config === undefined ? undefined : getEntry(at(config.doc.root, ["apis"]), api.id)?.keyRange;
      add(found, config?.uri ?? unit.key, { range: config && key ? rangeOf(positionAt(config.doc, key.start), positionAt(config.doc, key.end)) : TOP, severity: 1, source: "apiward", message: `${api.id}: ${message}` });
    }
    for (const { at: place, message } of result.apis.flatMap((a) => a.waiverProblems ?? [])) {
      if (place !== undefined) add(found, place.uri, { range: rangeOf(place.start, { line: place.start.line, column: END }), severity: 2, source: "apiward", message: `ignored waiver: ${message}` });
    }
    if (read !== undefined) {
      for (const [uri, list] of await this.breakingChanges(unit, api, read.graph, read.pack, config !== undefined)) for (const d of list) add(found, uri, d);
    }
    unit.apis.set(api.id, { reads, found, issues });
  }

  // -------------------------------------------------------------------------
  // Results

  private showConfigProblem(unit: Unit, problem: ConfigProblem): void {
    const found: Found = new Map();
    for (const e of problem.errors) {
      const start = e.start ?? { line: 1, column: 1 };
      add(found, e.uri, { range: rangeOf(start, { line: start.line, column: END }), severity: 1, source: "apiward", message: e.message });
    }
    delete unit.views;
    delete unit.baseline;
    delete unit.baseState;
    delete unit.removed;
    unit.apis.clear();
    this.publish(unit, found);
  }

  private publishAll(unit: Unit): void {
    const all: Found = new Map();
    const seen = new Set<string>();
    for (const found of [...[...unit.apis.values()].map((a) => a.found), unit.removed ?? new Map()]) {
      for (const [uri, list] of found) {
        for (const d of list) {
          // Two APIs that share a file find the same things in it
          const id = `${uri} ${d.code} ${d.range.start.line}:${d.range.start.character} ${d.message}`;
          if (seen.has(id)) continue;
          seen.add(id);
          add(all, uri, d);
        }
      }
    }
    this.publish(unit, all);
  }

  private publish(unit: Unit, found: Found): void {
    // Closed, or moved to another project, while it was being checked: only clearing still counts
    if (found.size > 0 && this.units.get(unit.key) !== unit) return;
    const before = unit.published;
    unit.published = new Set(found.keys());
    for (const uri of new Set([...before, ...found.keys()])) {
      this.send({ method: "textDocument/publishDiagnostics", params: { uri: this.open.get(uri)?.uri ?? uri, diagnostics: found.get(uri) ?? [] } });
    }
  }

  // -------------------------------------------------------------------------
  // Go to definition of a $ref

  private async definition(clientUri: string, position: LspPosition): Promise<unknown> {
    const found = await this.refTarget(clientUri, position);
    if (found === undefined) return null;
    const { target } = found;
    const { pointer } = target;
    const key = pointer.length > 0 ? getEntry(at(target.doc.root, pointer.slice(0, -1)), pointer.at(-1) as string)?.keyRange : undefined;
    const range = key ?? { start: target.node.range.start, end: target.node.range.start };
    return { uri: this.clientUri(target.doc.uri), range: rangeOf(positionAt(target.doc, range.start), positionAt(target.doc, range.end)) };
  }

  private async refTarget(clientUri: string, position: LspPosition): Promise<{ ref: string; node: Node; doc: Document; target: Target } | undefined> {
    const doc = this.parsed(clientUri);
    const found = doc === undefined ? undefined : refAt(doc.root, offsetAt(doc.text, position));
    if (doc === undefined || found === undefined) return undefined;
    const graph = await openapiPack.assemble(doc.uri, this.host(new Set()));
    const target = graph.entry === undefined ? undefined : graph.resolve(graph.entry, found.ref, refAt(graph.entry.root, found.node.range.start)?.node);
    return target === undefined ? undefined : { ...found, doc, target };
  }

  private parsed(clientUri: string): Document | undefined {
    const uri = normalize(clientUri);
    const text = uri === undefined ? undefined : this.open.get(uri)?.text;
    return uri === undefined || text === undefined || !/\.(ya?ml|json)$/i.test(uri) ? undefined : openapiPack.parse(text, uri).doc;
  }

  private clientUri(uri: string): string {
    return this.open.get(uri)?.uri ?? uri;
  }

  // -------------------------------------------------------------------------
  // Hover: what a $ref points to, and what a rule named in the project's files means

  private async hover(clientUri: string, position: LspPosition): Promise<unknown> {
    const path = normalize(clientUri);
    if (path !== undefined && /\/\.apiward(\.(ya?ml|json)$|\/)|\/apiward-pack\.yaml$/.test(path)) {
      const doc = this.parsed(clientUri);
      const word = doc && wordAt(doc.root, offsetAt(doc.text, position));
      const rule = word && this.rules.get(word.text);
      if (!rule) return null;
      return { contents: { kind: "markdown", value: describeRule(rule) }, range: rangeOf(positionAt(doc, word.range.start), positionAt(doc, word.range.end)) };
    }
    const found = await this.refTarget(clientUri, position);
    if (found === undefined) return null;
    const { doc, node, ref, target } = found;
    const file = target.doc.uri === doc.uri ? "" : ` in ${basename(fileURLToPath(target.doc.uri))}`;
    const value = `**${escapeMarkdown(pointerOf(ref).at(-1) ?? basename(ref))}**${escapeMarkdown(file)}\n\n${snippet(target)}`;
    return { contents: { kind: "markdown", value }, range: rangeOf(positionAt(doc, node.range.start), positionAt(doc, node.range.end)) };
  }

  private get rules(): Map<string, RuleMeta> {
    return (this.ruleCache ??= builtInRules());
  }
  private ruleCache: Map<string, RuleMeta> | undefined;

  // -------------------------------------------------------------------------
  // Quick fixes

  private async quickFixes(clientUri: string, range: LspRange, only: readonly string[] | undefined): Promise<unknown> {
    const uri = normalize(clientUri);
    const unit = uri === undefined || !this.open.has(uri) ? undefined : this.unitOf(uri);
    if (unit === undefined || (only !== undefined && !only.some((k) => k === "" || k === "quickfix"))) return [];
    const actions: unknown[] = [];
    const seen = new Set<string>();
    for (const { issues } of unit.apis.values()) {
      for (const issue of issues) {
        if (issue.location.uri !== uri) continue;
        const diagnostic = diagnosticOf(issue);
        if (!overlaps(diagnostic.range, range)) continue;
        fixesFor(issue).forEach((fix, i) => {
          // Only for the text it was worked out on; newer text is being checked now
          const open = this.open.get(fix.doc.uri);
          if (open !== undefined && open.text !== fix.doc.text) return;
          const edit = editFor(fix.doc, fix.change);
          const id = edit && `${fix.title} ${fix.doc.uri} ${edit.start} ${edit.text}`;
          if (edit === undefined || id === undefined || seen.has(id)) return;
          seen.add(id);
          const where = rangeOf(positionAt(fix.doc, edit.start), positionAt(fix.doc, edit.end));
          actions.push({
            title: fix.title,
            kind: "quickfix",
            diagnostics: [diagnostic],
            ...(i === 0 && { isPreferred: true }),
            edit: { changes: { [this.clientUri(fix.doc.uri)]: [{ range: where, newText: edit.text }] } },
          });
        });
      }
    }
    actions.push(...(await this.acceptances(unit, uri as string, range)));
    return actions;
  }

  /** Accept a breaking change: an entry in the waivers file, whose reason has to be filled in. */
  private async acceptances(unit: Unit, uri: string, range: LspRange): Promise<unknown[]> {
    const { config } = unit;
    const here = [...[...unit.apis.values()].map((a) => a.found), unit.removed ?? (new Map() as Found)].flatMap((f) => f.get(uri) ?? []);
    const about = here.filter((d) => this.changesOf.has(d) && overlaps(d.range, range));
    if (config === undefined || about.length === 0) return [];
    let text: string | undefined;
    try {
      text = this.open.get(config.waivers)?.text ?? (await disk.readText(config.waivers));
    } catch (err) {
      if (!(err instanceof HostError && err.code === "not-found") || !this.canCreate) return [];
    }
    const target = this.clientUri(config.waivers);
    const name = config.waivers.startsWith(config.root) ? decodeURIComponent(config.waivers.slice(config.root.length)) : basename(fileURLToPath(config.waivers));
    const actions: unknown[] = [];
    const seen = new Set<string>();
    for (const d of about) {
      const { api, changes } = this.changesOf.get(d) as { api: string; changes: readonly Change[] };
      for (const change of changes.slice(0, MAX_LISTED)) {
        const id = `${api} ${change.kind} ${change.subject}`;
        const entry = seen.has(id) ? undefined : accepting(text ?? "", config.waivers, api, change);
        seen.add(id);
        if (entry === undefined) continue;
        const edits = [{ range: rangeOf(entry.at, entry.at), newText: entry.text }];
        actions.push({
          title: changes.length === 1 ? `Accept this breaking change in ${name}` : `Accept in ${name}: ${change.message}`,
          kind: "quickfix",
          diagnostics: [d],
          edit:
            text !== undefined
              ? { changes: { [target]: edits } }
              : { documentChanges: [{ kind: "create", uri: target, options: { ignoreIfExists: true } }, { textDocument: { uri: target, version: null }, edits }] },
          // For our own extension: where to go on typing
          data: { fillIn: { uri: target, position: rangeOf(entry.reason, entry.reason).start } },
        });
      }
    }
    return actions;
  }
}

interface LspPosition { readonly line: number; readonly character: number }

const MAX_SNIPPET_LINES = 25;

/** The definition as written, without its indentation. */
function snippet({ doc, node }: Target): string {
  const lineStart = doc.text.lastIndexOf("\n", node.range.start - 1) + 1;
  const indent = node.range.start - lineStart;
  const lines = (" ".repeat(indent) + doc.text.slice(node.range.start, node.range.end)).split(/\r?\n/);
  const isFlow = /^[{[]/.test(doc.text.slice(node.range.start, node.range.start + 1));
  const margin = isFlow ? (/^ */.exec(lines.at(-1) ?? "")?.[0].length ?? 0) : indent;
  const shown = lines.slice(0, MAX_SNIPPET_LINES).map((l, i) => (i === 0 ? l.trimStart() : l.slice(Math.min(margin, /^ */.exec(l)?.[0].length ?? 0))));
  if (lines.length > MAX_SNIPPET_LINES) shown.push("…");
  const fence = "`".repeat(Math.max(3, ...[...shown.join("\n").matchAll(/`+/g)].map((m) => m[0].length + 1)));
  return `${fence}${/\.json$/i.test(doc.uri) ? "json" : "yaml"}\n${shown.join("\n")}\n${fence}`;
}

function describeRule(rule: RuleMeta): string {
  const severity = typeof rule.severity === "string" ? rule.severity : Object.entries(rule.severity).map(([c, s]) => `${c}: ${s}`).join(", ");
  return [
    `**${rule.id}** · ${rule.category} · ${severity} by default${rule.locked ? ", can be waived but not turned off" : ""}`,
    escapeMarkdown(rule.why),
    ...(rule.howToFix !== undefined ? [`**How to fix:** ${rule.howToFix}`] : []),
    ...(/^https?:/.test(rule.docs) ? [`[Documentation](${rule.docs})`] : []),
  ].join("\n\n");
}

function escapeMarkdown(text: string): string {
  return text.replace(/[\\*_[\]<>]/g, "\\$&");
}

function pointerOf(ref: string): string[] {
  const i = ref.indexOf("#");
  if (i === -1) return [];
  try {
    return decodePointer(decodeURIComponent(ref.slice(i + 1))) ?? [];
  } catch {
    return [];
  }
}

function overlaps(a: LspRange, b: LspRange): boolean {
  const after = (p: LspPosition, q: LspPosition) => p.line > q.line || (p.line === q.line && p.character > q.character);
  return !after(a.start, b.end) && !after(b.start, a.end);
}

/** The key or text value at this offset. */
function wordAt(node: Node, offset: number): { text: string; range: { start: number; end: number } } | undefined {
  if (offset < node.range.start || offset > node.range.end) return undefined;
  if (node.kind === "scalar") return isString(node) ? { text: node.value, range: node.range } : undefined;
  for (const e of node.kind === "object" ? node.entries : []) {
    if (offset >= e.keyRange.start && offset <= e.keyRange.end) return { text: e.key, range: e.keyRange };
    const found = wordAt(e.value, offset);
    if (found !== undefined) return found;
  }
  for (const item of node.kind === "array" ? node.items : []) {
    const found = wordAt(item, offset);
    if (found !== undefined) return found;
  }
  return undefined;
}

const NOT_FOUND = Symbol("method not found");
/** Past the end of any line: editors stop at the line's end. */
const END = 100_000;
const TOP: LspRange = { start: { line: 0, character: 0 }, end: { line: 0, character: END } };

function add(found: Found, uri: string, d: Diagnostic): void {
  const list = found.get(uri);
  if (list === undefined) found.set(uri, [d]);
  else list.push(d);
}

function rangeOf(start: Position, end: Position): LspRange {
  return { start: { line: start.line - 1, character: start.column - 1 }, end: { line: end.line - 1, character: Math.min(end.column - 1, END) } };
}

function diagnosticOf(issue: Issue): Diagnostic {
  const { start, end } = issue.location.range;
  return {
    // An issue about a whole object marks its first line, not all of it
    range: rangeOf(start, end.line === start.line ? end : { line: start.line, column: END }),
    severity: SEVERITY[issue.severity],
    source: "apiward",
    code: issue.ruleId,
    ...(/^https?:/.test(issue.docs ?? "") ? { codeDescription: { href: issue.docs } } : {}),
    message: [issue.message, issue.why, issue.howToFix && `How to fix: ${issue.howToFix}`].filter(Boolean).join("\n"),
  };
}

const MAX_LISTED = 5;

/** `changes` are of one kind. `api` is set in a project, which can accept them. */
function changeDiagnostic(changes: readonly Change[], range: LspRange, base: string, api: string | undefined): Diagnostic {
  const first = changes[0] as Change;
  const lines = changes.slice(0, MAX_LISTED).map((c) => c.message);
  if (changes.length > MAX_LISTED) lines.push(`and ${changes.length - MAX_LISTED} more`);
  lines.push(first.why, ...(first.instead !== undefined ? [`Instead: ${first.instead}`] : []), `Compared with ${base}.`);
  if (first.fails && api !== undefined && changes.length === 1) lines.push(`If it is intended, add to .apiward/waivers.yaml:\n- { change: ${first.kind}, api: ${api}, subject: ${JSON.stringify(first.subject)}, reason: "…" }`);
  return { range, severity: first.fails ? SEVERITY.warn : SEVERITY.info, source: "apiward", code: first.kind, codeDescription: { href: "https://github.com/rahuljhs/apiward/blob/main/docs/breaking-changes.md" }, message: lines.join("\n") };
}

/** The same file:// URI the engine uses, whatever the editor escapes. Undefined for anything but files. */
function normalize(uri: string): string | undefined {
  if (!uri.startsWith("file:")) return undefined;
  try {
    return pathToFileURL(fileURLToPath(uri)).href;
  } catch {
    return undefined;
  }
}

function offsetAt(text: string, position: { line: number; character: number }): number {
  let offset = 0;
  for (let line = 0; line < position.line; line++) {
    const next = text.indexOf("\n", offset);
    if (next === -1) return text.length;
    offset = next + 1;
  }
  return offset + position.character;
}

/** The `$ref` whose key or value is at this offset. */
function refAt(node: Node, offset: number): { ref: string; node: Node } | undefined {
  if (node.kind === "scalar") return undefined;
  if (node.kind === "array") {
    for (const item of node.items) if (offset >= item.range.start && offset <= item.range.end) return refAt(item, offset);
    return undefined;
  }
  for (const e of node.entries) {
    if (offset < e.keyRange.start || offset > e.value.range.end) continue;
    if (e.key === "$ref" && isString(e.value)) return get(node, "$ref") === e.value ? { ref: e.value.value, node: e.value } : undefined;
    return refAt(e.value, offset);
  }
  return undefined;
}

/** Serve until the editor says `exit` or goes away. */
export function runServer(input: Readable, output: Writable): Promise<number> {
  return new Promise((resolve) => {
    const server = new Server((m) => writeMessage(output, m));
    const finish = () => {
      server.stop();
      input.destroy(); // an open stdin would keep the process alive
      resolve(server.askedToStop ? 0 : 1);
    };
    readMessages(
      input,
      (m) => {
        if (m.method === "exit") finish();
        else void server.handle(m);
      },
      (err) => process.stderr.write(`apiward lsp: ${err.message}\n`),
    );
    input.on("end", finish);
  });
}
