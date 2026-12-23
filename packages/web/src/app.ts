/**
 * Playground UI. Everything that touches the page lives here; checks run in
 * worker.ts. User content is only ever put on the page with textContent.
 */
import type { DocsSource, DocsWant, Mistake, MockAsk } from "@apiward/docs";
import { DocsView, h, type Page } from "@apiward/docs/ui";
import type { FixEdit, OldVersion, PlainChange, PlainIssue, RunInput, RunOutput, Upgraded } from "./run.ts";

const VERSION = document.querySelector<HTMLMetaElement>('meta[name="apiward-version"]')?.content ?? "dev";
const LINE = 20; // px, must match --line in app.css
const TEXT_FILE = /\.(ya?ml|json|graphqls?|gql)$/i;
const MAX_FILE = 32 * 1024 * 1024;
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", "vendor", ".venv", "target"]);
const SHARE_WARN = 60_000;
const EXAMPLE_RULES = `rules:
  my/operation-description:
    severity: warn
    message: "Operations need a description, not just a summary"
    given: "$.paths[*]['get','put','post','delete','patch']"
    then: { field: description, function: truthy }
`;

// ---------- state ----------
interface State {
  files: Record<string, string>;
  url?: string;
  selected?: string;
  rules: string;
  ruleset: "recommended" | "compliance";
  output?: RunOutput;
  focus?: Spot;
  /** The version to compare with. A new `id` for every other one. */
  old?: { id: number; name: string; version: OldVersion };
  oldError?: string;
  mode: "check" | "docs" | "compare";
  /** The sample that is loaded, until it is edited. */
  sample?: string;
  tab: "problems" | "changes";
  /** What "Fix all" did, until the files change again. */
  fixed?: { before: Record<string, string>; list: FixedAll["fixed"] };
  /** What an upgrade did. `undo` is gone once the files are edited, as it would take that back too. */
  upgraded?: { result: Upgraded; undo?: { files: Record<string, string>; url?: string; selected?: string } };
  /** The files differ from the ones that `output` is about. */
  edited: boolean;
}

interface FixedAll { files: Record<string, string>; fixed: { path: string; line: number; title: string }[] }

/** A place in a file. */
type Spot = Pick<PlainIssue, "path" | "line" | "column" | "endLine">;
const state: State = { files: {}, rules: "", ruleset: "recommended", mode: "check", tab: "problems", edited: true };

// ---------- elements ----------
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const el = {
  tree: $("tree"),
  notes: $("notes"),
  filesTitle: $("files-title"),
  editorTitle: $("editor-title"),
  cursor: $("cursor"),
  text: $<HTMLTextAreaElement>("text"),
  gutter: $("gutter"),
  gutterLines: $("gutter-lines"),
  hl: $("hl"),
  counts: $("counts"),
  resultsTitle: $("results-title"),
  problems: $("problems"),
  issues: $("issues"),
  rules: $<HTMLTextAreaElement>("rules"),
  ruleErrors: $("rule-errors"),
  status: $("status"),
  version: $("version"),
  ruleset: $<HTMLSelectElement>("ruleset"),
  search: $<HTMLInputElement>("search"),
  toast: $("toast"),
  drop: $("drop"),
  urlDialog: $<HTMLDialogElement>("url-dialog"),
  urlInput: $<HTMLInputElement>("url-input"),
  folderInput: $<HTMLInputElement>("folder-input"),
  fileInput: $<HTMLInputElement>("file-input"),
  fnList: $("fn-list"),
  oldSet: $("old-set"),
  oldUnset: $("old-unset"),
  oldName: $("old-name"),
  oldKeep: $<HTMLButtonElement>("old-keep"),
  oldBox: $("old-box"),
  newBox: $("new-box"),
  newName: $("new-name"),
  modeCheck: $("mode-check"),
  modeDocs: $("mode-docs"),
  modeCompare: $("mode-compare"),
  main: $("main"),
  docs: $("docs"),
  theme: $<HTMLButtonElement>("theme"),
  checkPanel: $("check-panel"),
  comparePanel: $("compare-panel"),
  oldFolderInput: $<HTMLInputElement>("old-folder-input"),
  oldFileInput: $<HTMLInputElement>("old-file-input"),
  urlTitle: $("url-title"),
  tabs: $("tabs"),
  tabChanges: $("tab-changes"),
  tabProblems: $("tab-problems"),
  toDocs: $("to-docs"),
  changeFilters: $("change-filters"),
  issueFilters: $("issue-filters"),
  fixAll: $("fix-all"),
  fixed: $("fixed"),
  upgrade: $("upgrade"),
  upgradeTo: $<HTMLSelectElement>("upgrade-to"),
  upgradeGo: $<HTMLButtonElement>("upgrade-go"),
  upgraded: $("upgraded"),
  download: $<HTMLButtonElement>("download"),
};

function toast(message: string) {
  el.toast.textContent = message;
  el.toast.hidden = false;
  clearTimeout((toast as unknown as { t?: number }).t);
  (toast as unknown as { t?: number }).t = window.setTimeout(() => (el.toast.hidden = true), 3500);
}

// ---------- worker ----------
const worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
let nextId = 1;
let latest = 0;
let ready = false;
let sentOld = 0;
interface Reply { ok: boolean; output?: RunOutput; oldError?: string; error?: string; edit?: FixEdit; all?: FixedAll; upgraded?: Upgraded }
const pending = new Map<number, (r: Reply) => void>();
worker.onmessage = (e: MessageEvent<Partial<Reply> & { ready?: boolean; functions?: string[]; id?: number }>) => {
  if (e.data.ready) {
    ready = true;
    el.fnList.textContent = (e.data.functions ?? []).join(", ");
    schedule(0);
    return;
  }
  const done = e.data.id === undefined ? undefined : pending.get(e.data.id);
  if (done && e.data.id !== undefined) {
    pending.delete(e.data.id);
    done(e.data as Reply);
  }
};
worker.onerror = (e) => {
  // A file that can't be loaded gives an event without a message
  el.status.textContent = "The checker could not start";
  const reload = h("button", { class: "btn small", type: "button" }, "Reload");
  reload.addEventListener("click", () => location.reload());
  el.problems.replaceChildren(h("div", { class: "problem err", role: "alert" }, h("strong", {}, "The checker could not start, so nothing was checked. "), "Reload the page to load it again. ", reload, ...(e.message ? [h("pre", {}, e.message)] : [])));
};

const mockAsk = ((mock: object) =>
  new Promise((resolve) => {
    const id = nextId++;
    pending.set(id, resolve as (r: Reply) => void);
    worker.postMessage({ id, mock });
  })) as unknown as MockAsk;
const inEditor: Required<Pick<Page, "show" | "fixes">> = {
  show(place) {
    if (state.mode === "docs") setMode("check");
    focusSpot(place, "");
  },
  fixes(place: Mistake) {
    // Another problem at the same place would not get an answer
    const about = /\/(?:ref-resolvable|examples-valid)$/;
    const issue = state.output?.issues.find((i) => i.fixes !== undefined && i.suppressed === undefined && i.path === place.path && i.pointer === place.pointer && about.test(i.ruleId));
    return (issue?.fixes ?? []).map((title, n) => ({
      title,
      apply() {
        // After another check, the button is about to be replaced
        const index = issue === undefined ? -1 : (state.output?.issues.indexOf(issue) ?? -1);
        if (index !== -1) void applyFix(index, n);
      },
    }));
  },
};
const docsAsk = <T>(docs: DocsWant) =>
  new Promise<T>((resolve, reject) => {
    const id = nextId++;
    pending.set(id, (r) => (r.ok ? resolve((r as { docs?: unknown }).docs as T) : reject(new Error(r.error ?? "The description can't be shown"))));
    worker.postMessage({ id, docs });
  });
