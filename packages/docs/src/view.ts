/** Three panels: the operations, what one of them does, and a form to try it (ADR 0010). */
import type { DocsEntry, DocsMedia, DocsOperation, DocsOverview, DocsParameter, DocsSchema } from "@apiward/engine";
import { COLLECTIONS, type CollectionKind } from "./collection.ts";
import { sameOperation } from "./apis.ts";
import { h } from "./dom.ts";
import { parseMarkdown, safeLink, type Block, type Inline } from "./markdown.ts";
import { PAGE, plain, slugOf, type OwnPage } from "./pages.ts";
import { MockPanel, PARTS, type Page, type Part } from "./mock-panel.ts";
import type { DocumentedApi, MockedApi } from "./session.ts";
import type { DocsSource } from "./source.ts";
import { DOCS_CSS } from "./styles.ts";

export interface DocsPage extends Pick<Page, "show" | "fixes" | "command" | "remote"> {
  /** Another operation was opened, such as "GET /pets", or the first page. */
  opened?(operation: string | undefined, api: string): void;
  /** An address for an operation, if the page has one. */
  href?(operation: string | undefined, api: string): string;
  /** How operations are shown at first. A reader can change it, and that is remembered. */
  readonly layout?: Layout;
  /** The tools to export for. Without it, all of them. */
  readonly exports?: readonly CollectionKind[];
  /** Leave out the form. */
  readonly withoutTry?: boolean;
  /** Pages of the team, below the overview. Their names start with `PAGE` where an operation is opened. */
  readonly pages?: readonly OwnPage[];
  /** Descriptions to choose from, of which only one is loaded. */
  readonly choices?: { readonly names: readonly string[]; readonly chosen: string; choose(name: string): void };
  /** Something next to the title. */
  readonly corner?: Node;
  /** Something of the page, below the search. */
  readonly extra?: Node;
  /** What to say when there is nothing to show. */
  readonly nothing?: string;
}

/** Documentation with a form next to it, or the request and its answer first, as in an API client. */
export type Layout = "docs" | "client";
const LAYOUTS: Readonly<Record<Layout, readonly [string, string]>> = { docs: ["Docs", "The documentation, with a form next to it"], client: ["Client", "The request on top and its answer below, as in an API client"] };
const REMEMBERED = "apiward-docs-layout";
const SPLIT = "apiward-docs-split";

/** More of them are in the list when something more exact is typed. */
const MOST_HITS = 200;
/** Groups are closed at first when there are more operations. */
const MOST_OPEN = 60;

const nameOf = (o: Pick<DocsEntry, "method" | "path">) => `${o.method} ${o.path}`;

export class DocsView {
  private readonly source: DocsSource;
  private readonly page: DocsPage;
  private readonly panel: MockPanel;
  private apis: readonly DocumentedApi[] = [];
  private mocks: readonly MockedApi[] = [];
  private api = "";
  private exports: readonly CollectionKind[] = [];
  private current: string | undefined;
  /** Of the response that is shown. */
  private code: string | undefined;
  private hits: readonly { readonly index: number; readonly text: string }[] = [];
  /** Of the operation that is open. */
  private server: string | undefined;
  /** For what is shown, and for the list: opening something doesn't make a list old that is still on its way. */
  private turn = 0;
  private listTurn = 0;

  private readonly frame = h("div", { class: "docs" });
  private readonly menu = h("button", { class: "btn small", type: "button", "aria-expanded": "false", "aria-controls": "nav" }, "☰ Operations");
  private readonly where = h("span", { class: "muted" });
  private readonly toForm = h("button", { class: "btn small", type: "button" }, "Try it");
  private readonly which = h("select", { class: "apis", "aria-label": "Version or API", hidden: "" });
  private readonly title = h("strong", {});
  private readonly search = h("input", { type: "search", placeholder: "Find an operation", "aria-label": "Find an operation" });
  private readonly list = h("div", { class: "nav-list" });
  private readonly article = h("article", { class: "article" });
  private readonly aside = h("aside", { class: "aside", "aria-label": "Try it" });
  private readonly sheet = h("div", { class: "page" }, this.article, this.aside);

  private layout: Layout = "docs";
  private readonly layouts = (Object.keys(LAYOUTS) as Layout[]).map((layout) => {
    const button = h("button", { type: "button", title: LAYOUTS[layout][1], "data-layout": layout }, LAYOUTS[layout][0]);
    button.addEventListener("click", () => {
      this.arrange(layout);
      try {
        localStorage.setItem(REMEMBERED, layout);
      } catch {
        // Then it is for this page only
      }
      // The overview is the same in both, so that nothing would happen
      const first = this.overview?.operations.find((o) => !o.webhook);
      if (layout === "client" && this.current === undefined && first !== undefined) void this.open(nameOf(first));
    });
    return button;
  });
  /** The address of the request, and its parts: for the layout of a client. */
  private readonly verb = h("span", { class: "verb" });
  private readonly target = h("code", {});
  private readonly bar = h("div", { class: "bar", tabindex: "-1" }, this.verb, this.target);
  private readonly tabs = h("div", { class: "tabs", role: "group", "aria-label": "Parts of the request" });
  /** Between the request and its answer. Without a place of its own, the request has the height that it needs. */
  private readonly split = h("div", { class: "split", role: "separator", tabindex: "0", "aria-orientation": "horizontal", "aria-label": "Height of the request", title: "Drag it, or use the arrow keys. Double-click for the height that fits" });
  private readonly saved = h("span", { role: "status", class: "muted" });
  private readonly foot = h("div", { class: "nav-foot small" });
  /** The operation that the parts belong to. */
  private parted: string | undefined;

