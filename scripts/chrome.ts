/** Drives a headless Chrome over the DevTools protocol, with Node's own WebSocket and no dependencies. For tests and benchmarks of pages. */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, normalize } from "node:path";

const PLACES = ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium"];

export interface Chrome {
  /** A command of the protocol, for the page. */
  page<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>): Promise<T>;
  evaluate<T>(expression: string): Promise<T>;
  /** Calls a function in the page with a value, passed as data rather than written into code. */
  callWith(fn: string, value: unknown): Promise<void>;
  /** What went wrong in the page. */
  readonly errors: string[];
  close(): Promise<void>;
}

export async function openChrome(path = process.env["CHROME_PATH"] ?? PLACES.find((p) => existsSync(p))): Promise<Chrome> {
  if (path === undefined) throw new Error("no Chrome found: pass --chrome <path> or set CHROME_PATH");
  const profile = mkdtempSync(join(tmpdir(), "apiward-chrome-"));
  const chrome = spawn(path, ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", `--user-data-dir=${profile}`, "--remote-debugging-port=0", "--window-size=1440,900", "about:blank"], {
    stdio: ["ignore", "ignore", "pipe"],
  });
  const wsUrl = await new Promise<string>((resolve, reject) => {
    let buf = "";
    chrome.stderr.on("data", (d: Buffer) => {
      buf += d.toString();
      const m = /DevTools listening on (ws:\/\/\S+)/.exec(buf);
      if (m?.[1]) resolve(m[1]);
    });
    chrome.on("exit", (code) => reject(new Error(`Chrome exited (${code}): ${buf.slice(-500)}`)));
    setTimeout(() => reject(new Error("Chrome didn't start")), 20_000);
  });

  const ws = new WebSocket(wsUrl);
  await new Promise((r) => ws.addEventListener("open", r, { once: true }));
  let seq = 0;
  const waiting = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  const errors: string[] = [];
  ws.addEventListener("message", (e) => {
    const msg = JSON.parse(String(e.data)) as { id?: number; result?: unknown; error?: { message: string }; method?: string; params?: Record<string, unknown> };
    if (msg.id !== undefined) {
      const w = waiting.get(msg.id);
      waiting.delete(msg.id);
      if (msg.error) w?.reject(new Error(msg.error.message));
      else w?.resolve(msg.result);
    } else if (msg.method === "Runtime.exceptionThrown") {
      const d = msg.params?.["exceptionDetails"] as { exception?: { description?: string }; text?: string };
      errors.push(d.exception?.description ?? d.text ?? "exception");
    } else if (msg.method === "Runtime.consoleAPICalled" && msg.params?.["type"] === "error") {
      errors.push(JSON.stringify((msg.params["args"] as { value?: unknown; description?: string }[]).map((a) => a.value ?? a.description)));
    } else if (msg.method === "Log.entryAdded") {
      const entry = msg.params?.["entry"] as { level: string; text: string; url?: string };
      if (entry.level === "error") errors.push(`${entry.text} ${entry.url ?? ""}`);
    }
  });
  const send = <T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}, sessionId?: string) =>
    new Promise<T>((resolve, reject) => {
      const id = ++seq;
      waiting.set(id, { resolve: resolve as (v: unknown) => void, reject });
      ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });

  const { targetId } = await send<{ targetId: string }>("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
  const page = <T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}) => send<T>(method, params, sessionId);
  await page("Runtime.enable");
  await page("Log.enable");
  await page("Page.enable");
  const evaluate = async <T>(expression: string): Promise<T> => {
    const r = await page<{ result: { value: T }; exceptionDetails?: { text: string } }>("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(`${expression}: ${r.exceptionDetails.text}`);
    return r.result.value;
  };
  /** Calls a function in the page with a value, passed as data rather than written into code. */
  const callWith = async (fn: string, value: unknown): Promise<void> => {
    const doc = await page<{ result: { objectId: string } }>("Runtime.evaluate", { expression: "document" });
    const r = await page<{ exceptionDetails?: { text: string } }>("Runtime.callFunctionOn", { functionDeclaration: fn, objectId: doc.result.objectId, arguments: [{ value }], awaitPromise: true });
    if (r.exceptionDetails) throw new Error(`${fn}: ${r.exceptionDetails.text}`);
  };
  return {
    page,
    evaluate,
    callWith,
    errors,
    async close() {
      ws.close();
      chrome.kill();
      await new Promise((r) => setTimeout(r, 300));
      rmSync(profile, { recursive: true, force: true });
    },
  };
}

const TYPES: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".yaml": "text/yaml", ".graphql": "text/plain" };

/** Serves files on this computer. `find` gives the file or text for a path, or nothing for 404. */
export async function serve(find: (path: string) => { readonly file: string } | { readonly text: string; readonly type: string } | undefined): Promise<{ readonly origin: string; readonly server: Server }> {
  const server = createServer((req, res) => {
    const path = normalize(decodeURIComponent((req.url ?? "/").split(/[?#]/)[0] ?? "/")).replace(/^(\.\.[/\\])+/, "");
    const found = find(path.replaceAll("\\", "/"));
    if (found === undefined) res.writeHead(404).end();
    else if ("text" in found) res.writeHead(200, { "content-type": found.type }).end(found.text);
    else res.writeHead(200, { "content-type": TYPES[extname(found.file)] ?? "application/octet-stream" }).end(readFileSync(found.file));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { origin: `http://127.0.0.1:${(server.address() as { port: number }).port}`, server };
}

/** A file in a folder, or the page of a folder. */
export function inFolder(folder: string, path: string): { readonly file: string } | undefined {
  let file = join(folder, path);
  if (!file.startsWith(join(folder, "/"))) return undefined;
  if (existsSync(file) && statSync(file).isDirectory()) file = join(file, "index.html");
  return existsSync(file) ? { file } : undefined;
}
