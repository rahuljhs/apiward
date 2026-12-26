import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Server } from "../src/lsp/server.ts";
import { readMessages, writeMessage, type Message } from "../src/lsp/rpc.ts";

const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const cleanup: (() => void)[] = [];
after(() => cleanup.forEach((f) => f()));

function folder(files: Record<string, string>): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "apiward lsp-"))); // a space: editors escape it
  cleanup.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

interface Diagnostic { code?: string; message: string; severity: number; range: { start: { line: number; character: number }; end: { line: number; character: number } } }

/** A minimal editor. */
class Editor {
  readonly proc: ChildProcess;
  readonly diagnostics = new Map<string, Diagnostic[]>();
  readonly messages: Message[] = [];
  private waiting: (() => void)[] = [];
  private nextId = 1;
  constructor() {
    this.proc = spawn(process.execPath, [MAIN, "lsp", "--stdio"], { stdio: ["pipe", "pipe", "inherit"] });
    cleanup.push(() => this.proc.kill());
    readMessages(this.proc.stdout!, (m) => {
      this.messages.push(m);
      const p = m.params as any;
      if (m.method === "textDocument/publishDiagnostics") this.diagnostics.set(p.uri, p.diagnostics);
      for (const w of this.waiting.splice(0)) w();
    }, (e) => { throw e; });
  }
  notify(method: string, params: unknown): void {
    writeMessage(this.proc.stdin!, { method, params });
  }
  async request(method: string, params: unknown): Promise<any> {
    const id = this.nextId++;
    writeMessage(this.proc.stdin!, { id, method, params });
    const reply = await this.until(() => this.messages.find((m) => m.id === id && m.method === undefined), method);
    if (reply.error) throw new Error(reply.error.message);
    return reply.result;
  }
  async until<T>(what: () => T | undefined | false, label: string): Promise<T> {
    const limit = Date.now() + 20_000;
    for (;;) {
      const v = what();
      if (v !== undefined && v !== false) return v;
      if (Date.now() > limit) throw new Error(`timed out: ${label}\n${JSON.stringify([...this.diagnostics], null, 1)}`);
      await new Promise<void>((resolve) => { const t = setTimeout(resolve, 500); this.waiting.push(() => { clearTimeout(t); resolve(); }); });
    }
  }
  codes(uri: string): string[] | undefined {
    return this.diagnostics.get(uri)?.map((d) => d.code ?? d.message);
  }
  async start(options: Record<string, unknown> = {}): Promise<any> {
    const r = await this.request("initialize", { processId: null, rootUri: null, capabilities: { workspace: { didChangeWatchedFiles: { dynamicRegistration: true }, workspaceEdit: { documentChanges: true, resourceOperations: ["create"] } } }, initializationOptions: options });
    this.notify("initialized", {});
    return r;
  }
  open(uri: string, text: string): void {
    this.notify("textDocument/didOpen", { textDocument: { uri, languageId: "yaml", version: 1, text } });
  }
  change(uri: string, text: string): void {
    this.notify("textDocument/didChange", { textDocument: { uri, version: 2 }, contentChanges: [{ text }] });
  }
  async stop(): Promise<number | null> {
    await this.request("shutdown", null);
    const exit = new Promise<number | null>((r) => this.proc.once("exit", r));
    this.notify("exit", null);
    return exit;
  }
}

const url = (dir: string, name: string) => pathToFileURL(join(dir, name)).href;
const CONFIG = "extends: []\napis:\n  shop: { entry: openapi.yaml }\n";
const SPEC = `openapi: 3.1.0
info: { title: Shop, version: 1.0.0 }
paths:
  /pets:
    get:
      responses:
        "200":
          description: OK
          content:
            application/json:
              schema: { $ref: "schemas.yaml#/Pet" }
`;
const SCHEMAS = "Pet:\n  type: object\n  properties:\n    name: { type: string }\n";