const docsSource: DocsSource = {
  list: () => docsAsk({ list: true }),
  operation: (api, index) => docsAsk({ operation: { api, index } }),
  schema: (api, key) => docsAsk({ schema: { api, key } }),
  collection: (api, kind) => docsAsk({ collection: { api, kind } }),
  mock: mockAsk,
};
/** Well-made descriptions, to try the docs with. */
const examples = [["coffee", "Coffee"], ["trains", "Trains"], ["versions", "v1, v2"]].map(([name = "", label = ""]) => {
  const button = h("button", { class: "btn small", type: "button", "data-example": name, "aria-pressed": "false" }, label);
  button.addEventListener("click", () => void loadSample(name, { push: true }));
  return button;
});
const docsView = new DocsView(el.docs.attachShadow({ mode: "open" }), docsSource, {
  ...inEditor,
  command(api) {
    const entry = state.output?.configUsed ? "" : (state.output?.apis.find((a) => a.format === "openapi" && a.id === api)?.entry ?? "");
    return `npx apiward mock${entry === "" ? "" : ` ${/^[\w./-]+$/.test(entry) && !entry.startsWith("-") ? entry : "openapi.yaml"}`}`;
  },
  extra: h("div", { class: "examples", role: "group", "aria-label": "Examples" }, h("span", { class: "small muted" }, "Examples:"), ...examples),
  nothing: "The docs show Swagger 2.0 and OpenAPI descriptions. Open one in Check, or choose an example.",
  opened: (operation, api) => history.pushState(entryOf(operation, api), "", address()),
  href: (operation) => address(operation),
});
/** What the docs show is about an older check. */
let docsOld = true;
function showDocs() {
  if (state.mode !== "docs" || !docsOld || state.output === undefined) return;
  docsOld = false;
  void docsView.refresh();
}

/** The address of this page as it is now, for a reload or a bookmark. Files that were dropped or edited aren't in it. */
function address(operation = docsView.operation, api = docsView.chosen): string {
  const query = new URLSearchParams();
  if (state.url) query.set("url", state.url);
  else if (state.mode === "docs" && state.sample !== undefined) query.set("sample", state.sample);
  else if (state.mode === "docs" || (state.sample === undefined && location.hash.startsWith("#s="))) return location.pathname + location.hash; // shared files are in it
  if (state.mode === "docs") {
    query.set("view", "docs");
    if (api !== undefined) query.set("api", api);
    if (operation !== undefined) query.set("op", operation);
  }
  const text = query.toString().replaceAll("%2F", "/");
  return `${location.pathname}${text === "" ? "" : `?${text}`}`;
}

/** GraphQL has no docs yet. */
const hasDocs = () => (state.output?.apis.some((a) => a.format === "openapi") ?? false);

let timer = 0;
function schedule(delay = 250) {
  clearTimeout(timer);
  timer = window.setTimeout(runCheck, delay);
}

const currentInput = (): RunInput => ({
  files: state.url ? {} : state.files,
  ...(state.url ? { url: state.url } : {}),
  recommended: state.ruleset === "recommended",
  useConfig: true,
  rules: state.rules,
  today: new Date().toISOString().slice(0, 10),
});

async function runCheck() {
  if (!ready) return;
  const id = nextId++;
  latest = id;
  const input = currentInput();
  el.status.textContent = "Checking…";
  const old = comparing();
  const result = await new Promise<Reply>((resolve) => {
    pending.set(id, resolve);
    // The old version is sent once: it stays the same while the new one is edited
    worker.postMessage({ id, input, version: VERSION, ...(old ? { oldId: old.id, ...(sentOld !== old.id ? { old: old.version } : {}) } : {}) });
    if (old) sentOld = old.id;
  });
  if (id !== latest) return; // a newer check is on its way
  if (!result.ok || result.output === undefined) {
    el.status.textContent = "The check failed";
    el.problems.replaceChildren(h("div", { class: "problem err" }, h("strong", {}, "Apiward crashed. "), "Please report this with the file that caused it.", h("pre", {}, result.error ?? "")));
    return;
  }
  state.output = result.output;
  state.edited = false;
  state.oldError = result.oldError;
  if (state.url) {
    for (const [uri, text] of Object.entries(result.output.fetched)) if (state.files[uri] === undefined) state.files[uri] = text;
    state.selected ??= state.url;
    renderTree();
    renderEditor();
  }
  renderResults();
  renderTree();
  renderGutter();
  el.toDocs.hidden = !hasDocs();
  docsOld = true;
  showDocs();
  const total = Object.keys(state.files).length;
  el.status.textContent = total === 0 ? "Load a spec to check it" : `Checked ${plural(total, "file")} in ${result.output.ms} ms${result.output.configUsed ? " · using .apiward.yaml" : ""}`;
}

// ---------- loading ----------
/** What to open in the docs. */
interface Opened {
  readonly operation?: string;
  readonly api?: string;
}
const openedOf = (operation: unknown, api: unknown): Opened => ({ ...(typeof operation === "string" ? { operation } : {}), ...(typeof api === "string" ? { api } : {}) });

/** What was open before, for the Back button. Files that were dropped are nowhere else. */
const before = new Map<string, { readonly files: Record<string, string>; readonly url?: string; readonly sample?: string; readonly select?: string }>();
let description = crypto.randomUUID() as string;
/** An entry of the browser's history: in the docs, and of which description. */
const entryOf = (operation?: string, api?: string) => ({ docs: true, of: description, ...openedOf(operation, api) });

/** `push`: Back goes to what is open now. `back`: this is where it went. */
function load(files: Record<string, string>, options: { url?: string; select?: string; sample?: string; push?: boolean; back?: string } & Opened = {}) {
  before.set(description, { files: state.files, ...(state.url !== undefined ? { url: state.url } : {}), ...(state.sample !== undefined ? { sample: state.sample } : {}), ...(state.selected !== undefined ? { select: state.selected } : {}) });
  description = options.back ?? crypto.randomUUID();
  state.edited = true;
  // Until something else is loaded, also when it is edited
  for (const b of document.querySelectorAll<HTMLElement>("[data-sample]")) b.setAttribute("aria-current", String(b.dataset["sample"] === options.sample));
  for (const b of examples) b.setAttribute("aria-pressed", String(b.dataset["example"] === options.sample));
  delete state.fixed;
  delete state.upgraded;
  docsView.reset(options.operation, options.api);
  if (options.sample !== undefined) state.sample = options.sample;
  else delete state.sample;
  state.files = options.back === undefined ? stripCommonFolder(files) : files;
  if (options.url !== undefined) state.url = options.url;
  else delete state.url;
  state.focus = undefined;
  const paths = Object.keys(state.files);
  state.selected = options.select ?? pickEntry(paths);
  // What was open before isn't in the new files
  const at = state.mode === "docs" ? entryOf(options.operation, options.api) : { of: description };
  const to = options.url || options.sample ? address(options.operation, options.api) : location.pathname;
  if (options.push) history.pushState(at, "", to);
  else if (options.back === undefined) history.replaceState(at, "", to);
  renderTree();
  renderEditor();
  schedule(0);
}

function stripCommonFolder(files: Record<string, string>): Record<string, string> {
  const paths = Object.keys(files);
  if (paths.length === 0 || paths.some((p) => /^https?:/.test(p))) return files;
  const first = paths[0]?.split("/")[0] ?? "";
  if (paths.every((p) => p.includes("/") && p.split("/")[0] === first)) {
    return Object.fromEntries(Object.entries(files).map(([p, t]) => [p.slice(first.length + 1), t]));
  }
  return files;
}

