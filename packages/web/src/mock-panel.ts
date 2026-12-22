/** The Mock tab: a request to fill in, and what the description makes of it. */
import type { MockField, MockForm } from "@apiward/engine";
import { h } from "./dom.ts";
import type { MockedApi, MockSend, MockSent } from "./mock.ts";

export interface MockAsk {
  (what: { readonly list: true }): Promise<{ readonly apis?: readonly MockedApi[]; readonly error?: string }>;
  (what: { readonly form: { readonly api: string; readonly operation: number } }): Promise<{ readonly form?: MockForm; readonly error?: string }>;
  (what: { readonly send: MockSend }): Promise<{ readonly sent?: MockSent; readonly error?: string }>;
}

const MOST_SHOWN = 100_000;
const keyOf = (f: Pick<MockField, "in" | "name">) => `${f.in} ${f.name}`;

export class MockPanel {
  private readonly root: HTMLElement;
  private readonly ask: MockAsk;
  /** The command that does the same outside of this page. */
  private readonly command: (api: string | undefined) => string;
  private apis: readonly MockedApi[] = [];
  private current: { api: string; operation: number; name: string } | undefined;
  private form: MockForm | undefined;
  /** What was typed, for each operation: an edit of the description doesn't take it away. */
  private typed = new Map<string, Map<string, string>>();
  private sent = false;
  private turn = 0;
  private sending = 0;

  private readonly picker = h("select", { class: "select", id: "mock-operation" });
  private readonly inputs = h("div", { class: "mock-fields" });
  private readonly wants = h("select", { class: "select small", id: "mock-wants" });
  private readonly dynamic = h("input", { type: "checkbox", id: "mock-dynamic" });
  private readonly go = h("button", { class: "btn primary", type: "submit", id: "mock-send" }, "Send");
  private readonly result = h("div", { id: "mock-result", role: "status" });
  private readonly note = h("div", { class: "problem err", hidden: "" });
  private readonly request: HTMLFormElement;
  private readonly shell = h("code", {});

  constructor(root: HTMLElement, ask: MockAsk, command: (api: string | undefined) => string) {
    this.root = root;
    this.ask = ask;
    this.command = command;
    this.request = h(
      "form",
      { class: "mock-request", novalidate: "" },
      h("label", { class: "sr", for: "mock-operation" }, "Operation"),
      this.picker,
      this.inputs,
      h("div", { class: "mock-go" }, h("label", { class: "mock-wants" }, h("span", {}, "Answer with"), this.wants), h("label", { title: "Also when the description has an example" }, this.dynamic, " made-up data"), this.go),
    );
    this.root.replaceChildren(this.note, this.request, this.result, h("p", { class: "small muted mock-cli" }, "Only this page can call the mock. For your own app, run ", this.shell));
    this.request.addEventListener("submit", (e) => {
      e.preventDefault();
      void this.send();
    });
    this.picker.addEventListener("change", () => {
      const [api = "", operation = "0"] = this.picker.value.split("\n");
      this.choose(api, Number(operation));
      this.sent = false;
      this.wants.value = "";
      this.result.replaceChildren();
      void this.loadForm(++this.turn);
    });
    for (const x of [this.wants, this.dynamic]) x.addEventListener("change", () => void (this.sent && this.send()));
  }

  /** Something else was loaded. */
  reset(): void {
    this.turn++;
    this.current = undefined;
    this.form = undefined;
    this.sent = false;
    this.typed.clear();
    this.dynamic.checked = false;
    this.wants.value = "";
    this.result.replaceChildren();
  }

