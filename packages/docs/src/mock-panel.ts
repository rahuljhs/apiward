/** A request to fill in, and what the description makes of it: "Try it" in the documentation. */
import type { MockField, MockForm } from "@apiward/engine";
import { curlOf } from "./curl.ts";
import { h } from "./dom.ts";
import type { Mistake, MockAsk, MockedApi, MockSent } from "./session.ts";

/** What the rest of the page does for the form. */
export interface Page {
  /** The command that does the same outside of this page. */
  command?(api: string): string;
  /** Show a place in the editor. */
  show?(place: Mistake): void;
  /** The address of the real API, for a command that calls it. */
  server?(): string | undefined;
  /** Corrections for what is wrong there. */
  fixes?(place: Mistake): readonly { readonly title: string; apply(): void }[];
}

const MOST_SHOWN = 100_000;
const keyOf = (f: Pick<MockField, "in" | "name">) => `${f.in} ${f.name}`;

export class MockPanel {
  private readonly root: HTMLElement;
  private readonly ask: MockAsk;
  private readonly page: Page;
  private current: { api: string; operation: number; name: string } | undefined;
  private form: MockForm | undefined;
  /** What was typed, for each operation: an edit of the description doesn't take it away. */
  private typed = new Map<string, Map<string, string>>();
  private sent = false;
  private turn = 0;
  private sending = 0;

  private readonly inputs = h("div", { class: "mock-fields" });
  private readonly wants = h("select", { class: "select small", id: "mock-wants" });
  /** Where data comes from. It stays for the next operation. */
  private data: "generated" | "example" = "generated";
  /** Each number gives other data. Without one, an example answers if there is one. */
  private made: number | undefined;
  /** The number for data that isn't the same as what is shown. */
  private next: number | undefined;
  private readonly sources = (
    [
      ["generated", "Generated", "Data that fits the schema, new each time you send"],
      ["example", "Spec example", "The example in the description, the same each time"],
    ] as const
  ).map(([data, label, title]) => {
    const button = h("button", { type: "button", title, "data-from": data }, label);
    button.addEventListener("click", () => {
      this.choose(data);
      void this.send(true);
    });
    return button;
  });
  private readonly go = h("button", { class: "btn primary", type: "submit", id: "mock-send" }, "Send");
  private readonly result = h("div", { id: "mock-result", role: "status" });
  private readonly note = h("div", { class: "problem err", hidden: "" });
  private readonly request: HTMLFormElement;
  private readonly shell = h("code", {});

  constructor(root: HTMLElement, ask: MockAsk, page: Page) {
    this.root = root;
    this.ask = ask;
    this.page = page;
    this.request = h(
      "form",
      { class: "mock-request", novalidate: "" },
      this.inputs,
      h("div", { class: "mock-data", role: "group", "aria-label": "Data of the answer" }, h("span", {}, "Data"), h("div", { class: "codes" }, ...this.sources)),
      h("div", { class: "mock-go" }, h("label", { class: "mock-wants" }, h("span", {}, "Answer with"), this.wants), this.go),
    );
    this.root.replaceChildren(this.note, this.request, this.result, ...(page.command === undefined ? [] : [h("p", { class: "small muted mock-cli" }, "Only this page can call the mock. For your own app, run ", this.shell)]));
    this.request.addEventListener("submit", (e) => {
      e.preventDefault();
      void this.send(true);
    });
    this.wants.addEventListener("change", () => {
      this.made = this.next = undefined;
      // An example that is chosen by its name
      if (this.wants.value.includes("\n")) this.choose("example");
      void this.send(true);
    });
    this.choose(this.data);
  }

  private choose(data: "generated" | "example"): void {
    this.data = data;
    for (const b of this.sources) b.setAttribute("aria-pressed", String(b.dataset["from"] === data));
    if (data === "example") this.made = this.next = undefined;
    else this.wants.value = this.wants.value.split("\n", 1)[0] ?? "";
  }

  /** Something else was loaded. */
  reset(): void {
    this.turn++;
    this.current = undefined;
    this.form = undefined;
    this.sent = false;
    this.typed.clear();
    this.made = this.next = undefined;
    this.wants.value = "";
    this.result.replaceChildren();
  }

  /** Shows this operation and what it answers. */
  async open(api: MockedApi, operation: number): Promise<void> {
    const turn = ++this.turn;
    const o = api.operations[operation];
    const same = this.current?.api === api.id && this.current.name === `${o?.method} ${o?.path}`;
    this.note.hidden = true;
    this.current = o === undefined ? undefined : { api: api.id, operation, name: `${o.method} ${o.path}` };
    this.shell.textContent = this.page.command?.(api.id) ?? "";
    if (!same) {
      this.made = this.next = undefined;
      this.wants.value = "";
      this.result.replaceChildren();
    }
    this.sent = true;
    await this.loadForm(turn);
  }

  private get mine(): Map<string, string> {
    const key = `${this.current?.api} ${this.current?.name}`;
    const known = this.typed.get(key) ?? new Map<string, string>();
    this.typed.set(key, known);
    return known;
  }