function pickEntry(paths: string[]): string | undefined {
  const specs = paths.filter((p) => !p.startsWith(".") && !p.includes("/."));
  return (
    specs.find((p) => /(^|\/)(openapi|swagger|api)\.(ya?ml|json)$/i.test(p)) ??
    specs.find((p) => /\.(graphqls?|gql)$/i.test(p)) ??
    specs.sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b))[0] ??
    paths[0]
  );
}

async function readFiles(list: Iterable<File>, pathOf: (f: File) => string) {
  const out: Record<string, string> = {};
  let skipped = 0;
  for (const f of list) {
    const path = pathOf(f);
    if (!wanted(path) || f.size > MAX_FILE) {
      skipped++;
      continue;
    }
    out[path] = await f.text();
  }
  if (skipped > 0) toast(`Skipped ${plural(skipped, "file")} that aren't YAML, JSON or GraphQL (or are over 32 MB)`);
  return out;
}

function wanted(path: string): boolean {
  const segs = path.split("/");
  const name = segs[segs.length - 1] ?? "";
  if (segs.slice(0, -1).some((s) => SKIP_DIRS.has(s) || (s.startsWith(".") && s !== ".apiward"))) return false;
  return TEXT_FILE.test(name);
}

async function entriesFromDrop(items: DataTransferItemList): Promise<Record<string, string>> {
  const files: File[] = [];
  const paths = new Map<File, string>();
  const walk = async (entry: FileSystemEntry, prefix: string): Promise<void> => {
    if (entry.isFile) {
      const file = await new Promise<File>((res, rej) => (entry as FileSystemFileEntry).file(res, rej));
      files.push(file);
      paths.set(file, prefix + entry.name);
    } else if (entry.isDirectory) {
      if (SKIP_DIRS.has(entry.name) || (entry.name.startsWith(".") && entry.name !== ".apiward")) return;
      const reader = (entry as FileSystemDirectoryEntry).createReader();
      for (;;) {
        const batch = await new Promise<FileSystemEntry[]>((res, rej) => reader.readEntries(res, rej));
        if (batch.length === 0) break;
        for (const child of batch) await walk(child, `${prefix}${entry.name}/`);
      }
    }
  };
  const roots = [...items].map((i) => i.webkitGetAsEntry()).filter((e): e is FileSystemEntry => e !== null);
  for (const r of roots) await walk(r, "");
  return readFiles(files, (f) => paths.get(f) ?? f.name);
}

async function loadSample(name: string, open: Opened & { readonly push?: boolean } = {}) {
  const res = await fetch(new URL(`../../../samples/${name}.json`, import.meta.url));
  if (!res.ok) return toast(`Couldn't load the ${name} sample (HTTP ${res.status})`);
  const files = (await res.json()) as Record<string, string>;
  // A sample with an old/ and a new/ folder is a comparison
  const part = (dir: string) => Object.fromEntries(Object.entries(files).flatMap(([p, t]) => (p.startsWith(dir) ? [[p.slice(dir.length), t]] : [])));
  const old = part("old/");
  if (Object.keys(old).length > 0) {
    oldFrom(old);
    load(part("new/"), { sample: name });
  } else {
    if (state.mode === "compare") setMode("check");
    load(files, { sample: name, ...open });
  }
}

// ---------- the old version ----------
let oldIds = 0;
function setOld(version: OldVersion | undefined, name = "") {
  if (version === undefined) delete state.old;
  else state.old = { id: ++oldIds, name, version };
  setMode("compare");
}

/** The old version is kept while checking, for when one comes back to comparing. */
function comparing() {
  return state.mode === "compare" ? state.old : undefined;
}

function setMode(mode: State["mode"]) {
  state.mode = mode;
  document.body.dataset["mode"] = mode;
  el.main.hidden = mode === "docs";
  el.docs.hidden = mode !== "docs";
  if (mode === "compare") state.tab = "changes";
  else if (state.tab === "changes") state.tab = "problems";
  state.focus = undefined;
  renderMode();
  renderIssueList();
  renderGutter();
  schedule(0);
  if (mode === "check") paintGutter();
  showDocs();
}

function renderMode() {
  const compare = state.mode === "compare";
  el.modeCheck.setAttribute("aria-pressed", String(state.mode === "check"));
  el.modeDocs.setAttribute("aria-pressed", String(state.mode === "docs"));
  el.modeCompare.setAttribute("aria-pressed", String(compare));
  el.checkPanel.hidden = compare;
  el.comparePanel.hidden = !compare;
  renderTabs();
  el.oldSet.hidden = state.old === undefined;
  el.oldUnset.hidden = state.old !== undefined;
  el.oldName.textContent = state.old?.name ?? "";
  const name = nameOf(Object.keys(state.files));
  el.newName.textContent = name || "Nothing loaded";
  el.oldKeep.textContent = `Use ${name || "the loaded files"} as it is now`;
  el.oldKeep.disabled = name === "";
}

function nameOf(paths: readonly string[]): string {
  return paths.length === 0 ? "" : paths.length === 1 ? display(paths[0] as string) : plural(paths.length, "file");
}

function oldFrom(files: Record<string, string>) {
  const own = stripCommonFolder(files);
  const paths = Object.keys(own);
  if (paths.length > 0) setOld({ files: own }, nameOf(paths));
}

const changes = (): readonly PlainChange[] => (comparing() ? (state.output?.changes ?? []) : []);

async function loadUrl(url: string, open: Opened = {}) {
  try {
    new URL(url);
  } catch {
    toast("That doesn't look like a URL");
    return;
  }
  load({}, { url, select: url, ...open });
}

// ---------- tree ----------
function renderTree() {
  const out = state.output;
  const byFile = new Map<string, { error: number; warn: number; other: number }>();
  for (const i of visibleIssues(false)) {
    const c = byFile.get(i.path) ?? { error: 0, warn: 0, other: 0 };
    if (i.severity === "error") c.error++;
    else if (i.severity === "warn") c.warn++;
    else c.other++;
    byFile.set(i.path, c);
  }
  const paths = Object.keys(state.files).sort((a, b) => {
    const da = a.split("/").length;
    const db = b.split("/").length;
    return a.startsWith(".") === b.startsWith(".") ? a.localeCompare(b) || da - db : a.startsWith(".") ? -1 : 1;
  });
  el.filesTitle.textContent = paths.length === 0 ? "No files loaded" : `Loaded · ${plural(paths.length, "file")}`;
  el.tree.replaceChildren(
    ...paths.map((p) => {
      const c = byFile.get(p);
      const badge = c
        ? c.error > 0
          ? h("span", { class: "badge b-err" }, String(c.error))
          : c.warn > 0
            ? h("span", { class: "badge b-warn" }, String(c.warn))
            : h("span", { class: "badge b-info" }, String(c.other))
        : out && !p.startsWith(".")
          ? h("span", { class: "badge b-ok" }, "✓")
          : undefined;
      const configBadge = /^\.apiward\.(ya?ml|json)$/.test(p) ? h("span", { class: "badge b-mute" }, out?.configUsed ? "config" : "config ✗") : undefined;
      const li = h("li", { class: p === state.selected ? "sel" : "", title: p, tabindex: "0" }, h("span", { class: "name mono" }, display(p)), configBadge, badge);
      li.addEventListener("click", () => select(p));
      li.addEventListener("keydown", (e) => e.key === "Enter" && select(p));
      return li;
    }),
  );
  renderNotes();
  renderMode();
}

