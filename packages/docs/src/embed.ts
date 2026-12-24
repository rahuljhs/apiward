/** `<apiward-docs>`: the documentation as a part of any page. Importing this defines the element. */
import { HostError, type Host } from "@apiward/engine";
import { reading } from "@apiward/format-openapi/reading";
import { namesFor } from "./apis.ts";
import { COLLECTIONS } from "./collection.ts";
import { h } from "./dom.ts";
import { PAGE, readPage, titleOf, type OwnPage } from "./pages.ts";
import type { ApiwardDocsElement, ApiwardDocsEventMap, DocsApi, DocsExport, DocsOptions, DocsOwnPage } from "./public.ts";
import { withRemote, type Remote } from "./remote.ts";
import { openSession } from "./session.ts";
import { sourceOf } from "./source.ts";
import { DocsView } from "./view.ts";

const TAG = "apiward-docs";
const THEME = "apiward-docs-theme";
const HERE = "mem:///openapi";

// Pages that are first made on a server import this too, where there are no elements
const Base = (globalThis.HTMLElement ?? class {}) as typeof HTMLElement;

async function load(uri: string, headers: Readonly<Record<string, string>> = {}): Promise<string> {
  // A description can name files anywhere, and those servers must not get them
  const ours = new URL(uri).origin === location.origin;
  const res = await fetch(uri, ours ? { headers } : {}).catch(() => undefined);
  if (res === undefined) throw new HostError("io", uri, `${uri} can't be loaded: it is offline, or its server doesn't let this page read it (CORS)`);
  if (!res.ok) throw new HostError(res.status === 404 ? "not-found" : "io", uri, `${uri} answered HTTP ${res.status}`);
  return res.text();
}

/** Between spaces or lines, also with commas. */
const listed = (text: string | null): string[] => (text ?? "").split(/\s+/).map((p) => (p.endsWith(",") ? p.slice(0, -1) : p)).filter((p) => p !== "");

/** The same, but a comma alone is enough. */
const words = (text: string | null): string[] => (text ?? "").split(/[\s,]+/).filter((p) => p !== "");

/** A description to load. */
interface Description {
  readonly name?: string;
  readonly src?: string | null;
  readonly spec?: string | object | undefined;
  readonly server?: string | null;
  readonly mock?: string | null;
}

export class ApiwardDocs extends Base implements ApiwardDocsElement {
  static readonly observedAttributes = ["src", "apis", "api", "operation", "pages", "page", "layout", "theme", "theme-toggle", "export", "try-it", "server", "mock"];
  private view: DocsView | undefined;
  private given: string | object | undefined;
  private sentWith: Readonly<Record<string, string>> = {};
  private own: readonly DocsOwnPage[] | undefined;
  private several: readonly DocsApi[] | undefined;
  /** The one that is shown, or on its way. */
  private shown: string | undefined;
  /** The one that the view was made for. */
  private viewed: string | undefined;
  /** A reader chose another one, which is on its way. */
  private choosing = false;
  /** While both attributes for what is open change. */
  private telling = false;
  private button: HTMLButtonElement | undefined;
  private turn = 0;
  private waiting = false;

  connectedCallback(): void {
    // What was set before this script was there hides the setters
    for (const name of ["src", "spec", "apis", "api", "theme", "operation", "pages", "page", "layout", "themeToggle", "export", "tryIt", "server", "mock", "headers"] as const) {
      if (!Object.hasOwn(this, name)) continue;
      const value: unknown = this[name];
      delete (this as Partial<ApiwardDocs>)[name];
      Object.assign(this, { [name]: value });
    }
    this.recallTheme();
    this.reload();
  }

