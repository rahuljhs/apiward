/// <reference path="./vscode.d.ts" />
import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import * as vscode from "vscode";
import { readMessages, writeMessage, type Message } from "../../cli/src/lsp/rpc.ts";

/** A thin client: everything about contracts happens in the language server (packages/cli/src/lsp). */

const FILES = "**/*.{yaml,yml,json,graphql,graphqls,gql}";
const SPECS = { scheme: "file", pattern: "**/*.{yaml,yml,json}" };
const MAX_RESTARTS = 4;

interface LspRange { readonly start: { readonly line: number; readonly character: number }; readonly end: { readonly line: number; readonly character: number } }

interface LspEdit { readonly range: LspRange; readonly newText: string }

interface LspAction {
  readonly title: string;
  readonly isPreferred?: boolean;
  readonly diagnostics: readonly { readonly message: string; readonly range: LspRange }[];
  readonly edit: {
    readonly changes?: Readonly<Record<string, readonly LspEdit[]>>;
    readonly documentChanges?: readonly ({ readonly kind: "create"; readonly uri: string } | { readonly kind?: undefined; readonly textDocument: { readonly uri: string }; readonly edits: readonly LspEdit[] })[];
  };
  /** Where to go on typing after the edit. */
  readonly data?: { readonly fillIn: { readonly uri: string; readonly position: LspRange["start"] } };
}

class Client {
  private readonly context: vscode.ExtensionContext;
  private readonly log: vscode.LogOutputChannel;
  private readonly diagnostics: vscode.DiagnosticCollection;
  private proc: ChildProcess | undefined;
  private ready = false;
  private nextId = 1;
  private readonly waiting = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private readonly synced = new Set<string>();
  private crashes: number[] = [];

  constructor(context: vscode.ExtensionContext, log: vscode.LogOutputChannel, diagnostics: vscode.DiagnosticCollection) {
    this.context = context;
    this.log = log;
    this.diagnostics = diagnostics;
  }

  async start(): Promise<void> {
    const nodePath = vscode.workspace.isTrusted ? vscode.workspace.getConfiguration("apiward").get("nodePath", "").trim() : "";
    const main = join(this.context.extensionPath, "cli", "src", "main.js");
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env["NODE_OPTIONS"];
    if (nodePath === "") env["ELECTRON_RUN_AS_NODE"] = "1";
    const proc = spawn(nodePath || process.execPath, [main, "lsp"], { env, stdio: ["pipe", "pipe", "pipe"] });
    this.proc = proc;
    proc.stdin.on("error", () => {}); // it exited: handled below
    proc.stderr.on("data", (d: Buffer) => this.log.warn(d.toString().trimEnd()));
    proc.on("error", (err) => this.exited(proc, err.message));
    proc.on("exit", (code, signal) => this.exited(proc, `exit code ${code ?? signal}`));
    readMessages(proc.stdout, (m) => this.receive(m), (err) => this.log.error(err.message));
    try {
      const init = await this.request("initialize", { processId: process.pid, rootUri: null, capabilities: { workspace: { workspaceEdit: { documentChanges: true, resourceOperations: ["create"] } } }, initializationOptions: { trusted: vscode.workspace.isTrusted, compareWith: vscode.workspace.getConfiguration("apiward").get("compareWith", "") } });
      if (this.proc !== proc) return;
      this.log.info(`Apiward ${init.serverInfo.version} started${nodePath ? ` with ${nodePath}` : ""}`);
      this.ready = true;
      this.notify("initialized", {});
      for (const doc of vscode.workspace.textDocuments) this.opened(doc);
    } catch (err) {
      if (this.proc === proc) this.log.error(`Apiward didn't start: ${(err as Error).message}`);
    }
  }

  stop(): void {
    const proc = this.proc;
    this.proc = undefined;
    this.reset();
    if (proc === undefined) return;
    writeMessage(proc.stdin!, { id: 0, method: "shutdown" });
    writeMessage(proc.stdin!, { method: "exit" });
    proc.stdin!.end();
    setTimeout(() => proc.kill(), 2000).unref();
  }

  restart(): void {
    this.crashes = [];
    this.stop();
    void this.start();
  }

  private reset(): void {
    this.ready = false;
    this.synced.clear();
    this.diagnostics.clear();
    for (const w of this.waiting.values()) w.reject(new Error("the language server stopped"));
    this.waiting.clear();
  }