  constructor(root: ShadowRoot, source: DocsSource, page: DocsPage = {}) {
    this.source = source;
    this.page = page;
    const css = new CSSStyleSheet();
    css.replaceSync(DOCS_CSS);
    root.adoptedStyleSheets = [css];
    const form = h("div", { class: "mock" });
    this.aside.append(h("h2", {}, "Try it"), h("p", { class: "small muted" }, page.remote === undefined ? "A mock answers, made from the description. Nothing leaves this page." : page.remote.mock ? `The mock at ${page.remote.base} answers.` : `Requests go to ${page.remote.base}, and do there what they say.`), form);
    this.panel = new MockPanel(form, source.mock, {
      ...(page.show ? { show: page.show } : {}),
      ...(page.command ? { command: page.command } : {}),
      ...(page.fixes ? { fixes: page.fixes } : {}),
      ...(page.remote ? { remote: page.remote } : {}),
      server: () => this.server,
      filled: (operation, parts) => this.divide(operation, parts),
      target: (target) => {
        this.target.textContent = `${this.server ?? ""}${target}`;
      },
    });
    this.sheet.prepend(this.bar, this.tabs, this.split);
    this.splitting();
    this.foot.append(
      h("span", { class: "muted" }, "Export for"),
      ...(Object.keys(COLLECTIONS) as CollectionKind[]).map((kind) => {
        const name = COLLECTIONS[kind];
        const button = h("button", { class: "btn small", type: "button", title: `All operations as a collection that ${name} can import`, "data-export": kind }, name);
        button.addEventListener("click", () => void this.save(kind));
        return button;
      }),
      this.saved,
    );
    this.frame.append(
      h("div", { class: "menu" }, this.menu, this.where, this.toForm),
      h("nav", { class: "nav", id: "nav", "aria-label": "Operations" }, h("div", { class: "nav-top" }, h("div", { class: "nav-title" }, h("div", { class: "named" }, this.title, this.which), h("div", { class: "tools" }, page.withoutTry !== true && h("div", { class: "codes layouts", role: "group", "aria-label": "Layout" }, ...this.layouts), page.corner ?? false)), this.search, page.extra ?? false), this.list, this.foot),
      this.sheet,
    );
    root.append(this.frame);
    let layout = page.layout;
    try {
      const known = localStorage.getItem(REMEMBERED);
      if (known === "docs" || known === "client") layout = known;
    } catch {
      // Some pages can't remember anything
    }
    this.arrange(layout ?? "docs");
    if (this.own.length > 0) {
      this.menu.textContent = "☰ Contents";
      for (const name of ["placeholder", "aria-label"]) this.search.setAttribute(name, "Find a page or an operation");
    }
    this.menu.addEventListener("click", () => this.toggle());
    this.toForm.addEventListener("click", () => {
      this.toggle(false);
      this.aside.scrollIntoView();
    });
    this.search.addEventListener("input", () => this.renderList());
    this.exportFor(page.exports ?? (Object.keys(COLLECTIONS) as CollectionKind[]));
    if (page.choices !== undefined) this.choices(page.choices.names, page.choices.chosen);
    this.which.addEventListener("change", () => {
      const { value } = this.which;
      if (page.choices !== undefined) page.choices.choose(value);
      else void this.open(this.same(this.current, value), value);
    });
    this.frame.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && this.frame.classList.contains("open")) (this.toggle(false), this.menu.focus());
    });
  }

  /** The description is another one, or was changed. What was open stays open. */
  async refresh(moved = false): Promise<void> {
    const turn = ++this.listTurn;
    try {
      const [apis, mocks] = await Promise.all([this.source.list(), this.source.mock({ list: true })]);
      if (turn !== this.listTurn) return;
      this.apis = apis;
      this.mocks = mocks.apis ?? [];
    } catch (err) {
      if (turn === this.listTurn) this.fail(err instanceof Error ? err.message : String(err));
      return;
    }
    if (!this.apis.some((a) => a.id === this.api)) this.api = this.apis[0]?.id ?? "";
    if (this.page.choices === undefined) this.choices(this.apis.map((a) => a.id), this.api);
    await this.render(moved);
  }

  private choices(names: readonly string[], chosen: string): void {
    this.which.hidden = names.length < 2;
    this.which.replaceChildren(...names.map((name) => h("option", { value: name }, name)));
    this.which.value = chosen;
    this.which.title = chosen;
  }

  /** Which buttons there are to export a collection. */
  exportFor(kinds: readonly CollectionKind[]): void {
    this.exports = kinds;
    for (const button of this.foot.querySelectorAll<HTMLElement>("[data-export]")) button.hidden = !kinds.includes(button.dataset["export"] as CollectionKind);
    this.foot.hidden = kinds.length === 0 || this.overview?.operations.some((o) => !o.webhook) !== true;
  }

  /** What is open, in another description: the same page, or the same operation if it is there. */
  same(open: string | undefined, api = this.api): string | undefined {
    if (open === undefined || this.own.some((p) => `${PAGE}${p.name}` === open)) return open;
    return sameOperation(this.apis.find((a) => a.id === api)?.overview?.operations ?? [], open);
  }

  /** Something else was loaded. */
  reset(operation?: string, api = ""): void {
    this.current = operation;
    this.api = api;
    this.apis = [];
    this.code = undefined;
    this.search.value = "";
    this.panel.reset();
  }

  private get own(): readonly OwnPage[] {
    return this.page.pages ?? [];
  }

  private async save(kind: CollectionKind): Promise<void> {
    const file = await this.source.collection(this.api, kind).catch(() => undefined);
    const left = file?.skipped.length ?? 0;
    this.saved.textContent = file === undefined ? "This can't be exported." : left > 0 ? `Without ${left} operation${left === 1 ? "" : "s"} that can't be written, or that no longer fit${left === 1 ? "s" : ""}: ${file.skipped.slice(0, 3).join(", ")}${left > 3 ? ", …" : ""}` : "";
    if (file === undefined) return;
    const url = URL.createObjectURL(new Blob([file.text], { type: "application/json" }));
    const link = h("a", { href: url, download: file.name });
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }

  /** How much of the height the request has, in percent. */
  private divideAt(share: number | undefined): void {
    const at = share === undefined || !Number.isFinite(share) ? undefined : Math.min(80, Math.max(12, share));
    if (at === undefined) this.sheet.style.removeProperty("--request");
    else this.sheet.style.setProperty("--request", `${at.toFixed(1)}%`);
    if (at === undefined) this.split.removeAttribute("aria-valuenow");
    else this.split.setAttribute("aria-valuenow", String(Math.round(at)));
    try {
      if (at === undefined) localStorage.removeItem(SPLIT);
      else localStorage.setItem(SPLIT, at.toFixed(1));
    } catch {
      // Then it is for this page only
    }
  }

  private splitting(): void {
    try {
      const known = Number.parseFloat(localStorage.getItem(SPLIT) ?? "");
      if (Number.isFinite(known)) this.divideAt(known);
    } catch {
      // Some pages can't remember anything
    }
    /** The top of what is being divided doesn't move. */
    const share = (y: number) => ((y - this.tabs.getBoundingClientRect().bottom) / this.sheet.clientHeight) * 100;
    let from: number | undefined;
    this.split.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      from = e.clientY - this.split.getBoundingClientRect().top;
      this.split.setPointerCapture(e.pointerId);
    });
    this.split.addEventListener("pointermove", (e) => {
      if (from !== undefined) this.divideAt(share(e.clientY - from));
    });
    for (const end of ["pointerup", "pointercancel"] as const) this.split.addEventListener(end, () => (from = undefined));
    this.split.addEventListener("dblclick", () => this.divideAt(undefined));
    this.split.addEventListener("keydown", (e) => {
      const step = { ArrowUp: -4, ArrowDown: 4 }[e.key];
      if (step === undefined) return;
      e.preventDefault();
      this.divideAt(share(this.split.getBoundingClientRect().top) + step);
    });
  }

  arrange(layout: Layout): void {
    this.layout = this.page.withoutTry === true ? "docs" : layout;
    this.frame.classList.toggle("client", this.layout === "client");
    for (const b of this.layouts) b.setAttribute("aria-pressed", String(b.dataset["layout"] === this.layout));
  }

  private divide(operation: string, parts: Readonly<Record<Part, number>> | undefined): void {
    const names = (Object.keys(PARTS) as Part[]).filter((p) => (parts?.[p] ?? 0) > 0);
    const curl = parts !== undefined && this.server !== undefined;
    const before = this.parted === operation ? this.sheet.dataset["part"] : undefined;
    this.parted = operation;
    const method = operation.split(" ", 1)[0] ?? "";
    this.verb.textContent = method;
    this.verb.className = `verb ${/^[A-Z]+$/.test(method) ? method : ""}`;
    const choose = (part: string) => {
      if (part === "curl") void this.panel.showCommand();
      this.sheet.dataset["part"] = part;
      for (const b of this.tabs.children) b.setAttribute("aria-pressed", String((b as HTMLElement).dataset["part"] === part));
    };
    this.tabs.replaceChildren(
      ...(["docs", ...(curl ? (["curl"] as const) : []), ...names] as const).map((part) => {
        const button = h("button", { type: "button", "data-part": part }, part === "docs" ? "Docs" : part === "curl" ? "curl" : PARTS[part], part !== "docs" && part !== "curl" && part !== "body" && h("span", { class: "muted" }, ` ${parts?.[part]}`));
        button.addEventListener("click", () => choose(part));
        return button;
      }),
    );
    // First what has to be filled in most often
    choose(before === "docs" || (before === "curl" && curl) || names.some((p) => p === before) ? (before as string) : (["body", "params", "auth", "headers"] as const).find((p) => names.includes(p)) ?? "docs");
  }

  /** A page that was on its way. The list stays as the reader has it. */
  arrived(index: number, page: OwnPage): void {
    if (this.own[index] !== page || this.overview === undefined) return;
    const name = `${PAGE}${page.name}`;
    if (this.search.value.trim() !== "") this.renderList();
    else for (const link of this.list.querySelectorAll<HTMLElement>(":scope > .op")) if (link.dataset["operation"] === name) link.textContent = page.title;
    if (this.current !== name) return;
    this.where.textContent = page.title;
    this.article.replaceChildren(...this.ownPage(page));
  }

  get operation(): string | undefined {
    return this.current;
  }

  /** The API that is shown, if there are others. */
  get chosen(): string | undefined {
    return this.apis.length > 1 ? this.api : undefined;
  }

  /** Back to what was open before. Without an API, it is the first one. */
  async back(operation: string | undefined, api: string | undefined): Promise<void> {
    const to = this.apis.some((a) => a.id === api) ? api : this.apis[0]?.id;
    if (operation !== this.current || to !== this.api) await this.open(operation, to, false);
  }

  /** Opens it from what the description has now: it can be newer than the list here. */
  async show(operation: string, api: string): Promise<void> {
    this.current = operation;
    this.api = api;
    this.code = undefined;
    this.search.value = "";
    this.toggle(false);
    await this.refresh(true);
  }

  /** Such as "GET /pets", or nothing for the first page. `tell` is for what a reader does here. */
  async open(operation: string | undefined, api = this.api, tell = true): Promise<void> {
    // The list isn't here yet, and shows this when it comes
    if (this.apis.length === 0) {
      this.current = operation;
      return;
    }
    const other = api !== this.api;
    this.current = operation;
    this.api = api;
    this.code = undefined;
    this.toggle(false);
    if (tell) this.page.opened?.(operation, api);
    if (other) this.search.value = "";
    await this.render(true, other, tell && !other);
  }

  /** Nothing can be shown. */
  fail(message: string): void {
    this.turn++;
    this.title.textContent = "";
    this.list.replaceChildren();
    this.foot.hidden = true;
    this.sheet.classList.add("wide");
    this.aside.hidden = true;
    this.toForm.hidden = true;
    this.article.replaceChildren(h("p", { class: "empty", role: "alert" }, message));
  }

  private toggle(open = !this.frame.classList.contains("open")): void {
    this.frame.classList.toggle("open", open);
    this.menu.setAttribute("aria-expanded", String(open));
    if (open) this.search.focus();
  }

  private get overview(): DocsOverview | undefined {
    return this.apis.find((a) => a.id === this.api)?.overview;
  }

  private async render(moved: boolean, newList = true, focus = false): Promise<void> {
    const { overview } = this;
    if (overview === undefined) return this.fail(this.apis.find((a) => a.id === this.api)?.problem ?? this.page.nothing ?? "There is no OpenAPI description to show.");
    if (this.page.choices === undefined) this.which.value = this.which.title = this.api;
    if (moved) this.saved.textContent = "";
    this.exportFor(this.exports);
    this.title.textContent = overview.title;
    const index = this.current === undefined ? -1 : overview.operations.findIndex((o) => nameOf(o) === this.current);
    const own = index === -1 ? this.own.find((p) => `${PAGE}${p.name}` === this.current) : undefined;
    if (index === -1 && own === undefined) this.current = undefined;
    this.where.textContent = own?.title ?? this.current ?? overview.title;
    if (newList || !moved) {
      this.hits = overview.operations.map((o, i) => ({ index: i, text: `${o.method} ${o.path} ${o.title ?? ""}`.toLowerCase() }));
      this.renderList();
    } else this.mark();
    const turn = ++this.turn;
    const tryIt = index !== -1 && overview.operations[index]?.webhook === false && this.page.withoutTry !== true;
    if (index === -1) {
      this.article.replaceChildren(...(own !== undefined ? this.ownPage(own) : this.firstPage(overview)));
    } else {
      const operation = await this.source.operation(this.api, index);
      if (turn !== this.turn || operation === undefined) return;
      this.server = this.page.remote?.base ?? (operation.servers ?? overview.servers).map((s) => s.url.replace(/\/$/, "")).find((url) => /^https?:\/\//i.test(url));
      this.article.replaceChildren(...this.operationPage(operation));
    }
    this.sheet.classList.toggle("wide", !tryIt);
    this.aside.hidden = !tryIt;
    this.toForm.hidden = !tryIt;
    if (moved) {
      for (const panel of [this.sheet, this.article, this.aside]) panel.scrollTop = 0;
      // Not when the page around this opens something: people can be typing there
      if (focus) (this.layout === "client" && tryIt ? this.bar : this.article.querySelector("h1"))?.focus({ preventScroll: true });
    }
    const mock = this.mocks.find((m) => m.id === this.api);
    if (tryIt && mock !== undefined) await this.panel.open(mock, index);
  }

  // ---------- operations ----------

  private renderList(): void {
    const { overview } = this;
    if (overview === undefined) return;
    const words = this.search.value.toLowerCase().split(/\s+/).filter((w) => w !== "");
    if (words.length > 0) {
      const found = this.hits.filter((hit) => words.every((w) => hit.text.includes(w)));
      const pages = this.own.filter((p) => {
        const text = [p.title, ...p.blocks.map((b) => (b.kind === "h" ? plain(b.list) : ""))].join(" ").toLowerCase();
        return words.every((w) => text.includes(w));
      });
      this.list.replaceChildren(
        ...this.section("Guides", pages.length > 0),
        ...pages.map((p) => this.pageLink(p)),
        ...this.section("API reference", found.length > 0),
        ...found.slice(0, MOST_HITS).map((hit) => this.link(overview, hit.index)),
        ...(found.length === 0 ? (pages.length > 0 ? [] : [h("p", { class: "empty small" }, "No operation has that in its path or title.")]) : found.length > MOST_HITS ? [h("p", { class: "empty small" }, `${found.length - MOST_HITS} more. Type more to find them.`)] : []),
      );
    } else {
      const all = overview.operations.length <= MOST_OPEN;
      const first = this.entry("Overview", undefined, "op first");
      this.list.replaceChildren(
        ...this.section("Guides"),
        first,
        ...this.own.map((p) => this.pageLink(p)),
        ...this.section("API reference", overview.groups.length > 0),
        ...overview.groups.map((group) => {
          // Filled when it is opened: an API can have thousands of operations
          const box = h("details", {}, h("summary", {}, group.name === "" ? (overview.groups.length > 1 ? "Other operations" : "Operations") : group.name));
          const fill = () => {
            if (box.childElementCount === 1) box.append(...group.operations.map((i) => this.link(overview, i)));
          };
          box.addEventListener("toggle", () => box.open && fill());
          if (all || group.operations.some((i) => nameOf(overview.operations[i] as DocsEntry) === this.current)) (fill(), (box.open = true));
          return box;
        }),
      );
    }
    this.mark();
  }

  /** Tells what the team wrote from what the description says. Without pages of the team, there is nothing to tell apart. */
  private section(name: string, any = true): Node[] {
    return any && this.own.length > 0 ? [h("h2", { class: "section" }, name)] : [];
  }

  private pageLink(p: OwnPage): HTMLElement {
    return this.entry(p.title, `${PAGE}${p.name}`, "op first");
  }

  private link(overview: DocsOverview, index: number): HTMLElement {
    const o = overview.operations[index] as DocsEntry;
    return this.entry([h("span", { class: `verb ${/^[A-Z]+$/.test(o.method) ? o.method : ""}` }, o.method === "DELETE" ? "DEL" : o.method), h("span", {}, o.title ?? o.path)], nameOf(o), `op${o.deprecated ? " old" : ""}`);
  }

  private entry(content: string | Node[], operation: string | undefined, name: string): HTMLElement {
    const href = this.page.href?.(operation, this.api);
    const attributes = { class: name, title: operation?.startsWith(PAGE) === true ? "" : (operation ?? ""), "data-operation": operation ?? "" };
    const inside = typeof content === "string" ? [content] : content;
    const node = href === undefined ? h("button", { ...attributes, type: "button" }, ...inside) : h("a", { ...attributes, href }, ...inside);
    node.addEventListener("click", (event) => {
      const e = event as MouseEvent;
      // A new tab or window stays what it is
      if (href !== undefined && (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey)) return;
      e.preventDefault();
      void this.open(operation);
    });
    return node;
  }

  private mark(): void {
    let first: HTMLElement | undefined;
    for (const link of this.list.querySelectorAll<HTMLElement>(".op")) {
      const now = link.dataset["operation"] === (this.current ?? "");
      if (now) (link.setAttribute("aria-current", "page"), (first ??= link));
      else if (link.hasAttribute("aria-current")) link.removeAttribute("aria-current");
    }
    if (first === undefined) return;
    // Only this list: `scrollIntoView` would also scroll the page around the documentation
    const [box, at] = [this.list.getBoundingClientRect(), first.getBoundingClientRect()];
    if (at.top < box.top) this.list.scrollTop -= box.top - at.top;
    else if (at.bottom > box.bottom) this.list.scrollTop += at.bottom - box.bottom;
  }

  // ---------- pages ----------

  private firstPage(o: DocsOverview): Node[] {
    return [
      h("h1", { tabindex: "-1" }, o.title || "API"),
      h("p", { class: "muted small" }, [o.version && `Version ${o.version}`, o.format, `${o.operations.length} operation${o.operations.length === 1 ? "" : "s"}`].filter(Boolean).join(" · ")),
      ...(o.about !== undefined ? [markdown(o.about)] : []),
      ...serverList(o.servers),
      ...(o.security.length > 0 ? [h("h2", {}, "Security"), h("ul", { class: "facts-list" }, ...o.security.map((s) => h("li", {}, h("code", {}, s.name), ` ${s.how}`, s.about !== undefined && h("div", { class: "small" }, markdown(s.about)))))] : []),
      ...o.groups.filter((g) => g.about !== undefined).flatMap((g) => [h("h2", {}, g.name), markdown(g.about as string)]),
      ...aboutList(o),
    ];
  }

  private ownPage(p: OwnPage): Node[] {
    if (p.loading === true) return [h("h1", { tabindex: "-1" }, p.title), h("p", { class: "empty", role: "status" }, "Loading…")];
    if (p.problem !== undefined) return [h("h1", { tabindex: "-1" }, p.title), h("p", { class: "empty", role: "alert" }, `This page can't be shown: ${p.problem}`)];
    const link = (href: string, content: (Node | string)[]): Node => {
      const [address = "", part = ""] = href.split("#", 2);
      const page = p.base?.split("#", 1)[0] === address ? p : this.own.find((o) => o.address === address);
      if (page === undefined) return outside(href, ...content);
      let name = part;
      try {
        name = decodeURIComponent(part);
      } catch {
        // As it is written
      }
      const operation = this.overview?.operations.find((o) => nameOf(o) === name);
      const to = h("button", { type: "button", class: "to" }, ...content);
      to.addEventListener("click", async () => {
        if (operation !== undefined) return this.open(nameOf(operation));
        if (page !== p) await this.open(`${PAGE}${page.name}`);
        if (name !== "") [...this.article.querySelectorAll<HTMLElement>("[data-slug]")].find((e) => e.dataset["slug"] === name)?.scrollIntoView({ block: "start" });
      });
      return to;
    };
    // The second one with the same text is "example-1", as on GitHub
    const slugs = new Map<string, number>();
    const slug = (list: readonly Inline[]): string => {
      const text = slugOf(list);
      let name = text;
      for (let i = slugs.get(text) ?? 0; slugs.has(name); ) (name = `${text}-${++i}`), slugs.set(text, i);
      slugs.set(name, slugs.get(name) ?? 0);
      return name;
    };
    return [h("h1", { tabindex: "-1", ...(p.headed === true ? { "data-slug": slug([p.title]) } : {}) }, p.title), h("div", { class: "md own" }, ...p.blocks.map((b) => blockNode(b, { link, slug })))];
  }

  private operationPage(o: DocsOperation): Node[] {
    const by = (where: string) => o.parameters.filter((p) => p.in === where);
    const known = ["path", "query", "header", "cookie", "formData"];
    const names: Record<string, string> = { path: "In the path", query: "In the query", header: "Headers", cookie: "Cookies", formData: "Form", querystring: "Query" };
    const ins = [...known.filter((k) => by(k).length > 0), ...new Set(o.parameters.map((p) => p.in).filter((k) => !known.includes(k)))];
    const url = o.link && safeLink(o.link.url);
    return [
      h("h1", { tabindex: "-1" }, o.title ?? o.path),
      h("div", { class: "address" }, h("span", { class: `verb ${/^[A-Z]+$/.test(o.method) ? o.method : ""}` }, o.method), h("code", {}, o.path), o.deprecated && h("span", { class: "badge b-warn" }, "deprecated")),
      ...(o.webhook ? [h("p", { class: "small muted" }, "The API sends this request to you.")] : []),
      ...(o.about !== undefined ? [markdown(o.about)] : []),
      ...(url !== undefined ? [h("p", {}, outside(url, o.link?.about ?? "More about this"))] : []),
      ...serverList(o.servers ?? []),
      ...(o.security.some((s) => s.length > 0)
        ? [h("h2", {}, "Security"), h("ul", { class: "facts-list" }, ...o.security.map((s, i) => h("li", {}, i > 0 && "or ", s.length === 0 ? "without credentials" : s.map((x) => `${x.name}: ${x.how}${x.scopes.length > 0 ? ` (${x.scopes.join(", ")})` : ""}`).join(", and "))))]
        : []),
      ...(ins.length > 0 ? [h("h2", {}, "Parameters"), ...ins.flatMap((k) => [h("h3", {}, names[k] ?? k), this.parameters(by(k))])] : []),
      ...(o.body !== undefined ? [h("h2", {}, "Body ", h("span", { class: o.body.required ? "req" : "muted small" }, o.body.required ? "required" : "optional")), ...(o.body.about !== undefined ? [markdown(o.body.about)] : []), this.media(o.body.media)] : []),
      ...(o.responses.length > 0 ? [h("h2", {}, "Responses"), this.responses(o.responses)] : []),
    ];
  }

  private parameters(list: readonly DocsParameter[]): HTMLElement {
    return h("div", { class: "rows" }, ...list.map((p) => this.row(p.name, p.required, { ...p.schema, ...(p.about !== undefined ? { about: p.about } : {}), ...(p.deprecated ? { deprecated: true } : {}) })));
  }

  private responses(list: DocsOperation["responses"]): HTMLElement {
    const box = h("div", {});
    const codes = h("div", { class: "codes", role: "group", "aria-label": "Response" });
    const show = (name: string) => {
      const response = list.find((r) => r.name === name) ?? (list[0] as (typeof list)[number]);
      for (const b of codes.children) b.setAttribute("aria-pressed", String(b.textContent === response.name));
      box.replaceChildren(
        ...(response.about !== undefined ? [markdown(response.about)] : []),
        ...(response.headers.length > 0 ? [h("h3", {}, "Headers"), this.parameters(response.headers)] : []),
        response.media.length > 0 ? this.media(response.media) : h("p", { class: "muted small" }, "No body"),
      );
    };
    codes.append(...list.map((r) => {
      const b = h("button", { type: "button" }, r.name);
      b.addEventListener("click", () => show((this.code = r.name)));
      return b;
    }));
    show(this.code ?? list.find((r) => /^2/.test(r.name))?.name ?? list[0]?.name ?? "");
    return h("div", {}, codes, box);
  }

  private media(list: readonly DocsMedia[]): HTMLElement {
    const box = h("div", {});
    const show = (media: DocsMedia | undefined) => box.replaceChildren(media?.schema === undefined ? h("p", { class: "muted small" }, "The description doesn't say what is in it.") : this.whole(media.schema));
    const pick = h("select", { class: "select small", "aria-label": "Media type" }, ...list.map((m) => h("option", {}, m.type)));
    pick.addEventListener("change", () => show(list[pick.selectedIndex]));
    show(list[0]);
    return h("div", {}, h("div", { class: "media" }, list.length > 1 ? pick : h("code", {}, list[0]?.type ?? "")), box);
  }

  // ---------- schemas ----------

  private whole(schema: DocsSchema): HTMLElement {
    const inside = this.inside(schema);
    return h("div", {}, h("div", { class: "rows" }, h("div", { class: "row" }, h("div", { class: "row-h" }, h("span", { class: "type" }, schema.type)), ...this.details(schema)), ...inside));
  }

  private row(name: string, required: boolean, schema: DocsSchema): HTMLElement {
    const inside = schema.properties !== undefined || schema.variants !== undefined || schema.more !== undefined;
    return h(
      "div",
      { class: "row" },
      h("div", { class: "row-h" }, name !== "" && h("span", { class: "name" }, name), h("span", { class: "type" }, schema.type), required && h("span", { class: "req" }, "required"), schema.access !== undefined && h("span", { class: "badge b-mute" }, schema.access), schema.deprecated === true && h("span", { class: "badge b-warn" }, "deprecated")),
      ...this.details(schema),
      inside && this.later(schema),
    );
  }

  private details(schema: DocsSchema): Node[] {
    const { facts, values, example } = schema;
    return [
      ...(schema.problem !== undefined ? [h("div", { class: "problem err" }, `The description has a mistake here: ${schema.problem}`)] : []),
      ...(schema.about !== undefined ? [markdown(schema.about)] : []),
      ...(values !== undefined ? [h("div", { class: "facts" }, h("span", { class: "small muted" }, values.length === 1 ? "Always" : "One of"), ...values.map((v) => h("code", {}, v)))] : []),
      ...(facts.length > 0 || example !== undefined ? [h("div", { class: "facts" }, ...facts.map((f) => h("code", {}, f)), example !== undefined && h("code", {}, `such as ${example}`))] : []),
      ...(schema.items !== undefined ? [h("div", { class: "each" }, h("span", { class: "small muted" }, "Each item"), ...this.details(schema.items))] : []),
    ];
  }

  private inside(schema: DocsSchema): Node[] {
    return [
      ...(schema.properties ?? []).map((p) => this.row(p.name, p.required, p.schema)),
      ...(schema.variants ?? []).flatMap(({ how, list }) => [h("div", { class: "row small muted" }, `${how}:`), ...list.map((v) => this.row("", false, v))]),
      ...(schema.more !== undefined ? [h("div", { class: "row" }, this.later(schema))] : []),
    ];
  }

  /** What is inside, made when it is opened. */
  private later(schema: DocsSchema): HTMLElement {
    const box = h("details", { class: "more" }, h("summary", {}, schema.variants !== undefined && schema.properties === undefined ? "Show the choices" : "Show what is inside"));
    const { api } = this;
    box.addEventListener("toggle", async () => {
      if (!box.open || box.childElementCount > 1) return;
      const rows = h("div", { class: "rows" });
      box.append(rows);
      const found = schema.more === undefined ? schema : await this.source.schema(api, schema.more);
      rows.replaceChildren(...(found === undefined ? [] : this.inside(found)));
      if (rows.childElementCount === 0) rows.replaceChildren(h("div", { class: "row small muted" }, found?.type ?? "This can't be shown any more. Open the operation again."));
    });
    return box;
  }
}