  attributeChangedCallback(name: string, before: string | null, now: string | null): void {
    if (before === now || this.telling) return;
    if (name === "theme") return this.showTheme();
    if (name === "export") return this.view?.exportFor(this.export);
    if (name === "layout") return this.view?.arrange(this.layout);
    if (name === "pages") this.own = undefined;
    if (name === "apis") this.several = undefined;
    // The first one is there without a name too
    if (name === "api" && this.chosen?.name === this.shown) return;
    const opens = name === "operation" || name === "page";
    // Only one of them is open: the last one that was set
    if (opens && now !== null) this.tellWhat(name === "page" ? `${PAGE}${now}` : now);
    if (!this.isConnected) return;
    if (name === "theme-toggle") this.recallTheme();
    if (!opens) return this.reload();
    const { view, chosen } = this;
    let open = this.wanted;
    if (view !== undefined && chosen !== undefined) {
      // Another one is on its way, and opens it then
      if (this.waiting || chosen.name !== this.viewed) return;
      open = view.same(open);
      this.tellWhat(open);
    }
    if (open !== view?.operation) void view?.open(open, undefined, false);
  }

  private get wanted(): string | undefined {
    return this.page ? `${PAGE}${this.page}` : (this.operation ?? undefined);
  }

  private tellWhat(open: string | undefined): void {
    this.telling = true;
    const page = open?.startsWith(PAGE) === true ? open.slice(PAGE.length) : null;
    // Not with the setters: before the script came, the page can have set properties that are still to be read
    this.put("page", page);
    this.put("operation", page === null ? open : null);
    this.telling = false;
  }

  get src(): string | null {
    return this.getAttribute("src");
  }
  set src(value: string | null) {
    this.put("src", value);
  }
  get spec(): string | object | undefined {
    return this.given;
  }
  set spec(value: string | object | undefined) {
    this.given = value;
    if (this.isConnected) this.reload();
  }
  get theme(): "light" | "dark" | "auto" | null {
    return this.getAttribute("theme") as "light" | "dark" | "auto" | null;
  }
  set theme(value: "light" | "dark" | "auto" | null) {
    this.put("theme", value);
  }
  get operation(): string | null {
    return this.getAttribute("operation");
  }
  set operation(value: string | null) {
    this.put("operation", value);
  }
  get pages(): readonly DocsOwnPage[] {
    return this.own ?? listed(this.getAttribute("pages"));
  }
  set pages(value: readonly DocsOwnPage[] | string | null | undefined) {
    // React and Vue set the property also for what is written like an attribute
    if (typeof value === "string") {
      this.own = undefined;
      this.put("pages", value);
    } else this.own = value ?? undefined;
    if (this.isConnected) this.reload();
  }
  get apis(): readonly DocsApi[] {
    return this.several ?? words(this.getAttribute("apis"));
  }
  set apis(value: readonly DocsApi[] | string | null | undefined) {
    if (typeof value === "string") {
      this.several = undefined;
      this.put("apis", value);
    } else this.several = value ?? undefined;
    if (this.isConnected) this.reload();
  }
  get api(): string | null {
    return this.getAttribute("api");
  }
  set api(value: string | null) {
    this.put("api", value);
  }
  /** Each with a name of its own. */
  private get named(): (Description & { readonly name: string })[] {
    const all = this.apis.map((a): Description => (typeof a === "string" ? { src: a } : a));
    const names = namesFor(all);
    return all.map((a, i) => ({ ...a, name: names[i] ?? "" }));
  }
  /** Without `apis`, there is nothing to choose. A name that isn't there any more is the first one. */
  private get chosen(): (Description & { readonly name: string }) | undefined {
    const all = this.named;
    return all.find((a) => a.name === this.api) ?? all[0];
  }
  get page(): string | null {
    return this.getAttribute("page");
  }
  set page(value: string | null) {
    this.put("page", value);
  }
  get layout(): "docs" | "client" {
    return this.getAttribute("layout") === "client" ? "client" : "docs";
  }
  set layout(value: "docs" | "client") {
    this.put("layout", value);
  }
  /** As a word alone it is all of them, like without it. Anything else that isn't one of them, such as "none", is nothing. */
  get export(): readonly DocsExport[] {
    const all = Object.keys(COLLECTIONS) as DocsExport[];
    const text = this.getAttribute("export")?.trim().toLowerCase();
    if (text === undefined || text === "" || text === "true") return all;
    const wanted = words(text);
    return all.filter((kind) => wanted.includes(kind));
  }
  set export(value: readonly DocsExport[] | boolean | string | null | undefined) {
    this.put("export", value === null || value === undefined ? null : typeof value === "object" ? value.join(" ") || "none" : value === false ? "none" : String(value));
  }
  get themeToggle(): boolean {
    return this.hasAttribute("theme-toggle") && this.getAttribute("theme-toggle") !== "false";
  }
  set themeToggle(value: boolean) {
    this.put("theme-toggle", value ? "" : null);
  }
  get tryIt(): boolean {
    return this.getAttribute("try-it") !== "false";
  }
  set tryIt(value: boolean) {
    this.put("try-it", value ? null : "false");
  }