  private exited(proc: ChildProcess, why: string): void {
    if (this.proc !== proc) return; // stopped on purpose
    this.proc = undefined;
    this.reset();
    const now = Date.now();
    this.crashes = [...this.crashes.filter((t) => now - t < 180_000), now];
    this.log.error(`The language server stopped (${why})`);
    if (this.crashes.length <= MAX_RESTARTS) void this.start();
    else void vscode.window.showErrorMessage(`Apiward stopped working (${why}).`, "Show Output").then((pick) => pick && this.log.show());
  }

  private receive(m: Message): void {
    const params = m.params as any;
    if (m.method === undefined) {
      const waiting = this.waiting.get(m.id as number);
      this.waiting.delete(m.id as number);
      if (m.error) waiting?.reject(new Error(m.error.message));
      else waiting?.resolve(m.result);
    } else if (m.method === "textDocument/publishDiagnostics") {
      this.diagnostics.set(vscode.Uri.parse(params.uri), params.diagnostics.map(toDiagnostic));
    } else if (m.method === "window/logMessage") {
      this.log[params.type === 1 ? "error" : params.type === 2 ? "warn" : "info"](params.message);
    } else if (m.method === "window/showMessage") {
      void vscode.window.showInformationMessage(params.message);
    }
  }

  request(method: string, params: unknown): Promise<any> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      if (this.proc === undefined) return reject(new Error("the language server isn't running"));
      this.waiting.set(id, { resolve, reject });
      writeMessage(this.proc.stdin!, { id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    if (this.ready && this.proc !== undefined) writeMessage(this.proc.stdin!, { method, params });
  }

  opened(doc: vscode.TextDocument): void {
    const uri = doc.uri.toString();
    if (!this.ready || doc.uri.scheme !== "file" || doc.isClosed || this.synced.has(uri)) return;
    if (!/\.(ya?ml|json|graphqls?|gql)$/i.test(doc.uri.path) || !vscode.workspace.getConfiguration("apiward", doc.uri).get("enable", true)) return;
    this.synced.add(uri);
    this.notify("textDocument/didOpen", { textDocument: { uri, languageId: doc.languageId, version: doc.version, text: doc.getText() } });
  }

  changed(doc: vscode.TextDocument): void {
    const uri = doc.uri.toString();
    if (this.synced.has(uri)) this.notify("textDocument/didChange", { textDocument: { uri, version: doc.version }, contentChanges: [{ text: doc.getText() }] });
  }

  saved(doc: vscode.TextDocument): void {
    const uri = doc.uri.toString();
    if (this.synced.has(uri)) this.notify("textDocument/didSave", { textDocument: { uri } });
  }

  closed(doc: vscode.TextDocument): void {
    const uri = doc.uri.toString();
    if (this.synced.delete(uri)) this.notify("textDocument/didClose", { textDocument: { uri } });
  }

  async definition(doc: vscode.TextDocument, position: vscode.Position): Promise<vscode.Location | undefined> {
    if (!this.synced.has(doc.uri.toString())) return undefined;
    const found = await this.request("textDocument/definition", { textDocument: { uri: doc.uri.toString() }, position: { line: position.line, character: position.character } });
    return found === null ? undefined : new vscode.Location(vscode.Uri.parse(found.uri), toRange(found.range));
  }

  async hover(doc: vscode.TextDocument, position: vscode.Position): Promise<vscode.Hover | undefined> {
    if (!this.synced.has(doc.uri.toString())) return undefined;
    const found = await this.request("textDocument/hover", { textDocument: { uri: doc.uri.toString() }, position: { line: position.line, character: position.character } });
    return found === null ? undefined : new vscode.Hover(new vscode.MarkdownString(found.contents.value), toRange(found.range));
  }

  async quickFixes(doc: vscode.TextDocument, range: vscode.Range, context: { readonly only?: vscode.CodeActionKind; readonly diagnostics: readonly vscode.Diagnostic[] }): Promise<vscode.CodeAction[]> {
    if (!this.synced.has(doc.uri.toString()) || (context.only !== undefined && !context.only.contains(vscode.CodeActionKind.QuickFix))) return [];
    const lsp = { start: { line: range.start.line, character: range.start.character }, end: { line: range.end.line, character: range.end.character } };
    const version = doc.version;
    const found: LspAction[] = await this.request("textDocument/codeAction", { textDocument: { uri: doc.uri.toString() }, range: lsp, context: { diagnostics: [] } });
    if (doc.version !== version) return []; // edited meanwhile: VS Code asks again
    return found.map((a) => {
      const action = new vscode.CodeAction(a.title, vscode.CodeActionKind.QuickFix);
      action.edit = new vscode.WorkspaceEdit();
      const replace = (uri: string, edits: readonly LspEdit[]) => edits.forEach((e) => action.edit?.replace(vscode.Uri.parse(uri), toRange(e.range), e.newText));
      for (const [uri, edits] of Object.entries(a.edit.changes ?? {})) replace(uri, edits);
      for (const c of a.edit.documentChanges ?? []) {
        if (c.kind === "create") action.edit.createFile(vscode.Uri.parse(c.uri), { ignoreIfExists: true });
        else replace(c.textDocument.uri, c.edits);
      }
      if (a.data !== undefined) action.command = { title: a.title, command: "apiward.fillIn", arguments: [a.data.fillIn.uri, a.data.fillIn.position] };
      // The same diagnostic objects VS Code has, so it can link the fix to the problem
      action.diagnostics = context.diagnostics.filter((d) => a.diagnostics.some((x) => x.message === d.message && x.range.start.line === d.range.start.line));
      if (a.isPreferred) action.isPreferred = true;
      return action;
    });
  }
}

function toRange(r: LspRange): vscode.Range {
  return new vscode.Range(r.start.line, r.start.character, r.end.line, r.end.character);
}

function toDiagnostic(d: { range: LspRange; message: string; severity: number; source: string; code?: string; codeDescription?: { href: string } }): vscode.Diagnostic {
  const out = new vscode.Diagnostic(toRange(d.range), d.message, d.severity - 1);
  out.source = d.source;
  if (d.code !== undefined) out.code = d.codeDescription ? { value: d.code, target: vscode.Uri.parse(d.codeDescription.href) } : d.code;
  return out;
}

let client: Client | undefined;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const log = vscode.window.createOutputChannel("Apiward", { log: true });
  const diagnostics = vscode.languages.createDiagnosticCollection("apiward");
  const c = new Client(context, log, diagnostics);
  client = c;
  const watch = (glob: string) => {
    const w = vscode.workspace.createFileSystemWatcher(glob);
    const send = (type: 1 | 2 | 3) => (uri: vscode.Uri) => c.notify("workspace/didChangeWatchedFiles", { changes: [{ uri: uri.toString(), type }] });
    return [w, w.onDidCreate(send(1)), w.onDidChange(send(2)), w.onDidDelete(send(3))];
  };
  context.subscriptions.push(
    log,
    diagnostics,
    ...watch(FILES),
    ...watch("**/*.{ts,js,mts,mjs}"), // rule modules
    ...watch("**/apiward.lock"),
    vscode.workspace.onDidOpenTextDocument((doc) => c.opened(doc)),
    vscode.workspace.onDidChangeTextDocument((e) => e.contentChanges.length > 0 && c.changed(e.document)),
    vscode.workspace.onDidSaveTextDocument((doc) => c.saved(doc)),
    vscode.workspace.onDidCloseTextDocument((doc) => c.closed(doc)),
    vscode.workspace.onDidChangeConfiguration((e) => e.affectsConfiguration("apiward") && c.restart()),
    vscode.workspace.onDidGrantWorkspaceTrust(() => c.restart()),
    vscode.languages.registerHoverProvider(SPECS, { provideHover: (doc, position) => c.hover(doc, position) }),
    vscode.languages.registerCodeActionsProvider(SPECS, { provideCodeActions: (doc, range, ctx) => c.quickFixes(doc, range, ctx) }, { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] }),
    vscode.languages.registerDefinitionProvider(SPECS, { provideDefinition: (doc, position) => c.definition(doc, position) }),
    vscode.commands.registerCommand("apiward.restart", () => c.restart()),
    // Not in the command palette: runs after a quick fix that leaves something to write
    vscode.commands.registerCommand("apiward.fillIn", async (uri: string, at: LspRange["start"]) => {
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.parse(uri));
      await vscode.window.showTextDocument(doc, { selection: new vscode.Range(at.line, at.character, at.line, at.character) });
    }),
    vscode.commands.registerCommand("apiward.showOutput", () => log.show()),
  );
  await c.start();
}

export function deactivate(): void {
  client?.stop();
}