  private async loadForm(turn: number): Promise<void> {
    const { current } = this;
    if (current === undefined) return;
    const { form, error } = await this.ask({ form: { api: current.api, operation: current.operation } });
    if (turn !== this.turn) return;
    if (form === undefined) {
      this.note.hidden = false;
      this.note.textContent = error ?? "This operation can't be read.";
      return;
    }
    const same = JSON.stringify(form) === JSON.stringify(this.form) && this.inputs.dataset["of"] === current.name && this.inputs.dataset["api"] === current.api;
    this.form = form;
    this.inputs.dataset["of"] = current.name;
    this.inputs.dataset["api"] = current.api;
    if (!same) {
      this.renderInputs(form);
      this.renderWants(form);
    }
    if (this.sent) await this.send();
  }

  private renderInputs(form: MockForm): void {
    const { mine } = this;
    // Typing continues where it was
    const active = (this.root.getRootNode() as Document | ShadowRoot).activeElement;
    const focused = active instanceof HTMLElement && this.inputs.contains(active) ? active.dataset["key"] : undefined;
    const keep = (key: string, input: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string) => {
      input.dataset["key"] = key;
      input.value = mine.get(key) ?? value;
      input.addEventListener("input", () => mine.set(key, input.value));
    };
    const rows = form.fields.map((f, i) => {
      const input = h("input", { class: "text mono", id: `mock-f${i}`, autocomplete: "off", spellcheck: "false", ...(f.example ? { placeholder: `e.g. ${f.example.slice(0, 80)}` } : {}) });
      keep(keyOf(f), input, f.value);
      return h(
        "div",
        { class: "mock-field", ...(f.about !== undefined ? { title: f.about } : {}) },
        h("label", { for: input.id }, h("span", { class: "mono" }, f.name), f.required && h("span", { class: "req", title: "Required" }, " *"), h("span", { class: "muted small" }, ` ${f.credential === true ? "credentials" : f.in}`)),
        input,
      );
    });
    if (form.bodies.length > 0) {
      const text = h("textarea", { class: "rules mono", id: "mock-body", spellcheck: "false", wrap: "off", "aria-label": "Request body" });
      const type = h("select", { class: "select small", "aria-label": "Type of the body" }, ...form.bodies.map((b) => h("option", {}, b.type)));
      const known = mine.get("type");
      keep("type", type, form.bodies[0]?.type ?? "");
      if (!form.bodies.some((b) => b.type === known) && known !== undefined) (mine.delete("type"), (type.value = form.bodies[0]?.type ?? ""));
      const fill = () => {
        text.dataset["key"] = `body ${type.value}`;
        text.value = mine.get(`body ${type.value}`) ?? form.bodies.find((b) => b.type === type.value)?.value ?? "";
      };
      fill();
      type.addEventListener("change", fill);
      text.addEventListener("input", () => mine.set(`body ${type.value}`, text.value));
      rows.push(h("div", { class: "mock-body" }, h("div", { class: "flex" }, h("span", {}, "Body"), type), text));
    }
    this.inputs.replaceChildren(...rows);
    if (focused !== undefined) this.inputs.querySelector<HTMLElement>(`[data-key="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
  }

  private renderWants(form: MockForm): void {
    const before = this.wants.value;
    const about = (text: string | undefined) => (text === undefined || text === "" ? "" : ` · ${text.split("\n", 1)[0]?.slice(0, 60)}`);
    this.wants.replaceChildren(
      h("option", { value: "" }, "What fits the request"),
      ...form.responses.flatMap((r) => [h("option", { value: String(r.code) }, `${r.name === String(r.code) ? r.code : `${r.code} (${r.name})`}${about(r.about)}`), ...r.examples.map((e) => h("option", { value: `${r.code}\n${e}` }, `${r.code} · example ${e}`))]),
    );
    this.wants.value = [...this.wants.options].some((o) => o.value === before) ? before : "";
  }

  /** `again`: the reader asked for it, so data that is generated is new. */
  private async send(again = false): Promise<void> {
    const { current, form } = this;
    if (current === undefined || form === undefined) return;
    this.sent = true;
    const turn = ++this.sending; // not `turn`: what is being loaded still counts
    const { mine } = this;
    const [code = "", example] = this.wants.value.split("\n");
    const type = mine.get("type") ?? form.bodies[0]?.type;
    const body = form.bodies.find((b) => b.type === type);
    const ask = (made: number | undefined) => this.ask({
      send: {
        api: current.api,
        operation: current.operation,
        fields: form.fields.map((f) => ({ in: f.in, name: f.name, value: mine.get(keyOf(f)) ?? f.value })),
        ...(body !== undefined ? { body: { type: body.type, value: mine.get(`body ${body.type}`) ?? body.value } } : {}),
        prefer: { ...(code !== "" ? { code: Number(code) } : {}), ...(example !== undefined ? { example } : {}), ...(made !== undefined ? { made } : {}) },
      },
    });
    const replaced = () => turn !== this.sending || this.current?.name !== current.name;
    let made = again ? (this.next ?? this.made) : this.made;
    let { sent, error } = await ask(made);
    if (replaced()) return;
    // The first answer says whether there is an example, and which number gives data that fits
    const other = this.data === "generated" ? (made === undefined && sent?.answer.source !== "generated" ? sent?.next : undefined) : undefined;
    if (other !== undefined || (this.data === "example" && sent?.given === true)) {
      made = other;
      ({ sent, error } = await ask(made));
    }
    if (replaced()) return;
    this.made = made;
    if (sent?.next !== undefined) this.next = sent.next;
    if (sent === undefined) this.result.replaceChildren(h("div", { class: "problem err" }, error ?? "This request can't be answered."));
    else this.renderAnswer(current.name.split(" ", 1)[0] ?? "", sent);
    // Also when the answer is the same as before, it is clear that there is one
    if (again && !matchMedia("(prefers-reduced-motion: reduce)").matches) this.result.animate([{ opacity: 0.2 }, { opacity: 1 }], 350);
  }

  /** For a terminal, to send the request to the real API. */
  private curl(method: string, url: string, { headers, body, parts }: MockSent["request"]): HTMLElement {
    const text = curlOf(method, url, headers, body, parts);
    const copy = h("button", { class: "btn small", type: "button" }, "Copy");
    copy.addEventListener("click", () => void navigator.clipboard.writeText(text).then(() => (copy.textContent = "Copied"), () => (copy.textContent = "Select it to copy")));
    return h("details", { class: "small mock-curl" }, h("summary", {}, "Command for the real API (curl)"), h("p", { class: "muted small" }, `With credentials of your own instead of the ones for the mock${parts?.some((p) => p.value === undefined) ? ", and the name of your file after the @" : ""}. `, copy), h("pre", {}, text));
  }

  private renderAnswer(method: string, { url, request, answer, mistake, next }: MockSent): void {
    const { status, headers, body, reason, issues = [], source } = answer;
    const button = (label: string, title: string, run: () => void) => {
      const b = h("button", { class: "btn small", type: "button", title }, label);
      b.addEventListener("click", run);
      return b;
    };
    const from = {
      example: this.data === "generated" ? "An example from the description: there is no schema that data can be generated from" : "An example from the description, the same each time",
      "schema-examples": "From the examples in the schema",
      generated: `Generated from the schema${this.data === "example" ? ", because there is no example" : ""}${next !== undefined ? ". Send again for other data" : ""}`,
    };
    const wrong = status === 500 && source !== undefined && issues.length > 0;
    const place = mistake === undefined ? [] : [this.page.show && button(`Show line ${mistake.line}`, `${mistake.path}, line ${mistake.line}`, () => this.page.show?.(mistake)), ...(this.page.fixes?.(mistake) ?? []).map((f) => button(`Fix: ${f.title}`, "Change it in the editor. Undo works.", () => f.apply()))];
    const server = this.page.server?.();
    const shown = h("pre", { class: "mock-answer", tabindex: "0", "aria-label": "Response body" }, body.length > MOST_SHOWN ? `${body.slice(0, MOST_SHOWN)}\n… (${body.length - MOST_SHOWN} more characters)` : body);
    const headerRows = Object.entries(headers).map(([k, v]) => h("div", {}, h("span", { class: "muted" }, `${k}: `), v));
    this.result.replaceChildren(
      h("div", { class: "mock-line" }, h("span", { class: `badge ${status < 300 ? "b-ok" : status < 400 ? "b-info" : status < 500 ? "b-warn" : "b-err"}` }, String(status)), h("code", {}, `${method} ${url.length > 300 ? `${url.slice(0, 300)}…` : url}`), h("time", { class: "muted small" }, new Date().toLocaleTimeString())),
      // Without a mistake, it is Apiward that can't make data
      ...(wrong && mistake !== undefined ? [h("p", { class: "mock-reason" }, h("strong", {}, "The description has a mistake, so there is no answer."))] : []),
      ...(reason !== undefined ? [h("p", { class: "mock-reason" }, `${reason.charAt(0).toUpperCase()}${reason.slice(1)}${issues.length > 0 ? ":" : "."}`)] : []),
      ...(issues.length > 0 ? [h("ul", { class: "mock-issues" }, ...issues.map((i) => h("li", {}, i.message)))] : []),
      ...(source !== undefined ? [h("div", { class: `mock-from${wrong ? "" : " small"}` }, ...(wrong ? place : [h("span", { class: "muted" }, from[source])]))] : []),
      ...(headerRows.length > 0 ? [h("details", { class: "small mono" }, h("summary", {}, `${headerRows.length} header${headerRows.length === 1 ? "" : "s"}`), ...headerRows)] : []),
      // The problems are listed above already
      body === "" ? h("p", { class: "muted small" }, "No body") : issues.length > 0 ? h("details", { class: "small" }, h("summary", {}, "Body of the answer"), shown) : shown,
      ...(server !== undefined ? [this.curl(method, `${server}${request.target}`, request)] : []),
    );
  }
}