const serverList = (servers: DocsOverview["servers"]): Node[] =>
  servers.length === 0 ? [] : [h("h2", {}, "Servers"), h("ul", { class: "facts-list" }, ...servers.map((s) => h("li", {}, h("code", {}, s.url), s.about !== undefined && h("div", { class: "small" }, markdown(s.about)))))];

/** Whom to ask, and what is allowed. An address that isn't one for a link is text. */
function aboutList({ contact, license, terms, more }: DocsOverview): Node[] {
  const link = (url: string | undefined, name: string): Node | string => {
    const href = url === undefined ? undefined : safeLink(url);
    // Such as one that starts from the description, whose place isn't known here
    return href !== undefined ? outside(href, name) : url === undefined || url === name ? name : `${name} (${url})`;
  };
  const mailTo = (mail: string): Node | string => {
    try {
      // Only the address: what comes after it could fill in the mail
      return outside(`mailto:${mail.split("@").map(encodeURIComponent).join("@")}`, mail);
    } catch {
      return mail;
    }
  };
  const row = (what: string, ...content: (Node | string)[]) => h("li", {}, h("span", { class: "muted" }, `${what}: `), ...content);
  const mail = contact?.email;
  const who = contact === undefined ? [] : [
    ...(contact.name !== undefined || contact.url !== undefined ? [link(contact.url, contact.name ?? contact.url ?? "")] : []),
    ...(mail !== undefined ? [mailTo(mail)] : []),
  ];
  const rows = [
    ...(who.length > 0 ? [row("Contact", ...who.flatMap((w, i) => (i === 0 ? [w] : [", ", w])))] : []),
    ...(license !== undefined ? [row("Licence", link(license.url, license.name))] : []),
    ...(terms !== undefined ? [row("Terms of service", link(terms, terms))] : []),
    ...(more !== undefined ? [row("More", link(more.url, more.about ?? more.url))] : []),
  ];
  return rows.length === 0 ? [] : [h("h2", {}, "About this API"), h("ul", { class: "facts-list small" }, ...rows)];
}