  get server(): string | null {
    return this.getAttribute("server");
  }
  set server(value: string | null) {
    this.put("server", value);
  }
  get mock(): string | null {
    return this.getAttribute("mock");
  }
  set mock(value: string | null) {
    this.put("mock", value);
  }
  get headers(): Readonly<Record<string, string>> {
    return this.sentWith;
  }
  set headers(value: Readonly<Record<string, string>> | null | undefined) {
    this.sentWith = value ?? {};
    if (this.isConnected) this.reload();
  }
  /** Where requests go, if not to the mock in the page. */
  private get remote(): Remote | undefined {
    const { server = null, mock = null } = this.chosen ?? this;
    const base = server || mock;
    if (!base) return undefined;
    const url = URL.canParse(base, document.baseURI) ? new URL(base, document.baseURI) : undefined;
    if (url === undefined || !/^https?:$/.test(url.protocol)) throw new Error(`${server ? "server" : "mock"} isn't a web address: ${base}`);
    return { base: `${url.origin}${url.pathname}`.replace(/\/+$/, ""), mock: !server, headers: this.sentWith };
  }

  private put(name: string, value: string | null | undefined): void {
    if (value === null || value === undefined) this.removeAttribute(name);
    else this.setAttribute(name, value);
  }

  /** Once, however many things are set at the same time. */
  private reload(): void {
    if (this.waiting) return;
    this.waiting = true;
    queueMicrotask(() => {
      this.waiting = false;
      if (this.isConnected) void this.load();
    });
  }

  private async load(): Promise<void> {
    const turn = ++this.turn;
    const { chosen } = this;
    this.shown = chosen?.name;
    const root = this.shadowRoot ?? this.attachShadow({ mode: "open" });
    try {
      let view: DocsView | undefined;
      // The description doesn't wait for them
      const pages = this.ownPages((i, page) => (view === undefined || turn !== this.turn ? undefined : view.arrived(i, page)));
      const { host, entry } = this.files(chosen ?? { src: this.src, spec: this.given });
      // First on its own: the reason why it can't be loaded would be lost otherwise
      const text = await host.readText(entry);
      const graph = await reading.assemble(entry, { readText: async (uri) => (uri === entry ? text : host.readText(uri)) });
      if (turn !== this.turn) return;
      const mistake = graph.diagnostics.find((d) => (d.severity ?? "error") === "error");
      if (mistake !== undefined || reading.version(graph) === undefined) throw new Error(mistake?.message ?? "This is not a Swagger 2.0 or OpenAPI 3 description.");
      const session = openSession([{ id: "api", pack: reading, graph }], (uri) => uri);
      const problem = session.apis[0]?.problem;
      if (problem !== undefined) throw new Error(problem);
      view = this.fresh(root, session, pages, this.remote);
      await view.refresh();
      if (turn !== this.turn) return;
      const { wanted } = this;
      const open = chosen === undefined ? wanted : view.same(wanted);
      if (open !== undefined) await view.open(open, undefined, false);
      if (turn !== this.turn) return;
      // What was open isn't always there, or has another name
      if (this.choosing || (chosen !== undefined && this.wanted !== view.operation)) {
        this.choosing = false;
        this.tellWhat(view.operation);
        this.tellOpened(chosen?.name);
      }
      const overview = session.docs()[0]?.overview;
      this.tell("apiward-ready", { title: overview?.title ?? "", operations: overview?.operations.map((o) => `${o.method} ${o.path}`) ?? [], api: chosen?.name ?? null });
    } catch (err) {
      if (turn !== this.turn) return;
      const message = err instanceof Error ? err.message : String(err);
      this.fresh(root, openSession([], (uri) => uri)).fail(`The API description can't be shown: ${message}`);
      if (this.choosing) this.tellOpened(chosen?.name);
      this.choosing = false;
      this.tell("apiward-error", { message });
    }
  }