function renderNotes() {
  const notes = state.output?.notes ?? [];
  el.notes.replaceChildren(...notes.map((n) => h("div", { class: "note" }, n)));
}

function select(path: string, line?: number) {
  state.selected = path;
  renderTree();
  renderEditor(line);
  showEditor();
}

// ---------- editor ----------
function renderEditor(line?: number) {
  const path = state.selected;
  const text = path === undefined ? "" : (state.files[path] ?? "");
  el.editorTitle.textContent = path === undefined ? "No file" : display(path);
  el.editorTitle.title = path ?? "";
  if (el.text.value !== text) el.text.value = text;
  el.text.readOnly = path === undefined || /^https?:/.test(path);
  el.text.placeholder = path === undefined ? "Paste an OpenAPI document or GraphQL schema here, or drop files on the left" : "";
  renderGutter();
  if (line !== undefined) jumpTo(line);
  else el.text.scrollTop = 0;
}

function lineCount(text: string): number {
  let n = 1;
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) n++;
  return n;
}

let lines = 1;
function renderGutter() {
  lines = lineCount(el.text.value);
  el.gutterLines.style.height = `${lines * LINE + 40}px`;
  paintGutter();
  paintHighlight();
}

function paintGutter() {
  const top = el.text.scrollTop;
  const first = Math.max(0, Math.floor(top / LINE) - 5);
  const last = Math.min(lines, Math.ceil((top + el.text.clientHeight) / LINE) + 5);
  const marks = new Map<number, string>();
  if (state.tab === "changes") {
    for (const c of changes()) if (c.path === state.selected && c.class !== "safe" && c.accepted === undefined && marks.get(c.line) !== "brk") marks.set(c.line, c.class === "breaking" ? "brk" : "warn");
  } else
  for (const i of visibleIssues(false)) {
    if (i.path !== state.selected) continue;
    const prev = marks.get(i.line);
    if (prev !== "err") marks.set(i.line, i.severity === "error" ? "err" : prev === "warn" || i.severity === "warn" ? "warn" : "info");
  }
  const frag = document.createDocumentFragment();
  for (let n = first; n < last; n++) {
    const d = h("div", { class: `ln ${marks.get(n + 1) ?? ""}` }, String(n + 1));
    d.style.top = `${n * LINE}px`;
    const issueLine = n + 1;
    if (marks.has(issueLine)) d.addEventListener("click", () => focusFirstIssueAt(issueLine));
    frag.append(d);
  }
  el.gutterLines.replaceChildren(frag);
  el.gutterLines.style.transform = `translateY(${-top}px)`;
}

function paintHighlight() {
  const f = state.focus;
  if (f === undefined || f.path !== state.selected) {
    el.hl.hidden = true;
    return;
  }
  el.hl.hidden = false;
  el.hl.style.top = `${(f.line - 1) * LINE - el.text.scrollTop + 8}px`;
  const span = f.endLine - f.line + 1;
  el.hl.style.height = `${(span > 12 ? 1 : Math.max(1, span)) * LINE}px`; // whole-document issues: mark the first line
}

function offsetOfLine(text: string, line: number): number {
  let offset = 0;
  for (let n = 1; n < line; n++) {
    const next = text.indexOf("\n", offset);
    if (next === -1) return text.length;
    offset = next + 1;
  }
  return offset;
}

/** On a narrow screen the editor can be far above the list that was clicked. */
const showEditor = () => document.querySelector(".editor-pane")?.scrollIntoView({ block: "nearest" });

function jumpTo(line: number, column = 1) {
  showEditor();
  const offset = offsetOfLine(el.text.value, line) + column - 1;
  el.text.scrollTop = Math.max(0, (line - 1) * LINE - el.text.clientHeight / 3);
  el.text.focus({ preventScroll: true });
  el.text.setSelectionRange(offset, offset);
  paintGutter();
  paintHighlight();
}

function focusFirstIssueAt(line: number) {
  const at = (x: Spot) => x.path === state.selected && x.line === line;
  if (state.tab === "changes") {
    const i = changes().findIndex(at);
    if (i !== -1) focusSpot(changes()[i] as PlainChange, `change-${i}`, true);
    return;
  }
  const issue = visibleIssues(true).find(at);
  if (issue) focusSpot(issue, keyOf(issue), true);
}

function focusSpot(issue: Spot, key: string, scrollList = false) {
  state.focus = issue;
  if (state.selected !== issue.path) select(issue.path, issue.line);
  else jumpTo(issue.line, issue.column);
  for (const card of el.issues.querySelectorAll(".issue.focus")) card.classList.remove("focus");
  const card = el.issues.querySelector(`[data-key="${CSS.escape(key)}"]`);
  card?.classList.add("focus");
  if (scrollList) card?.scrollIntoView({ block: "nearest" });
}

// ---------- results ----------
const keyOf = (i: PlainIssue) => `${i.path}:${i.line}:${i.column}:${i.ruleId}:${i.message}`;

function severities(): Set<string> {
  const on = new Set<string>();
  for (const box of document.querySelectorAll<HTMLInputElement>(".filters input[data-sev]")) if (box.checked) on.add(box.dataset["sev"] ?? "");
  if (on.has("info")) on.add("hint");
  return on;
}

function visibleIssues(applyFilters: boolean): PlainIssue[] {
  const all = state.output?.issues ?? [];
  if (!applyFilters) return all.filter((i) => i.suppressed === undefined);
  const sev = severities();
  const q = el.search.value.trim().toLowerCase();
  const rank: Record<string, number> = { error: 0, warn: 1, info: 2, hint: 3 };
  return all
    .filter((i) => sev.has(i.severity) && (q === "" || `${i.ruleId} ${i.message} ${i.path}`.toLowerCase().includes(q)))
    .sort((a, b) => (a.path === b.path ? 0 : a.path < b.path ? -1 : 1) || (rank[a.severity] ?? 9) - (rank[b.severity] ?? 9) || a.line - b.line || a.column - b.column);
}

function renderResults() {
  const out = state.output;
  if (out === undefined) return;
  const active = out.issues.filter((i) => i.suppressed === undefined);
  const n = (s: string) => active.filter((i) => i.severity === s || (s === "info" && i.severity === "hint")).length;
  const suppressed = out.issues.length - active.length;
  const broken = changes().filter((c) => c.class === "breaking" && c.accepted === undefined).length;
  el.tabChanges.textContent = comparing() ? `Breaking changes (${broken})` : "Breaking changes";
  el.tabProblems.textContent = `Problems (${active.length})`;
  el.resultsTitle.textContent = out.apis.length === 1 ? `Results · ${out.apis[0]?.id}` : out.apis.length > 1 ? `Results · ${plural(out.apis.length, "API")}` : "Results";
  el.counts.replaceChildren(
    ...(comparing() ? [h("span", { class: `badge ${broken > 0 ? "b-break" : "b-mute"}` }, `${broken} breaking`)] : []),
    h("span", { class: `badge ${n("error") > 0 ? "b-err" : "b-mute"}` }, plural(n("error"), "error")),
    h("span", { class: `badge ${n("warn") > 0 ? "b-warn" : "b-mute"}` }, plural(n("warn"), "warning")),
    h("span", { class: `badge ${n("info") > 0 ? "b-info" : "b-mute"}` }, `${n("info")} info`),
    ...(suppressed > 0 ? [h("span", { class: "badge b-mute", title: "Accepted by a baseline or waiver" }, `${suppressed} accepted`)] : []),
  );

  // Problems with the input itself come first.
  const problems: HTMLElement[] = [];
  for (const p of out.configErrors) {
    const loc = `${p.path}${p.line ? `:${p.line}` : ""}`;
    const a = h("button", { class: "link mono", type: "button" }, loc);
    a.addEventListener("click", () => select(p.path, p.line));
    problems.push(h("div", { class: "problem err" }, h("strong", {}, "Config error "), a, h("div", {}, p.message)));
  }
  for (const a of out.apis) for (const t of a.toolErrors) problems.push(h("div", { class: "problem err" }, h("strong", {}, `${a.id}: `), t));
  if (out.apis.length > 1) {
    problems.push(
      h("div", { class: "apis small muted" }, out.apis.map((a) => `${a.id} (${a.format ?? "?"} ${a.version ?? ""}${a.entry ? ` · ${a.entry}` : ""})`).join(" · ")),
    );
  } else if (out.apis.length === 1) {
    const a = out.apis[0];
    if (a) problems.push(h("div", { class: "apis small muted" }, `${a.format === "graphql" ? "GraphQL" : "OpenAPI"} ${a.version ?? ""}${a.entry ? ` · ${display(a.entry)}` : ""}`));
  }
  el.problems.replaceChildren(...problems);

  el.ruleErrors.replaceChildren(...out.ruleErrors.map((e) => h("div", { class: "problem err small" }, e.line ? `line ${e.line}: ` : "", e.message)));
  renderIssueList();
}

