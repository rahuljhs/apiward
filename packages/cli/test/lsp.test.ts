import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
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
    const r = await this.request("initialize", { processId: null, rootUri: null, capabilities: { workspace: { didChangeWatchedFiles: { dynamicRegistration: true } } }, initializationOptions: options });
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

test("closing a file while it is being checked leaves nothing behind", async () => {
  const text = SPEC.replace("description: OK", "descriptio: OK");
  const dir = folder({ ".apiward.yaml": CONFIG, "openapi.yaml": text, "schemas.yaml": SCHEMAS });
  const spec = url(dir, "openapi.yaml");
  const sent: Message[] = [];
  const server = new Server((m) => sent.push(m), 0);
  const last = () => (sent.filter((m) => m.method === "textDocument/publishDiagnostics" && (m.params as any).uri === spec).at(-1)?.params as any)?.diagnostics ?? [];
  const finished = () => sent.some((m) => ((m.params as any)?.diagnostics?.length ?? 0) > 0);
  const limit = Date.now() + 30_000;
  // Close later and later, at every stage of a check, until one finishes before the close
  for (let turns = 0; !finished(); turns = Math.ceil(turns * 1.1) + 1) {
    assert.ok(Date.now() < limit, "no check finished");
    await server.handle({ method: "textDocument/didOpen", params: { textDocument: { uri: spec, text } } });
    for (let i = 0; i < turns && !finished(); i++) await new Promise((r) => setImmediate(r));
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