test("messages survive any chunking, and non-ASCII text", async () => {
  const wire = new PassThrough();
  const got: Message[] = [];
  readMessages(wire, (m) => got.push(m), (e) => { throw e; });
  const bytes: Buffer[] = [];
  const out = new PassThrough();
  out.on("data", (b: Buffer) => bytes.push(b));
  writeMessage(out, { method: "a", params: "žluťoučký 🐴" });
  writeMessage(out, { method: "b", params: "x".repeat(1000) });
  await new Promise((r) => setImmediate(r));
  for (const b of Buffer.concat(bytes)) wire.write(Buffer.from([b]));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(got.map((m) => [m.method, m.params]), [["a", "žluťoučký 🐴"], ["b", "x".repeat(1000)]]);
});

test("a project is checked as typed, across files, and cleared on close", async () => {
  const dir = folder({ ".apiward.yaml": CONFIG, "openapi.yaml": SPEC, "schemas.yaml": SCHEMAS });
  const e = new Editor();
  const init = await e.start();
  assert.equal(init.capabilities.textDocumentSync.change, 1);
  await e.until(() => e.messages.find((m) => m.method === "client/registerCapability"), "watch files");
  const spec = url(dir, "openapi.yaml");
  const schemas = url(dir, "schemas.yaml");
  e.open(spec, SPEC.replace("description: OK", "descriptio: OK"));
  const found = await e.until(() => (e.diagnostics.get(spec)?.length ? e.diagnostics.get(spec) : undefined), "unsaved mistake");
  assert.ok(found.every((d) => d.severity >= 1 && d.range.start.line === d.range.end.line), JSON.stringify(found));
  e.change(spec, SPEC);
  await e.until(() => e.diagnostics.get(spec)?.length === 0, "fixed");

  // A mistake in a shared file that is open but not the entry
  e.open(schemas, SCHEMAS.replace("type: object", "type: objekt"));
  const inSchemas = await e.until(() => (e.diagnostics.get(schemas)?.length ? e.diagnostics.get(schemas) : undefined), "mistake in the other file");
  assert.equal(inSchemas[0]?.range.start.line, 1);
  // Closing without saving goes back to the file on disk
  e.notify("textDocument/didClose", { textDocument: { uri: schemas } });
  await e.until(() => e.diagnostics.get(schemas)?.length === 0, "unsaved edits dropped");
  // Changed on disk by something else
  writeFileSync(join(dir, "schemas.yaml"), SCHEMAS.replace("type: object", "type: 5"));
  e.notify("workspace/didChangeWatchedFiles", { changes: [{ uri: schemas, type: 2 }] });
  await e.until(() => (e.diagnostics.get(schemas)?.length ?? 0) > 0, "changed on disk");
  // Last file of the project closed: nothing left behind
  e.notify("textDocument/didClose", { textDocument: { uri: spec } });
  await e.until(() => e.diagnostics.get(schemas)?.length === 0, "cleared");
  assert.equal(await e.stop(), 0);
});

test("config: errors are shown in it, and a saved fix applies", async () => {
  const dir = folder({ ".apiward.yaml": "apis:\n  shop: { entri: openapi.yaml }\n", "openapi.yaml": SPEC.replace("description: OK", "descriptio: OK"), "schemas.yaml": SCHEMAS });
  const config = url(dir, ".apiward.yaml");
  const spec = url(dir, "openapi.yaml");
  const e = new Editor();
  await e.start();
  e.open(spec, SPEC.replace("description: OK", "descriptio: OK"));
  const bad = await e.until(() => (e.diagnostics.get(config)?.length ? e.diagnostics.get(config) : undefined), "config error");
  assert.match(bad.map((d) => d.message).join(), /entri/);
  writeFileSync(join(dir, ".apiward.yaml"), CONFIG);
  e.notify("workspace/didChangeWatchedFiles", { changes: [{ uri: config, type: 2 }] });
  await e.until(() => e.diagnostics.get(config)?.length === 0 && (e.diagnostics.get(spec)?.length ?? 0) > 0, "fixed config");
  // An entry that doesn't exist is marked on the API's name
  writeFileSync(join(dir, ".apiward.yaml"), CONFIG.replace("openapi.yaml", "gone.yaml"));
  e.notify("workspace/didChangeWatchedFiles", { changes: [{ uri: config, type: 2 }] });
  const gone = await e.until(() => (e.diagnostics.get(config)?.length ? e.diagnostics.get(config) : undefined), "missing entry");
  assert.deepEqual(gone[0]?.range, { start: { line: 2, character: 2 }, end: { line: 2, character: 6 } });
  await e.stop();
});