function renderTabs() {
  el.tabs.hidden = el.tabChanges.hidden = state.mode !== "compare";
  for (const [tab, name] of [[el.tabChanges, "changes"], [el.tabProblems, "problems"]] as const) tab.setAttribute("aria-selected", String(state.tab === name));
}

function renderIssueList() {
  const onChanges = state.tab === "changes";
  renderTabs();
  el.changeFilters.hidden = !onChanges;
  el.issueFilters.hidden = onChanges;
  el.fixAll.hidden = (state.output?.fixable ?? 0) === 0;
  el.fixAll.textContent = `Fix all (${state.output?.fixable ?? 0})`;
  renderFixed();
  renderUpgrade();
  if (onChanges) return renderChangeList();
  const shown = visibleIssues(true);
  if (state.output && shown.length === 0) {
    const empty = Object.keys(state.files).length === 0 && !state.url;
    el.issues.replaceChildren(h("div", { class: "empty" }, empty ? "Load or paste a spec to see results." : state.output.issues.length === 0 && state.output.apis.length > 0 ? "✔ No problems found." : "Nothing matches the filters."));
    return;
  }
  const frag = document.createDocumentFragment();
  let lastPath = "";
  const MAX = 1000;
  for (const i of shown.slice(0, MAX)) {
    if (i.path !== lastPath) {
      frag.append(h("div", { class: "file-h mono", title: i.path }, display(i.path)));
      lastPath = i.path;
    }
    const loc = h("button", { class: "loc link mono", type: "button" }, `${i.line}:${i.column}`);
    const docs = /^https?:\/\//.test(i.docs) ? h("a", { class: "rid", href: i.docs, target: "_blank", rel: "noopener", title: "Rule documentation" }, i.ruleId) : h("span", { class: "rid" }, i.ruleId);
    const card = h(
      "div",
      { class: `issue${i.suppressed ? " suppressed" : ""}`, "data-key": keyOf(i), tabindex: "0" },
      h("div", { class: "row" }, h("span", { class: `dot ${i.severity === "error" ? "err" : i.severity === "warn" ? "warn" : "info"}`, title: i.severity }), docs, h("span", { class: "spacer" }), loc),
      h("p", { class: "msg" }, ...inlineCode(i.message)),
      i.why ? h("p", { class: "why" }, ...inlineCode(i.why)) : undefined,
      i.suppressed ? h("p", { class: "small muted" }, `Accepted (${i.suppressed.kind})${i.suppressed.reason ? `: ${i.suppressed.reason}` : ""}`) : undefined,
    );
    if (i.fixes === undefined && i.howToFix && !i.suppressed) card.append(h("p", { class: "how" }, h("strong", {}, "How to fix: "), ...inlineCode(i.howToFix)));
    if (i.fixes !== undefined) {
      const index = state.output?.issues.indexOf(i) ?? -1;
      card.append(
        h(
          "div",
          { class: "fixes" },
          ...i.fixes.map((title, n) => {
            const b = h("button", { class: "btn small", type: "button", title: "Change it in the editor. Undo works." }, `Fix: ${title}`);
            b.addEventListener("click", () => void applyFix(index, n));
            return b;
          }),
        ),
      );
    }
    card.addEventListener("click", (e) => {
      if ((e.target as HTMLElement).closest("a, .fixes")) return;
      focusSpot(i, keyOf(i));
    });
    card.addEventListener("keydown", (e) => e.key === "Enter" && e.target === card && focusSpot(i, keyOf(i)));
    frag.append(card);
  }
  if (shown.length > MAX) frag.append(h("div", { class: "empty" }, `Showing the first ${MAX} of ${shown.length}. Download SARIF for all, or use the CLI.`));
  el.issues.replaceChildren(frag);
}

function renderChangeList() {
  if (comparing() === undefined) {
    el.issues.replaceChildren(h("div", { class: "empty" }, "Choose the old version on the left to see what would break its clients."));
    return;
  }
  const on = new Set([...el.changeFilters.querySelectorAll<HTMLInputElement>("input")].filter((b) => b.checked).map((b) => b.dataset["cls"]));
  const all = changes();
  const frag = document.createDocumentFragment();
  if (state.oldError) frag.append(h("div", { class: "pane-b" }, h("div", { class: "problem err" }, h("strong", {}, "The old version can't be read: "), state.oldError)));
  for (const n of state.output?.changeNotes ?? []) frag.append(h("div", { class: "pane-b small muted" }, n));
  let shown = 0;
  const MAX = 1000;
  all.forEach((c, i) => {
    if (!on.has(c.class) || ++shown > MAX) return;
    const loc = c.path === "" ? undefined : h("button", { class: "loc link mono", type: "button", title: c.path }, `${c.path.split("/").at(-1)}:${c.line}`);
    const card = h(
      "div",
      { class: `issue${c.accepted !== undefined ? " suppressed" : ""}`, "data-key": `change-${i}`, tabindex: "0" },
      h("div", { class: "row" }, h("span", { class: `dot ${c.class === "breaking" ? "brk" : c.class === "risky" ? "warn" : "ok"}`, title: c.class }), h("span", { class: "rid" }, c.kind), h("span", { class: "spacer" }), loc),
      h("p", { class: "msg" }, ...inlineCode(c.message)),
      c.class === "safe" ? undefined : h("p", { class: "why" }, ...inlineCode(c.why)),
      c.instead && c.accepted === undefined ? h("p", { class: "how" }, h("strong", {}, "Instead: "), ...inlineCode(c.instead)) : undefined,
      c.usedBy ? h("p", { class: "small muted" }, `Used by: ${c.usedBy.replace(/^used by /, "")}`) : undefined,
      c.old ? h("p", { class: "small muted" }, `It was in ${display(c.old.path)}, line ${c.old.line}`) : undefined,
      c.accepted !== undefined ? h("p", { class: "small muted" }, `Accepted: ${c.accepted}`) : undefined,
    );
    if (c.path !== "") {
      card.addEventListener("click", () => focusSpot(c, `change-${i}`));
      card.addEventListener("keydown", (e) => e.key === "Enter" && e.target === card && focusSpot(c, `change-${i}`));
    }
    frag.append(card);
  });
  if (shown > MAX) frag.append(h("div", { class: "empty" }, `Showing the first ${MAX} of ${shown}. Use apiward diff for all.`));
  if (shown === 0 && !state.oldError && state.output?.changes !== undefined && state.output.changeNotes.length === 0) {
    const safe = all.filter((c) => c.class === "safe").length;
    frag.append(h("div", { class: "empty" }, all.length === 0 ? "✔ Nothing changed for clients. Edit the files to see what would break them." : all.length === safe ? `✔ No breaking changes (${plural(safe, "safe change")}).` : "Nothing matches the filters."));
  }
  el.issues.replaceChildren(frag);
}

