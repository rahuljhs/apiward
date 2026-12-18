/**
 * Playground UI. Everything that touches the page lives here; checks run in
 * worker.ts. User content is only ever put on the page with textContent.
 */
import type { PlainIssue, RunInput, RunOutput } from "./run.ts";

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
  focus?: PlainIssue;
}
const state: State = { files: {}, rules: "", ruleset: "recommended" };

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
};

function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, string> = {}, ...children: (Node | string | undefined | false)[]) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") node.className = v;
    else node.setAttribute(k, v);
  }
  for (const c of children) if (c !== undefined && c !== false) node.append(c);
  return node;
}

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
const pending = new Map<number, (r: { ok: boolean; output?: RunOutput; error?: string }) => void>();
worker.onmessage = (e: MessageEvent<{ ready?: boolean; functions?: string[]; id?: number; ok?: boolean; output?: RunOutput; error?: string }>) => {
  if (e.data.ready) {
    ready = true;
    el.fnList.textContent = (e.data.functions ?? []).join(", ");
    schedule(0);
    return;
  }
  const done = e.data.id === undefined ? undefined : pending.get(e.data.id);
  if (done && e.data.id !== undefined) {
    pending.delete(e.data.id);
    done(e.data as { ok: boolean });
  }
};
worker.onerror = (e) => {
  el.status.textContent = `The engine failed to load: ${e.message}`;
};

let timer = 0;
function schedule(delay = 250) {
  clearTimeout(timer);
  timer = window.setTimeout(runCheck, delay);
}

async function runCheck() {
  if (!ready) return;
  const id = nextId++;
  latest = id;
  const input: RunInput = {
    files: state.url ? {} : state.files,
    ...(state.url ? { url: state.url } : {}),
    recommended: state.ruleset === "recommended",
    useConfig: true,
    rules: state.rules,
    today: new Date().toISOString().slice(0, 10),
  };
  el.status.textContent = "Checking…";
  const result = await new Promise<{ ok: boolean; output?: RunOutput; error?: string }>((resolve) => {
    pending.set(id, resolve);
    worker.postMessage({ id, input, version: VERSION });
  });
  if (id !== latest) return; // a newer check is on its way
  if (!result.ok || result.output === undefined) {
    el.status.textContent = "The check failed";
    el.problems.replaceChildren(h("div", { class: "problem err" }, h("strong", {}, "Apiward crashed. "), "Please report this with the file that caused it.", h("pre", {}, result.error ?? "")));
    return;
  }
  state.output = result.output;
  if (state.url) {
    for (const [uri, text] of Object.entries(result.output.fetched)) if (state.files[uri] === undefined) state.files[uri] = text;
    state.selected ??= state.url;
    renderTree();
    renderEditor();
  }
  renderResults();
  renderTree();
  renderGutter();
  const total = Object.keys(state.files).length;
  el.status.textContent = total === 0 ? "Load a spec to check it" : `Checked ${plural(total, "file")} in ${result.output.ms} ms${result.output.configUsed ? " · using .apiward.yaml" : ""}`;
}