test("without a project: OpenAPI files get the recommended rules, other files nothing", async () => {
  const dir = folder({ "schemas.yaml": SCHEMAS });
  const e = new Editor();
  await e.start();
  const other = url(dir, "compose.yaml");
  const spec = url(dir, "api.yaml");
  e.open(other, "services:\n  web: { image: nginx }\n");
  e.open(spec, SPEC);
  const codes = await e.until(() => (e.codes(spec)?.length ? e.codes(spec) : undefined), "recommended");
  assert.ok(codes.some((c) => c.startsWith("apiward/")), codes.join());
  assert.deepEqual(e.diagnostics.get(other) ?? [], []);
  await e.stop();
});

test("a waiver in a description that can't be used is shown at its place", async () => {
  const dir = folder({});
  const e = new Editor();
  await e.start();
  const spec = url(dir, "api.yaml");
  e.open(spec, `openapi: 3.1.0\ninfo: { title: T, version: "1" }\nx-apiward-waive: [{ rule: apiward/servers-defined, reason: x, expire: 2027-01-01 }]\npaths: {}\n`);
  const found = await e.until(() => e.diagnostics.get(spec)?.find((d) => /ignored waiver/.test(d.message)), "the waiver");
  assert.match(found.message, /unknown field "expire"; did you mean "expires"\?/);
  assert.equal(found.range.start.line, 2);
  await e.stop();
});

test("go to the definition of a $ref, in this file and another", async () => {
  const text = SPEC.replace('"schemas.yaml#/Pet"', '"#/components/schemas/Pet"') + "components:\n  schemas:\n    Pet: { $ref: \"schemas.yaml#/Pet\" }\n";
  const dir = folder({ "api.yaml": text, "schemas.yaml": SCHEMAS });
  const e = new Editor();
  await e.start();
  const uri = url(dir, "api.yaml");
  e.open(uri, text);
  const lines = text.split("\n");
  const jump = (needle: string) => {
    const line = lines.findIndex((l) => l.includes(needle));
    return e.request("textDocument/definition", { textDocument: { uri }, position: { line, character: lines[line]!.indexOf(needle) + 3 } });
  };
  const local = await jump("#/components/schemas/Pet");
  assert.equal(local.uri, uri);
  assert.deepEqual(local.range.start, { line: lines.findIndex((l) => l.startsWith("    Pet:")), character: 4 });
  const remote = await jump("schemas.yaml#/Pet");
  assert.equal(remote.uri, url(dir, "schemas.yaml"));
  assert.deepEqual(remote.range, { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } });
  assert.equal(await jump("title: Shop"), null);
  await e.stop();
});