/** Text with `code` in it. */
function inlineCode(text: string): (Node | string)[] {
  return text.split(/`([^`]*)`/).map((part, i) => (i % 2 === 1 ? h("code", {}, part) : part));
}

async function applyAll() {
  if (state.edited) return; // newer text is being checked now
  const before = { ...state.files };
  el.status.textContent = "Fixing…";
  const id = nextId++;
  const reply = await new Promise<Reply>((resolve) => {
    pending.set(id, resolve);
    worker.postMessage({ id, fixAll: currentInput() });
  });
  if (state.edited) return; // typed in meanwhile: that counts
  if (reply.all === undefined || reply.all.fixed.length === 0) return toast("None of these can be fixed without a decision from you");
  replaceFiles({ ...before, ...reply.all.files });
  state.fixed = { before, list: reply.all.fixed };
  renderFixed();
}

function replaceFiles(files: Record<string, string>) {
  state.files = files;
  state.edited = true;
  state.focus = undefined;
  delete state.fixed;
  delete state.upgraded?.undo;
  const top = el.text.scrollTop;
  renderEditor();
  el.text.scrollTop = top;
  schedule(0);
}

function renderFixed() {
  const { fixed } = state;
  el.fixed.hidden = fixed === undefined || state.tab !== "problems";
  if (fixed === undefined) return;
  const undo = h("button", { class: "btn small", type: "button" }, "Undo");
  undo.addEventListener("click", () => {
    replaceFiles(fixed.before);
    renderFixed();
  });
  el.fixed.replaceChildren(
    h("strong", {}, `✔ Fixed ${plural(fixed.list.length, "problem")}`),
    undo,
    h("details", {}, h("summary", {}, "What changed"), h("ul", {}, ...fixed.list.map((f) => h("li", {}, `${display(f.path)}, line ${f.line}: ${f.title}`)))),
  );
}

// ---------- upgrade ----------
/** Offered while checking. Most tools know 3.1 by now, and not many know 3.2. */
function renderUpgrade() {
  const versions = [...new Set((state.output?.apis ?? []).flatMap((a) => a.upgrades ?? []))].sort();
  el.upgrade.hidden = versions.length === 0 || state.mode === "compare" || Object.keys(state.files).length === 0;
  if (el.upgradeTo.options.length !== versions.length || versions.some((v, i) => el.upgradeTo.options[i]?.value !== v)) {
    el.upgradeTo.replaceChildren(...versions.map((v) => h("option", { value: v }, v)));
    if (versions.length > 0) el.upgradeTo.value = versions.includes("3.1") ? "3.1" : (versions[0] as string);
  }
  const { upgraded } = state;
  el.upgraded.hidden = upgraded === undefined || state.tab !== "problems";
  if (upgraded === undefined) return;
  const { result, undo } = upgraded;
  const button = undo && h("button", { class: "btn small", type: "button" }, "Undo");
  button?.addEventListener("click", () => {
    delete state.upgraded;
    state.files = undo?.files ?? {};
    if (undo?.url !== undefined) state.url = undo.url;
    if (undo?.selected !== undefined) state.selected = undo.selected;
    restart();
  });
  const one = result.done.length === 1 ? result.done[0] : undefined;
  el.upgraded.replaceChildren(
    h("strong", {}, one ? `✔ Upgraded from ${one.from} to ${one.to}` : `✔ Upgraded ${plural(result.done.length, "API")} to ${result.done[0]?.to ?? ""}`),
    ...(button ? [button] : []),
    h("span", {}, result.same ? "Nothing changes for clients." : "Something changes for clients, or could not be compared: see below."),
    ...(result.notes.length > 0 ? [h("span", {}, "Have a look at these:"), h("ul", { class: "look" }, ...result.notes.map(upgradeNote))] : []),
  );
}

function upgradeNote(note: Upgraded["notes"][number]): HTMLElement {
  const MAX = 8;
  const links = note.places.slice(0, MAX).flatMap((p) => {
    const b = h("button", { class: "link mono", type: "button", title: p.path }, Object.keys(state.files).length > 1 ? `${p.path.split("/").at(-1)}:${p.line}` : `line ${p.line}`);
    b.addEventListener("click", () => (state.selected === p.path ? jumpTo(p.line) : select(p.path, p.line)));
    return [" ", b];
  });
  return h("li", {}, ...inlineCode(`${note.text}.`), ...links, note.places.length > MAX ? ` and ${note.places.length - MAX} more` : undefined);
}

/** Show other files, and check them. */
function restart() {
  state.edited = true;
  state.focus = undefined;
  delete state.fixed;
  delete state.sample;
  history.replaceState(history.state, "", state.url ? address() : location.pathname);
  renderTree();
  renderEditor();
  renderFixed();
  renderUpgrade();
  schedule(0);
}

async function upgradeAll() {
  if (state.edited || state.output === undefined) return; // newer text is being checked now
  el.upgradeGo.disabled = true;
  el.status.textContent = "Upgrading…";
  const id = nextId++;
  const reply = await new Promise<Reply>((resolve) => {
    pending.set(id, resolve);
    worker.postMessage({ id, upgrade: { input: currentInput(), apis: state.output?.apis ?? [], to: el.upgradeTo.value } });
  });
  el.upgradeGo.disabled = false;
  if (state.edited) return; // typed in meanwhile: that counts
  const { upgraded } = reply;
  if (upgraded === undefined) {
    el.status.textContent = "Not upgraded";
    return toast(`This can't be upgraded: ${reply.error ?? "unknown reason"}`);
  }
  state.upgraded = { result: upgraded, undo: { files: state.files, ...(state.url !== undefined ? { url: state.url } : {}), ...(state.selected !== undefined ? { selected: state.selected } : {}) } };
  state.files = upgraded.files;
  if (state.url !== undefined) {
    // What was fetched is now a set of files that can be edited
    delete state.url;
    state.selected = upgraded.entry ?? pickEntry(Object.keys(state.files)) ?? "openapi.yaml";
  }
  restart();
}

async function applyFix(issue: number, fix: number) {
  // The edit is for the text that was checked; newer text is being checked now
  if (state.edited) return;
  const id = nextId++;
  const reply = await new Promise<Reply>((resolve) => {
    pending.set(id, resolve);
    worker.postMessage({ id, fix: { issue, fix } });
  });
  if (state.edited) return;
  const { edit } = reply;
  const text = edit && state.files[edit.path];
  if (edit === undefined || text === undefined) return toast("This fix can't be made here without changing something else");
  const line = lineCount(text.slice(0, edit.start));
  if (state.selected !== edit.path) select(edit.path, line);
  el.text.focus({ preventScroll: true });
  let done = false;
  if (el.text.value === text) {
    el.text.setSelectionRange(edit.start, edit.end);
    // Deprecated, but the only way to change a text box that its undo knows about
    done = edit.text === "" ? document.execCommand("delete") : document.execCommand("insertText", false, edit.text);
  }
  if (!done || el.text.value !== text.slice(0, edit.start) + edit.text + text.slice(edit.end)) {
    // Windows line endings: the text box has others
    state.files[edit.path] = text.slice(0, edit.start) + edit.text + text.slice(edit.end);
    state.edited = true;
    delete state.upgraded?.undo;
    renderEditor(line);
    schedule(0);
  } else jumpTo(line);
}