  /** The description was checked again. */
  async refresh(): Promise<void> {
    const turn = ++this.turn;
    const { apis, error } = await this.ask({ list: true });
    if (turn !== this.turn) return;
    this.apis = apis ?? [];
    const problem = error ?? this.apis.find((a) => a.problem !== undefined)?.problem;
    const all = this.apis.flatMap((a) => a.operations.map((o, i) => ({ api: a, name: `${o.method} ${o.path}`, operation: i, about: o.about })));
    const empty = all.length === 0;
    this.note.hidden = problem === undefined && !empty;
    this.note.textContent = problem ?? "The description has no operations to send a request to.";
    // What was answered stays while something is typed that can't be read
    this.request.hidden = empty;
    if (empty) {
      this.shell.textContent = this.command(undefined);
      this.result.replaceChildren();
      return;
    }
    const old = this.current;
    const now = all.find((o) => o.api.id === old?.api && o.name === old.name) ?? all[0];
    if (now === undefined) return;
    if (old !== undefined && now.name !== old.name) {
      this.sent = false;
      this.result.replaceChildren();
    }
    const option = (o: (typeof all)[number]) => h("option", { value: `${o.api.id}\n${o.operation}`, ...(o.about !== undefined ? { title: o.about } : {}) }, `${o.name.replace(" ", ` ${o.api.base}`)}`);
    this.picker.replaceChildren(...(this.apis.length > 1 ? this.apis.filter((a) => a.operations.length > 0).map((a) => h("optgroup", { label: a.id }, ...all.filter((o) => o.api === a).map(option))) : all.map(option)));
    this.picker.value = `${now.api.id}\n${now.operation}`;
    this.choose(now.api.id, now.operation);
    await this.loadForm(turn);
  }

  private choose(api: string, operation: number): void {
    const o = this.apis.find((a) => a.id === api)?.operations[operation];
    this.current = o === undefined ? undefined : { api, operation, name: `${o.method} ${o.path}` };
    this.shell.textContent = this.command(api);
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
    const focused = document.activeElement instanceof HTMLElement && this.inputs.contains(document.activeElement) ? document.activeElement.dataset["key"] : undefined;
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

  private async send(): Promise<void> {
    const { current, form } = this;
    if (current === undefined || form === undefined) return;
    this.sent = true;
    const turn = ++this.sending; // not `turn`: what is being loaded still counts
    const { mine } = this;
    const [code = "", example] = this.wants.value.split("\n");
    const type = mine.get("type") ?? form.bodies[0]?.type;
    const body = form.bodies.find((b) => b.type === type);
    const { sent, error } = await this.ask({
      send: {
        api: current.api,
        operation: current.operation,
        fields: form.fields.map((f) => ({ in: f.in, name: f.name, value: mine.get(keyOf(f)) ?? f.value })),
        ...(body !== undefined ? { body: { type: body.type, value: mine.get(`body ${body.type}`) ?? body.value } } : {}),
        prefer: { ...(code !== "" ? { code: Number(code) } : {}), ...(example !== undefined ? { example } : {}), dynamic: this.dynamic.checked },
      },
    });
    if (turn !== this.sending || this.current?.name !== current.name) return;
    if (sent === undefined) this.result.replaceChildren(h("div", { class: "problem err" }, error ?? "This request can't be answered."));
    else this.renderAnswer(current.name.split(" ", 1)[0] ?? "", sent);
  }

  private renderAnswer(method: string, { url, answer }: MockSent): void {
    const { status, headers, body, reason, issues = [] } = answer;
    const headerRows = Object.entries(headers).map(([k, v]) => h("div", {}, h("span", { class: "muted" }, `${k}: `), v));
    this.result.replaceChildren(
      h("div", { class: "mock-line" }, h("span", { class: `badge ${status < 300 ? "b-ok" : status < 400 ? "b-info" : status < 500 ? "b-warn" : "b-err"}` }, String(status)), h("code", {}, `${method} ${url.length > 300 ? `${url.slice(0, 300)}…` : url}`)),
      ...(reason !== undefined ? [h("p", { class: "mock-reason" }, `${reason.charAt(0).toUpperCase()}${reason.slice(1)}${issues.length > 0 ? ":" : "."}`)] : []),
      ...(issues.length > 0 ? [h("ul", { class: "mock-issues" }, ...issues.map((i) => h("li", {}, i.message)))] : []),
      ...(headerRows.length > 0 ? [h("details", { class: "small mono" }, h("summary", {}, `${headerRows.length} header${headerRows.length === 1 ? "" : "s"}`), ...headerRows)] : []),
      body === "" ? h("p", { class: "muted small" }, "No body") : h("pre", { class: "mock-answer", tabindex: "0", "aria-label": "Response body" }, body.length > MOST_SHOWN ? `${body.slice(0, MOST_SHOWN)}\n… (${body.length - MOST_SHOWN} more characters)` : body),
    );
  }
}