// ---------- loading ----------
function load(files: Record<string, string>, options: { url?: string; select?: string } = {}) {
  state.files = stripCommonFolder(files);
  if (options.url !== undefined) state.url = options.url;
  else delete state.url;
  state.focus = undefined;
  const paths = Object.keys(state.files);
  state.selected = options.select ?? pickEntry(paths);
  history.replaceState(null, "", location.pathname + (options.url ? `?url=${encodeURIComponent(options.url)}` : ""));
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

async function loadSample(name: string) {
  const index = (await (await fetch("samples/index.json")).json()) as Record<string, string[]>;
  const list = index[name] ?? [];
  const files: Record<string, string> = {};
  await Promise.all(list.map(async (p) => (files[p] = await (await fetch(`samples/${name}/${p}`)).text())));
  load(files);
}

async function loadUrl(url: string) {
  try {
    new URL(url);
  } catch {
    toast("That doesn't look like a URL");
    return;
  }
  load({}, { url, select: url });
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
}

function renderNotes() {
  const notes = state.output?.notes ?? [];
  el.notes.replaceChildren(...notes.map((n) => h("div", { class: "note" }, n)));
}

function select(path: string, line?: number) {
  state.selected = path;
  renderTree();
  renderEditor(line);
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

function jumpTo(line: number, column = 1) {
  const offset = offsetOfLine(el.text.value, line) + column - 1;
  el.text.scrollTop = Math.max(0, (line - 1) * LINE - el.text.clientHeight / 3);
  el.text.focus({ preventScroll: true });
  el.text.setSelectionRange(offset, offset);
  paintGutter();
  paintHighlight();
}

function focusFirstIssueAt(line: number) {
  const issue = visibleIssues(true).find((i) => i.path === state.selected && i.line === line);
  if (issue) focusIssue(issue, true);
}

function focusIssue(issue: PlainIssue, scrollList = false) {
  state.focus = issue;
  if (state.selected !== issue.path) select(issue.path, issue.line);
  else jumpTo(issue.line, issue.column);
  for (const card of el.issues.querySelectorAll(".issue.focus")) card.classList.remove("focus");
  const card = el.issues.querySelector(`[data-key="${CSS.escape(keyOf(issue))}"]`);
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
  el.resultsTitle.textContent = out.apis.length === 1 ? `Results · ${out.apis[0]?.id}` : out.apis.length > 1 ? `Results · ${plural(out.apis.length, "API")}` : "Results";
  el.counts.replaceChildren(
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

function renderIssueList() {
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
      h("p", { class: "msg" }, i.message),
      i.why ? h("p", { class: "why" }, i.why) : undefined,
      i.suppressed ? h("p", { class: "small muted" }, `Accepted (${i.suppressed.kind})${i.suppressed.reason ? `: ${i.suppressed.reason}` : ""}`) : undefined,
    );
    card.addEventListener("click", (e) => {
      if ((e.target as HTMLElement).closest("a")) return;
      focusIssue(i);
    });
    card.addEventListener("keydown", (e) => e.key === "Enter" && focusIssue(i));
    frag.append(card);
  }
  if (shown.length > MAX) frag.append(h("div", { class: "empty" }, `Showing the first ${MAX} of ${shown.length}. Download SARIF for all, or use the CLI.`));
  el.issues.replaceChildren(frag);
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
  if (state.url) {
    link = `${location.origin}${location.pathname}?url=${encodeURIComponent(state.url)}`;
  } else {
    const code = await encodeShare({ v: 1, files: state.files, rules: state.rules, ruleset: state.ruleset, selected: state.selected });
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
$("open-url").addEventListener("click", () => {
  el.urlInput.value = state.url ?? "";
  el.urlDialog.showModal();
});
el.urlDialog.addEventListener("close", () => {
  if (el.urlDialog.returnValue === "ok" && el.urlInput.value) void loadUrl(el.urlInput.value.trim());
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

// Drag and drop anywhere on the page.
document.addEventListener("dragover", (e) => {
  e.preventDefault();
  el.drop.classList.add("over");
});
document.addEventListener("dragleave", (e) => {
  if (e.relatedTarget === null) el.drop.classList.remove("over");
});
document.addEventListener("drop", async (e) => {
  e.preventDefault();
  el.drop.classList.remove("over");
  if (!e.dataTransfer) return;
  const files = await entriesFromDrop(e.dataTransfer.items);
  if (Object.keys(files).length === 0) {
    const text = e.dataTransfer.getData("text/plain");
    if (/^https?:\/\//.test(text.trim())) return void loadUrl(text.trim());
    if (text) return load({ "openapi.yaml": text });
    return toast("No YAML, JSON or GraphQL files in what you dropped");
  }
  load(files);
});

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
    try {
      const data = (await decodeShare(location.hash.slice(3))) as { files?: Record<string, string>; rules?: string; ruleset?: string; selected?: string };
      if (data.rules) {
        state.rules = el.rules.value = data.rules;
        ($("try") as HTMLDetailsElement).open = true;
      }
      if (data.ruleset === "compliance") {
        state.ruleset = "compliance";
        el.ruleset.value = "compliance";
      }
      load(data.files ?? {}, data.selected ? { select: data.selected } : {});
      history.replaceState(null, "", location.pathname + location.hash);
      return;
    } catch {
      toast("That share link is damaged; loaded a sample instead");
    }
  }
  if (url) return void loadUrl(url);
  await loadSample("petstore");
})();