// ---------- share links ----------
async function encodeShare(data: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(data));
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream("deflate-raw"));
  const packed = new Uint8Array(await new Response(stream).arrayBuffer());
  let bin = "";
  for (const b of packed) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function decodeShare(text: string): Promise<unknown> {
  const bin = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return JSON.parse(await new Response(stream).text());
}

async function share() {
  let link: string;
  const old = comparing();
  if (state.url && (old === undefined || old.version.url !== undefined)) {
    link = `${location.origin}${location.pathname}?url=${encodeURIComponent(state.url)}${old?.version.url ? `&old=${encodeURIComponent(old.version.url)}` : ""}`;
    if (state.mode === "docs") link = `${location.origin}${address()}`;
  } else {
    const code = await encodeShare({ v: 1, files: state.files, rules: state.rules, ruleset: state.ruleset, selected: state.selected, ...(state.mode === "docs" ? { docs: { operation: docsView.operation, api: docsView.chosen } } : {}), ...(old ? { old: { name: old.name, ...old.version } } : {}) });
    link = `${location.origin}${location.pathname}#s=${code}`;
    if (link.length > SHARE_WARN) toast(`Link copied, but it's ${Math.round(link.length / 1000)} kB: some chat tools cut long links`);
  }
  try {
    await navigator.clipboard.writeText(link);
    if (link.length <= SHARE_WARN) toast("Link copied. It contains the files themselves; anyone with it can read them.");
  } catch {
    prompt("Copy this link:", link);
  }
}