  /** As it looks now, also when the system or the page around decides. */
  private get dark(): boolean {
    const scheme = getComputedStyle(this).colorScheme;
    return scheme.includes("dark") && (!scheme.includes("light") || matchMedia("(prefers-color-scheme: dark)").matches);
  }

  /** What the reader chose before, if there is a button to choose it. */
  private recallTheme(): void {
    if (!this.themeToggle) return;
    try {
      const known = localStorage.getItem(THEME);
      if (known === "light" || known === "dark") this.theme = known;
    } catch {
      // Some pages can't remember anything
    }
  }

  private showTheme(): void {
    if (!this.themeToggle) return;
    const other = this.dark ? "light" : "dark";
    this.toggle.textContent = this.dark ? "☀" : "☾";
    this.toggle.title = `Change to ${other}`;
    this.toggle.setAttribute("aria-label", this.toggle.title);
  }

  /** Made when it is needed: on a server there are no elements. */
  private get toggle(): HTMLButtonElement {
    if (this.button !== undefined) return this.button;
    this.button = h("button", { class: "btn small theme", type: "button" });
    this.button.addEventListener("click", () => {
      const theme = this.dark ? "light" : "dark";
      this.theme = theme;
      try {
        localStorage.setItem(THEME, theme);
      } catch {
        // Then it is for this page only
      }
      this.tell("apiward-theme", { theme });
    });
    matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => this.showTheme());
    return this.button;
  }

  private fresh(root: ShadowRoot, session: ReturnType<typeof openSession>, pages: OwnPage[] = [], remote?: Remote): DocsView {
    const { named, chosen } = this;
    const choosing = root.activeElement?.matches(".apis") === true;
    this.viewed = chosen?.name;
    root.replaceChildren();
    const source = sourceOf(session);
    const server = remote && withRemote(session, source.mock, remote);
    this.view = new DocsView(root, server === undefined ? source : { ...source, mock: server.ask }, {
      ...(remote !== undefined && server !== undefined ? { remote: { base: remote.base, mock: remote.mock, cancel: server.cancel } } : {}),
      withoutTry: !this.tryIt,
      layout: this.layout,
      exports: this.export,
      ...(this.themeToggle ? { corner: this.toggle } : {}),
      pages,
      ...(chosen !== undefined ? {
        choices: {
          names: named.map((a) => a.name),
          chosen: chosen.name,
          choose: (name: string) => {
            this.choosing = true;
            this.put("api", name);
          },
        },
      } : {}),
      opened: (open) => {
        this.tellWhat(open);
        // Not the one that can be on its way
        this.tellOpened(chosen?.name);
      },
    });
    // It is a new list, and people can be going through it with the keyboard
    if (choosing) root.querySelector<HTMLElement>(".apis")?.focus();
    // Not before: the styles that make it light or dark are there now
    this.showTheme();
    return this.view;
  }

  private tellOpened(api: string | undefined): void {
    this.tell("apiward-operation", { operation: this.operation, page: this.page, api: api ?? null });
  }

  /** The ones that are here, and later the others. One that can't be loaded says so when it is opened. */
  private ownPages(arrived: (index: number, page: OwnPage) => void): OwnPage[] {
    const names = new Set<string>();
    const pages = this.pages.map((given): OwnPage => {
      const [title, about] = typeof given === "string" ? [undefined, given] : [given.title, "src" in given ? given.src : given.title];
      let name = about;
      for (let i = 2; names.has(name); i++) name = `${about} (${i})`;
      names.add(name);
      return typeof given === "object" && "text" in given ? readPage(name, given.text, document.baseURI, title, false) : { name, title: title ?? titleOf(about), blocks: [], loading: true };
    });
    for (const [i, given] of this.pages.entries()) {
      if (typeof given === "object" && "text" in given) continue;
      const { name, title } = pages[i] as OwnPage;
      const { src, title: own } = typeof given === "string" ? { src: given, title: undefined } : given;
      const read = async (): Promise<OwnPage> => {
        const address = new URL(src, document.baseURI).href;
        return readPage(name, await load(address), address, own);
      };
      void read()
        .catch((err: unknown): OwnPage => ({ name, title, blocks: [], problem: err instanceof Error ? err.message : String(err) }))
        .then((page) => {
          pages[i] = page;
          arrived(i, page);
        });
    }
    return pages;
  }

  private files({ src, spec: given }: Description): { readonly host: Host; readonly entry: string } {
    if (given !== undefined) {
      const text = typeof given === "string" ? given : JSON.stringify(given);
      const entry = `${HERE}.${/^[\s\uFEFF]*[{[]/.test(text) ? "json" : "yaml"}`;
      return {
        entry,
        host: {
          async readText(uri) {
            if (uri === entry) return text;
            throw new HostError("not-found", uri, "a description that is given as text can't refer to other files");
          },
        },
      };
    }
    if (src === undefined || src === null || src === "") throw new Error("set src to its address, or spec to its text.");
    const entry = new URL(src, document.baseURI).href;
    return {
      entry,
      host: {
        readText: (uri) => load(uri, this.sentWith),
      },
    };
  }

  private tell<K extends keyof ApiwardDocsEventMap>(name: K, detail: ApiwardDocsEventMap[K]["detail"]): void {
    this.dispatchEvent(new CustomEvent(name, { detail, bubbles: true, composed: true }));
  }
}