// ---------- Markdown ----------

const outside = (href: string, ...content: (Node | string)[]) => h("a", { href, target: "_blank", rel: "noopener noreferrer nofollow" }, ...content);

export function markdown(text: string): HTMLElement {
  return h("div", { class: "md" }, ...parseMarkdown(text).map((b) => blockNode(b)));
}

/** For a page of the team. In descriptions all links lead out, and headings have no address. */
interface Own {
  link(href: string, content: (Node | string)[]): Node;
  slug(list: readonly Inline[]): string;
}

function blockNode(b: Block, own?: Own): Node {
  const inline = (n: Inline) => inlineNode(n, own);
  const block = (inner: Block) => blockNode(inner, own);
  switch (b.kind) {
    case "p":
      return h("p", {}, ...b.list.map(inline));
    case "h":
      return own === undefined ? h("h4", {}, ...b.list.map(inline)) : h(b.level <= 2 ? "h2" : b.level === 3 ? "h3" : "h4", { "data-slug": own.slug(b.list) }, ...b.list.map(inline));
    case "code":
      return h("pre", {}, h("code", {}, b.text));
    case "quote":
      return h("blockquote", {}, ...b.blocks.map(block));
    case "rule":
      return h("hr");
    case "list":
      return h(b.ordered ? "ol" : "ul", b.ordered ? { start: String(b.start) } : {}, ...b.items.map((item) => h("li", {}, ...(item.length === 1 && item[0]?.kind === "p" ? item[0].list.map(inline) : item.map(block)))));
    case "table":
      return h("div", { class: "scroll" }, h("table", {}, h("thead", {}, h("tr", {}, ...b.head.map((c) => h("th", {}, ...c.map(inline))))), h("tbody", {}, ...b.rows.map((r) => h("tr", {}, ...r.map((c) => h("td", {}, ...c.map(inline))))))));
  }
}

function inlineNode(n: Inline, own?: Own): Node | string {
  if (typeof n === "string") return n;
  switch (n.kind) {
    case "code":
      return h("code", {}, n.text);
    case "break":
      return h("br");
    case "link":
      {
      const content = n.list.map((i) => inlineNode(i, own));
      return own === undefined ? outside(n.href, ...content) : own.link(n.href, content);
    }
    case "image":
      return h("img", { src: n.src, alt: n.text, loading: "lazy" });
    default:
      return h(n.kind, {}, ...n.list.map((i) => inlineNode(i, own)));
  }
}