// ---------- downloads ----------
function download(name: string, text: string, type: string) {
  const a = h("a", { href: URL.createObjectURL(new Blob([text], { type })), download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// ---------- helpers ----------
/** https://raw.githubusercontent.com/OAI/learn/main/examples/a.yaml → raw.githubusercontent.com/…/examples/a.yaml */
function display(path: string): string {
  const m = /^https?:\/\/([^/]+)\/(.*)$/.exec(path);
  if (!m) return path;
  const segs = (m[2] ?? "").split("/");
  return segs.length <= 2 ? `${m[1]}/${m[2]}` : `${m[1]}/…/${segs.slice(-2).join("/")}`;
}

function plural(n: number, word: string) {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

// ---------- events ----------
el.text.addEventListener("input", () => {
  const path = state.selected ?? "openapi.yaml";
  if (state.selected === undefined) {
    state.selected = path;
    renderTree();
  }
  state.files[path] = el.text.value;
  state.edited = true;
  delete state.sample;
  delete state.fixed;
  delete state.upgraded?.undo;
  renderFixed();
  renderUpgrade();
  state.focus = undefined;
  renderGutter();
  schedule();
});
el.text.addEventListener("scroll", () => {
  paintGutter();
  paintHighlight();
});
const showCursor = () => {
  const before = el.text.value.slice(0, el.text.selectionStart);
  const line = lineCount(before);
  el.cursor.textContent = `Ln ${line}, Col ${before.length - before.lastIndexOf("\n")}`;
};
el.text.addEventListener("keyup", showCursor);
el.text.addEventListener("click", showCursor);
el.text.addEventListener("keydown", (e) => {
  if (e.key === "Tab" && !e.shiftKey && !el.text.readOnly) {
    e.preventDefault();
    el.text.setRangeText("  ", el.text.selectionStart, el.text.selectionEnd, "end");
    el.text.dispatchEvent(new Event("input"));
  }
});
new ResizeObserver(() => paintGutter()).observe(el.text);

el.rules.addEventListener("input", () => {
  state.rules = el.rules.value;
  schedule(400);
});
$("try").addEventListener("toggle", () => {
  if (($("try") as HTMLDetailsElement).open && el.rules.value === "") {
    el.rules.value = EXAMPLE_RULES;
    state.rules = EXAMPLE_RULES;
    schedule(0);
  }
});
el.ruleset.addEventListener("change", () => {
  state.ruleset = el.ruleset.value === "compliance" ? "compliance" : "recommended";
  schedule(0);
});
el.fixAll.addEventListener("click", () => void applyAll());
el.upgradeGo.addEventListener("click", () => void upgradeAll());
el.download.addEventListener("click", () => {
  const { selected } = state;
  if (selected === undefined) return toast("Load some files first");
  const name = (selected.replace(/[?#].*$/, "").split("/").at(-1) || "openapi.yaml").replace(/^\./, "");
  download(name, state.files[selected] ?? "", /\.json$/i.test(name) ? "application/json" : "text/plain");
});
el.search.addEventListener("input", () => renderIssueList());
for (const box of document.querySelectorAll<HTMLInputElement>(".filters input[data-sev]")) box.addEventListener("change", () => renderIssueList());

$("share").addEventListener("click", () => void share());
$("dl-sarif").addEventListener("click", () => {
  if (state.output) download("apiward.sarif", state.output.sarif, "application/sarif+json");
});
$("pick-folder").addEventListener("click", () => el.folderInput.click());
$("pick-files").addEventListener("click", () => el.fileInput.click());
$("new-file").addEventListener("click", () => {
  load({ "openapi.yaml": "" });
  el.text.focus();
});
let urlFor: "new" | "old" = "new";
const askUrl = (what: typeof urlFor, title: string, value: string) => {
  urlFor = what;
  el.urlTitle.textContent = title;
  el.urlInput.value = value;
  el.urlDialog.returnValue = "";
  el.urlDialog.showModal();
};
$("open-url").addEventListener("click", () => askUrl("new", "Open a spec by URL", state.url ?? ""));
$("old-url").addEventListener("click", () => askUrl("old", "Open the old version by URL", state.url ?? ""));
$("old-files").addEventListener("click", () => el.oldFileInput.click());
$("old-folder").addEventListener("click", () => el.oldFolderInput.click());
$("old-change").addEventListener("click", () => setOld(undefined));
el.modeCheck.addEventListener("click", () => switchTo("check"));
el.modeDocs.addEventListener("click", () => switchTo("docs"));
el.modeCompare.addEventListener("click", () => switchTo("compare"));
for (const b of document.querySelectorAll<HTMLButtonElement>("[data-as]")) b.addEventListener("click", () => $(b.dataset["as"] ?? "").click());
el.oldKeep.addEventListener("click", () => {
  if (Object.keys(state.files).length === 0) return toast("Load some files first");
  if (state.url) setOld({ files: {}, url: state.url }, display(state.url));
  else setOld({ files: { ...state.files } }, `${nameOf(Object.keys(state.files))}, before your edits`);
});
el.oldFolderInput.addEventListener("change", async () => {
  if (el.oldFolderInput.files) oldFrom(await readFiles(el.oldFolderInput.files, (f) => f.webkitRelativePath || f.name));
  el.oldFolderInput.value = "";
});
el.oldFileInput.addEventListener("change", async () => {
  if (el.oldFileInput.files) oldFrom(await readFiles(el.oldFileInput.files, (f) => f.name));
  el.oldFileInput.value = "";
});
const showTab = (tab: State["tab"]) => {
  state.tab = tab;
  state.focus = undefined;
  renderIssueList();
  renderGutter();
};
el.tabChanges.addEventListener("click", () => showTab("changes"));
el.tabProblems.addEventListener("click", () => showTab("problems"));
for (const box of el.changeFilters.querySelectorAll("input")) box.addEventListener("change", () => renderIssueList());
el.urlDialog.addEventListener("close", () => {
  if (el.urlDialog.returnValue === "ok" && el.urlInput.value) {
    const url = el.urlInput.value.trim();
    if (urlFor === "new") void loadUrl(url);
    else if (URL.canParse(url)) setOld({ files: {}, url }, display(url));
  }
});
el.folderInput.addEventListener("change", async () => {
  if (el.folderInput.files) load(await readFiles(el.folderInput.files, (f) => f.webkitRelativePath || f.name));
  el.folderInput.value = "";
});
el.fileInput.addEventListener("change", async () => {
  if (el.fileInput.files) load(await readFiles(el.fileInput.files, (f) => f.name));
  el.fileInput.value = "";
});
for (const b of document.querySelectorAll<HTMLButtonElement>("[data-sample]")) {
  b.addEventListener("click", () => void loadSample(b.dataset["sample"] ?? ""));
}

// Drag and drop anywhere on the page. Only the box of the old version takes an old version.
const overOld = (e: DragEvent) => state.mode === "compare" && e.target instanceof Element && e.target.closest("#old-box") !== null;
const notOver = () => [el.drop, el.oldBox, el.newBox].forEach((x) => x.classList.remove("over"));
document.addEventListener("dragover", (e) => {
  e.preventDefault();
  const old = overOld(e);
  el.drop.classList.add("over");
  el.oldBox.classList.toggle("over", old);
  el.newBox.classList.toggle("over", !old);
});
document.addEventListener("dragleave", (e) => {
  if (e.relatedTarget === null) notOver();
});
document.addEventListener("drop", async (e) => {
  e.preventDefault();
  const old = overOld(e);
  notOver();
  if (!e.dataTransfer) return;
  const files = await entriesFromDrop(e.dataTransfer.items);
  if (Object.keys(files).length === 0) {
    const text = e.dataTransfer.getData("text/plain");
    if (/^https?:\/\//.test(text.trim())) return old && URL.canParse(text.trim()) ? setOld({ files: {}, url: text.trim() }, display(text.trim())) : void loadUrl(text.trim());
    if (text) return old ? oldFrom({ "openapi.yaml": text }) : load({ "openapi.yaml": text });
    return toast("No YAML, JSON or GraphQL files in what you dropped");
  }
  if (old) oldFrom(files);
  else load(files);
});

/** With the browser's Back button to where one was. */
function switchTo(mode: State["mode"]) {
  if (mode === state.mode) return;
  setMode(mode);
  const at = mode === "docs" ? entryOf(docsView.operation, docsView.chosen) : { of: description };
  if (mode === "docs") history.pushState(at, "", address());
  else history.replaceState(at, "", address());
}
/** The docs of the operation at the cursor. Elsewhere, the docs as they were. */
el.toDocs.addEventListener("click", async () => {
  // The line is one of the text as it is now
  if (state.edited) {
    clearTimeout(timer);
    await runCheck();
  }
  const line = el.text.value.slice(0, el.text.selectionStart).split("\n").length;
  const found = state.selected === undefined ? undefined : await docsAsk<{ api: string; operation: string } | undefined>({ at: { path: state.selected, line } }).catch(() => undefined);
  if (found === undefined) return switchTo("docs");
  docsOld = false; // `show` asks for the newest
  setMode("docs");
  const several = (state.output?.apis.filter((a) => a.format === "openapi").length ?? 0) > 1;
  history.pushState(entryOf(found.operation, found.api), "", address(found.operation, several ? found.api : undefined));
  await docsView.show(found.operation, found.api);
});
window.addEventListener("popstate", (e) => {
  const at = e.state as ({ docs?: boolean; of?: string } & Opened) | null;
  if (at?.of !== undefined && at.of !== description) {
    const was = before.get(at.of);
    // From before a reload: the address says what it was
    if (was === undefined) return location.reload();
    if ((state.mode === "docs") !== (at.docs === true)) setMode(at.docs === true ? "docs" : "check");
    return load(was.files, { ...was, ...openedOf(at.operation, at.api), back: at.of });
  }
  if (at?.docs !== true) {
    if (state.mode === "docs") setMode("check");
    return;
  }
  if (state.mode !== "docs") setMode("docs");
  void docsView.back(at.operation, at.api);
});

// Light, dark, or as the system is
const THEMES = { auto: "◐ Auto", light: "☀ Light", dark: "☾ Dark" };
type Theme = keyof typeof THEMES;
function setTheme(theme: Theme) {
  document.documentElement.dataset["theme"] = theme;
  const [icon = "", name = ""] = THEMES[theme].split(" ");
  el.theme.replaceChildren(icon, h("span", { class: "label" }, ` ${name}`));
  el.theme.title = `Colours: ${theme === "auto" ? "as your system has them" : theme}`;
  el.theme.setAttribute("aria-label", el.theme.title);
}
const stored = (value?: Theme): string | null => {
  try {
    if (value !== undefined) localStorage.setItem("theme", value);
    return localStorage.getItem("theme");
  } catch {
    return null; // not allowed here
  }
};
el.theme.addEventListener("click", () => {
  const all = Object.keys(THEMES) as Theme[];
  const next = all[(all.indexOf(document.documentElement.dataset["theme"] as Theme) + 1) % all.length] as Theme;
  stored(next);
  setTheme(next);
});
const theme = stored();
setTheme(theme === "light" || theme === "dark" ? theme : "auto");

// A share link pasted into a tab that already has the playground open only changes the hash.
window.addEventListener("hashchange", () => {
  if (location.hash.startsWith("#s=")) location.reload();
});

// ---------- start ----------
el.version.textContent = `Engine ${VERSION}`;
(async () => {
  const params = new URLSearchParams(location.search);
  const url = params.get("url");
  if (location.hash.startsWith("#s=")) {
    const { hash } = location; // loading takes it out
    try {
      const data = (await decodeShare(location.hash.slice(3))) as { files?: Record<string, string>; rules?: string; ruleset?: string; selected?: string; docs?: { operation?: string; api?: string }; old?: OldVersion & { name?: string } };
      if (data.rules) {
        state.rules = el.rules.value = data.rules;
        ($("try") as HTMLDetailsElement).open = true;
      }
      if (data.ruleset === "compliance") {
        state.ruleset = "compliance";
        el.ruleset.value = "compliance";
      }
      if (data.old) setOld({ files: data.old.files ?? {}, ...(data.old.url ? { url: data.old.url } : {}) }, data.old.name ?? "the old version");
      if (data.docs) setMode("docs");
      load(data.files ?? {}, { ...(data.selected ? { select: data.selected } : {}), ...openedOf(data.docs?.operation, data.docs?.api) });
      history.replaceState(history.state, "", location.pathname + hash);
      return;
    } catch {
      toast("That share link is damaged; loaded a sample instead");
    }
  }
  const old = params.get("old");
  if (url && old && URL.canParse(old)) setOld({ files: {}, url: old }, display(old));
  const open = openedOf(params.get("op"), params.get("api"));
  if (params.get("view") === "docs") {
    setMode("docs");
  }
  if (url) return void loadUrl(url, open);
  // ?sample=changes, for links from elsewhere
  const sample = params.get("sample");
  await loadSample([...document.querySelectorAll<HTMLElement>("[data-sample]")].some((b) => b.dataset["sample"] === sample) ? (sample as string) : "petstore", open);
})();