if (globalThis.customElements !== undefined && customElements.get(TAG) === undefined) customElements.define(TAG, ApiwardDocs);

/** Puts the documentation into an element of the page. */
export function renderDocs(target: Element, options: DocsOptions): ApiwardDocsElement {
  const docs = document.createElement(TAG) as unknown as ApiwardDocsElement;
  if (options.theme !== undefined) docs.theme = options.theme;
  if (options.layout !== undefined) docs.layout = options.layout;
  if (options.export !== undefined) docs.export = options.export;
  if (options.themeToggle !== undefined) docs.themeToggle = options.themeToggle;
  if (options.tryIt !== undefined) docs.tryIt = options.tryIt;
  if (options.server !== undefined) docs.server = options.server;
  if (options.mock !== undefined) docs.mock = options.mock;
  if (options.headers !== undefined) docs.headers = options.headers;
  if (options.pages !== undefined) docs.pages = options.pages;
  if (options.page !== undefined) docs.page = options.page;
  if (options.operation !== undefined) docs.operation = options.operation;
  if (options.spec !== undefined) docs.spec = options.spec;
  if (options.api !== undefined) docs.api = options.api;
  if (options.apis !== undefined) docs.apis = options.apis;
  if (options.src !== undefined) docs.src = options.src;
  target.replaceChildren(docs);
  return docs;
}