test("never writes a lock file, and skips rule modules in an untrusted folder", async () => {
  const dir = folder({
    ".apiward.yaml": `${CONFIG.replace("[]", "[npm:acme-rules@^1.0.0]")}rules:\n  acme/mod: { module: ./rule.ts }\n`,
    "rule.ts": "throw new Error('ran');\n",
    "openapi.yaml": SPEC.replace("description: OK", "descriptio: OK"),
    "schemas.yaml": SCHEMAS,
    "node_modules/acme-rules/package.json": JSON.stringify({ name: "acme-rules", version: "1.0.0" }),
    "node_modules/acme-rules/apiward-pack.yaml": "name: acme-rules\nversion: 1.0.0\nrules: {}\n",
  });
  const e = new Editor();
  await e.start({ trusted: false });
  const spec = url(dir, "openapi.yaml");
  e.open(spec, SPEC.replace("description: OK", "descriptio: OK"));
  await e.until(() => (e.diagnostics.get(spec)?.length ?? 0) > 0 || (e.diagnostics.get(url(dir, ".apiward.yaml"))?.length ?? 0) > 0, "checked");
  assert.deepEqual(e.diagnostics.get(url(dir, ".apiward.yaml")) ?? [], []);
  assert.ok(e.messages.some((m) => m.method === "window/logMessage" && /isn't trusted/.test((m.params as any).message)));
  assert.equal(existsSync(join(dir, "apiward.lock")), false);
  await e.stop();
});

test("an API with a rule set gets its rules, also after the configuration changes", async () => {
  const config = "extends: []\nrulesets: { gw: { extends: [apiward:kong] } }\napis:\n  shop: { entry: openapi.yaml, ruleset: gw }\n  other: { entry: other.yaml }\n";
  const text = SPEC.replace(/^servers:.*\n(?: .*\n)*/m, "");
  const dir = folder({ ".apiward.yaml": config, "openapi.yaml": text, "other.yaml": text, "schemas.yaml": SCHEMAS });
  const e = new Editor();
  await e.start();
  const [spec, other, setup] = ["openapi.yaml", "other.yaml", ".apiward.yaml"].map((n) => url(dir, n)) as [string, string, string];
  e.open(spec, text);
  const kong = (uri: string) => (e.diagnostics.get(uri) ?? []).filter((d) => String(d.code).startsWith("kong/")).length;
  await e.until(() => kong(spec) > 0, "the rules of the set");
  assert.equal(kong(other), 0);
  writeFileSync(join(dir, ".apiward.yaml"), config.replace(", ruleset: gw", ""));
  e.notify("workspace/didChangeWatchedFiles", { changes: [{ uri: setup, type: 2 }] });
  await e.until(() => kong(spec) === 0, "the rules are gone");
  await e.stop();
});

test("a decK file that an API names is checked as it is edited", async () => {
  const text = SPEC.replace(/^servers:.*\n(?: .*\n)*/m, "");
  const dir = folder({ ".apiward.yaml": "extends: [apiward:kong]\napis:\n  shop: { entry: openapi.yaml, kong: [plugins.yaml] }\n", "openapi.yaml": text, "schemas.yaml": SCHEMAS, "plugins.yaml": "plugins: []\n" });
  const e = new Editor();
  await e.start();
  const plugins = url(dir, "plugins.yaml");
  e.open(plugins, "plugins:\n  - name: rate-limitng\n");
  const codes = () => (e.diagnostics.get(plugins) ?? []).map((d) => d.code);
  await e.until(() => codes().includes("kong/plugin-name"), "the mistake in the file");
  await e.stop();
});

test("closing a file while it is being checked leaves nothing behind", async () => {
  const text = SPEC.replace("description: OK", "descriptio: OK");
  const dir = folder({ ".apiward.yaml": CONFIG, "openapi.yaml": text, "schemas.yaml": SCHEMAS });
  const spec = url(dir, "openapi.yaml");
  const sent: Message[] = [];
  const server = new Server((m) => sent.push(m), 0);
  const last = () => (sent.filter((m) => m.method === "textDocument/publishDiagnostics" && (m.params as any).uri === spec).at(-1)?.params as any)?.diagnostics ?? [];
  const finished = () => sent.some((m) => ((m.params as any)?.diagnostics?.length ?? 0) > 0);
  const limit = Date.now() + 120_000; // Windows in CI needs 25 seconds, and this is not about speed
  // Close later and later, at every stage of a check, until one finishes before the close
  for (let turns = 0; !finished(); turns = Math.ceil(turns * 1.1) + 1) {
    assert.ok(Date.now() < limit, "no check finished");
    await server.handle({ method: "textDocument/didOpen", params: { textDocument: { uri: spec, text } } });
    for (let i = 0; i < turns && !finished(); i++) await new Promise((r) => (i % 8 === 7 ? setTimeout(r, 1) : setImmediate(r)));
    await server.handle({ method: "textDocument/didClose", params: { textDocument: { uri: spec } } });
    do await new Promise((r) => setTimeout(r, 10)); while ((server as unknown as { running: boolean }).running);
    assert.deepEqual(last(), [], `closed after ${turns} turns`);
  }
  server.stop();
});

test("quick fixes: for the text in the editor, at the cursor", async () => {
  const text = SPEC.replace("description: OK", "descriptio: OK");
  const dir = folder({ ".apiward.yaml": CONFIG, "openapi.yaml": SPEC, "schemas.yaml": SCHEMAS });
  const uri = url(dir, "openapi.yaml");
  const e = new Editor();
  await e.start();
  e.open(uri, text);
  const [found] = await e.until(() => (e.diagnostics.get(uri)?.length ? e.diagnostics.get(uri) : undefined), "checked");
  const ask = (range: unknown, only?: string[]) => e.request("textDocument/codeAction", { textDocument: { uri }, range, context: { diagnostics: [], ...(only && { only }) } });
  const [fix] = await ask(found!.range);
  assert.equal(fix.title, 'Rename to "description"');
  const line = text.split("\n").findIndex((l) => l.includes("descriptio:"));
  assert.deepEqual(fix.edit, { changes: { [uri]: [{ range: { start: { line, character: 10 }, end: { line, character: 20 } }, newText: "description" }] } });
  assert.deepEqual(await ask({ start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }), [], "elsewhere");
  assert.deepEqual(await ask(found!.range, ["refactor"]), [], "another kind");
  e.change(uri, `# new line\n${text}`);
  const late = await ask(found!.range);
  assert.ok(late.length === 0 || late[0].edit.changes[uri][0].range.start.line === line + 1, "never an edit for old text");
  await e.stop();
});

test("hover: what a $ref points to, and what a rule is", async () => {
  const config = `${CONFIG}rules:\n  apiward/operation-id: off\n`;
  const dir = folder({ ".apiward.yaml": config, "openapi.yaml": SPEC, "schemas.yaml": `Box:\n  inner:\n    Pet: { type: string }\n${SCHEMAS}` });
  const e = new Editor();
  await e.start();
  const uri = url(dir, "openapi.yaml");
  e.open(uri, SPEC);
  e.open(url(dir, ".apiward.yaml"), config);
  const hover = (u: string, text: string, needle: string) => {
    const line = text.split("\n").findIndex((l) => l.includes(needle));
    return e.request("textDocument/hover", { textDocument: { uri: u }, position: { line, character: text.split("\n")[line]!.indexOf(needle) + 2 } });
  };
  const ref = await hover(uri, SPEC, "schemas.yaml#/Pet");
  assert.equal(ref.contents.value, "**Pet** in schemas.yaml\n\n```yaml\ntype: object\nproperties:\n  name: { type: string }\n```");
  const rule = await hover(url(dir, ".apiward.yaml"), config, "apiward/operation-id");
  assert.match(rule.contents.value, /^\*\*apiward\/operation-id\*\* · design · warn by default\n\nSDK generators[^]*\[Documentation\]\(https:/);
  assert.equal(await hover(uri, SPEC, "title: Shop"), null);
  await e.stop();
});

// ---------------------------------------------------------------------------
// Breaking changes

function repo(files: Record<string, string>): { dir: string; git: (...args: string[]) => string } {
  const dir = folder(files);
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-qm", "first");
  return { dir, git };
}

const API = `openapi: 3.1.0
info: { title: Shop, version: 1.0.0 }
paths:
  /pets:
    get:
      parameters:
        - { name: limit, in: query, schema: { type: integer } }
        - { name: sort, in: query, schema: { type: string, enum: [a, b] } }
      responses:
        "200":
          description: OK
          content:
            application/json:
              schema: { $ref: "schemas.yaml#/Pet" }
    delete:
      responses:
        "204": { description: Gone }
`;
const PET = "Pet:\n  type: object\n  required: [name]\n  properties:\n    name: { type: string }\n    age: { type: integer }\n";
const only = (e: Editor, uri: string, code: string) => e.diagnostics.get(uri)?.filter((d) => d.code === code) ?? [];

test("breaking changes are shown where the edit is, and clear when it is undone", async () => {
  const { dir } = repo({ ".apiward.yaml": CONFIG, "openapi.yaml": API, "schemas.yaml": PET });
  const e = new Editor();
  await e.start();
  const [api, schemas] = [url(dir, "openapi.yaml"), url(dir, "schemas.yaml")];
  e.open(api, API);
  e.open(schemas, PET);
  // Removed: on the path that is still there
  e.change(api, API.slice(0, API.indexOf("    delete:")));
  const [gone] = await e.until(() => only(e, api, "operation-removed").length > 0 && only(e, api, "operation-removed"), "a removed operation");
  assert.equal(gone!.severity, 2);
  assert.deepEqual(gone!.range, { start: { line: 3, character: 2 }, end: { line: 3, character: 7 } });
  assert.match(gone!.message, /DELETE \/pets[^]*Compared with main\.[^]*- \{ change: operation-removed, api: shop, subject: "DELETE \/pets", reason: "…" \}/);
  // Changed in another file
  e.change(schemas, PET.replace("age: { type: integer }", "age: { type: string }"));
  const [changed] = await e.until(() => (e.diagnostics.get(schemas)?.length ?? 0) > 0 && e.diagnostics.get(schemas), "a changed type");
  assert.equal(changed!.range.start.line, 5);
  // Half-typed text isn't a removal
  e.change(api, API.replace("    delete:", "    delete: [\n"));
  await e.until(() => e.codes(api)?.some((c) => /parse|syntax|yaml/.test(c)), "a syntax error");
  assert.deepEqual(only(e, api, "operation-removed"), []);
  e.change(api, API);
  e.change(schemas, PET);
  await e.until(() => e.codes(api)?.length === 0 && e.codes(schemas)?.length === 0, "all clear");
  await e.stop();
});

test("an API that is too large to compare is in the log, not shown as unchanged", async () => {
  const { dir } = repo({ ".apiward.yaml": CONFIG, "openapi.yaml": API, "schemas.yaml": PET });
  const e = new Editor();
  await e.start();
  e.open(url(dir, "openapi.yaml"), API);
  e.open(url(dir, "schemas.yaml"), PET);
  e.change(url(dir, "schemas.yaml"), `Pet:\n  allOf:\n${"    - type: object\n".repeat(2100)}`);
  await e.until(() => e.messages.some((m) => m.method === "window/logMessage" && /breaking changes aren't shown: .* more than 2000 parts/.test((m.params as any).message)), "the reason in the log");
  await e.stop();
});

test("a change inside a list is shown at that item, also when the list shifted", async () => {
  const { dir } = repo({ ".apiward.yaml": CONFIG, "openapi.yaml": API, "schemas.yaml": PET });
  const e = new Editor();
  await e.start();
  const api = url(dir, "openapi.yaml");
  e.open(api, API.replace(/.*name: limit.*\n/, "").replace("enum: [a, b]", "enum: [a]"));
  const found = await e.until(() => (e.diagnostics.get(api)?.length ?? 0) >= 2 && e.diagnostics.get(api), "both changes");
  assert.deepEqual(found.map((d) => [d.code, d.range.start.line]).sort(), [["enum-value-removed", 6], ["request-parameter-removed", 4]]);
  await e.stop();
});

test("the comparison is with where the branch began, and follows commits; accepted changes are not shown", async () => {
  const { dir, git } = repo({ ".apiward.yaml": CONFIG, "openapi.yaml": API, "schemas.yaml": PET });
  const without = API.slice(0, API.indexOf("    delete:"));
  // Main moves on: what it adds isn't removed by this branch
  git("branch", "work");
  writeFileSync(join(dir, "openapi.yaml"), `${API}  /new:\n    get: { responses: { "200": { description: OK } } }\n`);
  git("commit", "-qam", "on main");
  git("checkout", "-q", "work");
  const e = new Editor();
  await e.start();
  const api = url(dir, "openapi.yaml");
  e.open(api, API);
  await e.until(() => e.diagnostics.has(api) || e.messages.some((m) => /compared with main/.test((m.params as any)?.message)), "compared");
  e.change(api, without);
  await e.until(() => only(e, api, "operation-removed").length === 1, "only the change made here");
  mkdirSync(join(dir, ".apiward"));
  writeFileSync(join(dir, ".apiward/waivers.yaml"), '- { change: operation-removed, api: shop, subject: "DELETE /pets", reason: Unused }\n');
  e.notify("workspace/didChangeWatchedFiles", { changes: [{ uri: url(dir, ".apiward/waivers.yaml"), type: 1 }] });
  await e.until(() => e.codes(api)?.length === 0, "accepted");
  await e.stop();

  rmSync(join(dir, ".apiward"), { recursive: true });
  const f = new Editor();
  await f.start();
  f.open(api, without);
  await f.until(() => only(f, api, "operation-removed").length === 1, "shown");
  writeFileSync(join(dir, "openapi.yaml"), without);
  git("commit", "-qam", "done");
  git("checkout", "-q", "main");
  git("merge", "-q", "-X", "theirs", "work");
  f.change(api, `${git("show", "HEAD:openapi.yaml")}# edit\n`);
  await f.until(() => f.codes(api)?.length === 0, "merged into main");
  await f.stop();
});

test("many changes of one kind at one place are one problem, and a removed API is shown in the configuration", async () => {
  const path = (n: number) => `  /p${n}:\n    get: { responses: { "200": { description: OK } } }\n`;
  const { dir } = repo({ ".apiward.yaml": `${CONFIG}  old: { entry: old.yaml }\n`, "openapi.yaml": API + Array.from({ length: 20 }, (_, n) => path(n)).join(""), "schemas.yaml": PET, "old.yaml": API });
  writeFileSync(join(dir, ".apiward.yaml"), CONFIG);
  const e = new Editor();
  await e.start();
  const api = url(dir, "openapi.yaml");
  e.open(api, API);
  const [d, ...rest] = await e.until(() => only(e, api, "operation-removed").length > 0 && only(e, api, "operation-removed"), "removed operations");
  assert.deepEqual(rest, []);
  assert.match(d!.message, /and 15 more/);
  await e.until(() => /"old" was removed/.test(e.diagnostics.get(url(dir, ".apiward.yaml"))?.[0]?.message ?? ""), "a removed API");
  await e.stop();
});

test("a single file outside a project, GraphQL, and when not to compare", async () => {
  const sdl = "type Query {\n  a: Int\n  b: Int\n}\n";
  const { dir } = repo({ "x/openapi.yaml": API, "x/schemas.yaml": PET, "g/.apiward.yaml": 'extends: []\napis:\n  g: { files: ["*.graphql"] }\n', "g/s.graphql": sdl });
  const [api, graphql] = [url(dir, "x/openapi.yaml"), url(dir, "g/s.graphql")];
  const without = API.slice(0, API.indexOf("    delete:"));
  const e = new Editor();
  await e.start();
  e.open(api, without);
  e.open(graphql, sdl.replace("  b: Int\n", ""));
  const [d] = await e.until(() => only(e, api, "operation-removed").length > 0 && only(e, api, "operation-removed"), "a single file");
  assert.doesNotMatch(d!.message, /waivers/);
  const [g] = await e.until(() => (e.diagnostics.get(graphql)?.length ?? 0) > 0 && e.diagnostics.get(graphql), "a removed field");
  assert.deepEqual(g!.range, { start: { line: 0, character: 5 }, end: { line: 0, character: 10 } });
  await e.stop();

  for (const options of [{ compareWith: "off" }, { trusted: false }, { compareWith: "--output=x" }, { compareWith: "nowhere" }]) {
    const off = new Editor();
    await off.start(options);
    off.open(api, without);
    await off.until(() => off.diagnostics.has(api), "checked");
    assert.deepEqual(only(off, api, "operation-removed"), [], JSON.stringify(options));
    await off.stop();
  }
});

test("a project opened through a symbolic link, with names that git quotes", async () => {
  const sdl = "type Query {\n  a: Int\n  b: Int\n}\n";
  const { dir } = repo({ "sub/.apiward.yaml": 'extends: []\napis:\n  g: { files: ["*.graphql"] }\n', "sub/žluť.graphql": sdl });
  const link = join(folder({}), "link");
  symlinkSync(dir, link);
  const uri = url(join(link, "sub"), "žluť.graphql");
  const e = new Editor();
  await e.start();
  e.open(uri, sdl.replace("  b: Int\n", ""));
  await e.until(() => (e.diagnostics.get(uri)?.length ?? 0) > 0, "a removed field");
  await e.stop();
});

test("accepting a breaking change: a new waivers file, and one that is open with unsaved text", async () => {
  const { dir } = repo({ ".apiward.yaml": CONFIG, "openapi.yaml": API, "schemas.yaml": PET });
  const e = new Editor();
  await e.start();
  const [api, waivers] = [url(dir, "openapi.yaml"), url(dir, ".apiward/waivers.yaml")];
  e.open(api, API.slice(0, API.indexOf("    delete:")));
  const [d] = await e.until(() => only(e, api, "operation-removed").length > 0 && only(e, api, "operation-removed"), "a removed operation");
  const ask = () => e.request("textDocument/codeAction", { textDocument: { uri: api }, range: d!.range, context: { diagnostics: [] } });
  const ENTRY = '- change: operation-removed\n  api: "shop"\n  subject: "DELETE /pets"\n  reason: ""\n';
  const [created] = await ask();
  assert.equal(created.title, "Accept this breaking change in .apiward/waivers.yaml");
  assert.deepEqual(created.edit.documentChanges[0], { kind: "create", uri: waivers, options: { ignoreIfExists: true } });
  assert.equal(created.edit.documentChanges[1].edits[0].newText, ENTRY);
  e.open(waivers, "# Why\n");
  const [added] = await ask();
  assert.deepEqual(added.edit.changes[waivers], [{ range: { start: { line: 1, character: 0 }, end: { line: 1, character: 0 } }, newText: ENTRY }]);
  assert.deepEqual(added.data.fillIn.position, { line: 4, character: 11 });
  e.change(waivers, `# Why\n${ENTRY}`);
  assert.deepEqual(await ask(), [], "it's there already");
  await e.stop();
});

test("go to the definition of a $ref that is relative to an $id", async () => {
  const text = `openapi: 3.1.0
info: { title: A, version: "1" }
paths: {}
components:
  schemas:
    Pet:
      $id: https://x.example/pet
      properties:
        size: { $ref: "size" }
    Size: { $id: "https://x.example/size", type: integer }
`;
  const dir = folder({ "api.yaml": text });
  const e = new Editor();
  await e.start();
  const uri = url(dir, "api.yaml");
  e.open(uri, text);
  const lines = text.split("\n");
  const line = lines.findIndex((l) => l.includes("$ref"));
  const found = await e.request("textDocument/definition", { textDocument: { uri }, position: { line, character: lines[line]!.indexOf('"size"') + 2 } });
  assert.deepEqual([found.uri, found.range.start], [uri, { line: lines.findIndex((l) => l.startsWith("    Size:")), character: 4 }]);
  await e.stop();
});
