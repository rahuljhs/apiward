/** `apiward serve`: the checks over HTTP, with a team's own rules. It stores nothing, and only asks the identity provider for its keys. */
import { createHash, timingSafeEqual } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { ConfigProblem, displayPath } from "../project.ts";
import { VERSION } from "../runner.ts";
import { Inputs, nextChange } from "../watch.ts";
import { mostText } from "./batch.ts";
import { describeService, MOST_RULES } from "./description.ts";
import { OPERATIONS, type Operation } from "./operations.ts";
import { DocsPage } from "../docs-page.ts";
import { Metrics, METRICS_TYPE, type Purpose } from "./metrics.ts";
import { oauth, OAuthProblem, type OAuth } from "./oauth.ts";
import { Pool, type Ready } from "./pool.ts";
import { problemBody, RequestProblem } from "./problem.ts";
import { takeSnapshot, type Snapshot } from "./snapshot.ts";
import type { Answer } from "./worker.ts";

export interface ServeOptions {
  readonly port: number;
  readonly host: string;
  readonly timeoutMs: number;
  readonly maxBody: number;
  /** Items that a batch can have. */
  readonly maxBatch: number;
  readonly workers: number;
  /** Path of the config file. Without one, the built-in rules apply. */
  readonly config?: string;
  readonly context?: string;
  readonly token?: string;
  /** Show the service itself at /docs. */
  readonly docs?: boolean;
  /** Tell how the service is doing at /metrics. */
  readonly metrics?: boolean;
}

/** The service can't start. */
export class ServeProblem extends Error {}

const MAX_WAITING = 200;
const RAW = /^(?:application\/(?:x-)?yaml|text\/(?:x-)?yaml|text\/plain|application\/graphql|application\/vnd\.oai\.openapi(?:\+(?:json|yaml))?)$/;
const LOOPBACK = /^(?:localhost|127(?:\.\d+){3}|\[?::1\]?)$/i;

const json = (status: number, body: unknown): Answer => ({ status, type: "application/json", body: `${JSON.stringify(body, null, 2)}\n` });
const say = (line: string) => void process.stdout.write(`${line}\n`);

/** What is known of a request by the time it is answered. */
interface About {
  purpose: Purpose;
  client?: string | undefined;
}

function purposeOf(path: string): Purpose {
  if (path === "/health" || path === "/metrics") return path === "/health" ? "health" : "metrics";
  if (path === "/openapi.json") return "openapi";
  if (path === "/v1/rules") return "rules";
  if (DocsPage.has(path)) return "docs";
  const operation = path.startsWith("/v1/") ? path.slice(4) : "";
  return Object.hasOwn(OPERATIONS, operation) ? (operation as Operation) : "other";
}

/** Runs until the process is told to stop. */
export async function serve(options: ServeOptions): Promise<number> {
  let page: DocsPage | undefined;
  try {
    if (options.docs === true) page = new DocsPage();
  } catch (err) {
    throw new ServeProblem(err instanceof Error ? err.message : String(err));
  }
  const temp = mkdtempSync(join(tmpdir(), "apiward-serve-"));
  const stop = new AbortController();
  const metrics = new Metrics();
  const pool = new Pool(options.workers, options.timeoutMs, (reason) => metrics.stopped(reason));
  const explain = (err: unknown) =>
    err instanceof ConfigProblem
      ? err.errors.map((e) => `${displayPath(e.uri, process.cwd())}${e.start ? `:${e.start.line}:${e.start.column}` : ""}: ${e.message}`)
      : [err instanceof Error ? err.message : String(err)];

  // -------------------------------------------------------------------------
  // Rules

  let current: { readonly snapshot: Snapshot; readonly ready: Ready };
  let mistakes: string[] = [];
  const load = async (inputs: Inputs) => {
    const snapshot = await takeSnapshot({ ...options, temp }, inputs);
    current = { snapshot, ready: await pool.use(snapshot) };
    for (const n of current.ready.notes) process.stderr.write(`apiward: ${n}\n`);
  };

  const serviceSettings = () => JSON.stringify(current.snapshot.config?.service ?? {});
  let settings = "";

  const follow = async (inputs: Inputs) => {
    for (;;) {
      await nextChange(inputs, stop.signal);
      const before = inputs.now();
      inputs = new Inputs();
      try {
        await load(inputs);
        mistakes = [];
        metrics.reloaded("success");
        if (serviceSettings() !== settings) process.stderr.write("apiward: a change under service: in the config needs a restart of the service\n");
        say(`Rules loaded again: revision ${current.snapshot.revision}`);
      } catch (err) {
        if (stop.signal.aborted) return;
        mistakes = explain(err);
        metrics.reloaded("failure");
        process.stderr.write(`apiward: the new rules have a mistake, so revision ${current.snapshot.revision} stays in use:\n${mistakes.map((m) => `  ${m}\n`).join("")}`);
        inputs.include(before); // it stopped early: what it used last time still matters
      }
    }
  };

  // -------------------------------------------------------------------------
  // Requests

  const secret = options.token === undefined ? undefined : digest(options.token);
  let auth: OAuth | undefined;
  const open = () => secret === undefined && auth === undefined;
  let held = 0; // bytes of requests that aren't answered yet
  let waiting = 0;

  const readBody = async (req: IncomingMessage, count: (bytes: number) => void): Promise<Uint8Array> => {
    const tooLarge = () => new RequestProblem(413, "TOO_LARGE", `a request can have ${options.maxBody / 1024 / 1024} MB; "apiward serve --max-body" sets the limit`, { connection: "close" });
    if (Number(req.headers["content-length"] ?? 0) > options.maxBody) throw tooLarge();
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req as AsyncIterable<Buffer>) {
      size += chunk.length;
      count(chunk.length);
      if (size > options.maxBody) throw tooLarge();
      if (held > options.maxBody * 4) throw busy();
      chunks.push(chunk);
    }
    const body = new Uint8Array(size); // its own memory, as it goes to another thread
    let at = 0;
    for (const c of chunks) (body.set(c, at), (at += c.length));
    return body;
  };
  const busy = () => new RequestProblem(503, "BUSY", "there are too many requests at the moment; try again soon", { "retry-after": "2", connection: "close" });

  const respond = async (req: IncomingMessage, signal: AbortSignal, about: About): Promise<Answer> => {
    const url = new URL(req.url ?? "/", "http://service");
    const path = url.pathname;
    about.purpose = purposeOf(path);
    const allow = (method: string) => {
      if (req.method !== method && !(method === "GET" && req.method === "HEAD")) throw new RequestProblem(405, "METHOD_NOT_ALLOWED", `${path} takes ${method}`, { allow: method === "GET" ? "GET, HEAD" : method });
    };
    // Without a token, a web page could point its own name at this computer to get in
    if (open() && LOOPBACK.test(options.host) && !LOOPBACK.test((req.headers.host ?? "").replace(/:\d+$/, ""))) {
      throw new RequestProblem(403, "LOCAL_ONLY", "this service only answers to localhost; set APIWARD_TOKEN or --host to use another name");
    }
    if (path === "/health") {
      allow("GET");
      return json(200, { status: "ok", version: VERSION, rules: { revision: current.snapshot.revision, upToDate: mistakes.length === 0 } });
    }
    if (path === "/openapi.json") {
      allow("GET");
      const scopes = current.snapshot.config?.service.oauth2?.scopes ?? [];
      return json(200, describeService(VERSION, auth !== undefined ? { scopes, ...(auth.tokenUrl !== undefined ? { tokenUrl: auth.tokenUrl } : {}) } : secret !== undefined, options.maxBatch));
    }
    if (page !== undefined && DocsPage.has(path)) {
      allow("GET");
      const file = path === "/docs/apis.json" ? page.list([{ name: "Apiward", src: "../openapi.json", server: ".." }]) : page.file(path);
      if (file === undefined) throw new RequestProblem(404, "NOT_FOUND", "the documentation has no such file");
      const { status, headers, body } = file;
      return { status, type: headers["content-type"] ?? "text/plain", headers, body };
    }
    if (auth !== undefined) about.client = await auth.check(req.headers.authorization);
    else if (secret !== undefined) {
      const given = /^Bearer +(\S+) *$/i.exec(req.headers.authorization ?? "")?.[1];
      if (given === undefined || !timingSafeEqual(digest(given), secret)) throw new RequestProblem(401, "TOKEN_REQUIRED", 'send "Authorization: Bearer <token>" with the token of this service', { "www-authenticate": "Bearer", connection: "close" });
    }
    if (path === "/metrics") {
      if (options.metrics !== true) throw new RequestProblem(404, "NOT_FOUND", 'this service has no metrics; "apiward serve --metrics" turns them on');
      allow("GET");
      const { revision, loadedAt } = current.snapshot;
      return { status: 200, type: METRICS_TYPE, body: metrics.write({ ...pool.now, version: VERSION, revision, loadedAt, upToDate: mistakes.length === 0, mostWorkers: options.workers, heldBytes: held }) };
    }
    if (path === "/v1/rules") {
      allow("GET");
      const { snapshot, ready } = current;
      const ruleset = url.searchParams.get("ruleset");
      const names = Object.keys(ready.rules).filter((n) => n !== "");
      if (ruleset !== null && !names.includes(ruleset)) throw new RequestProblem(404, "UNKNOWN_RULESET", `there is no rule set "${ruleset}"; ${names.length === 0 ? "this service has none" : `this service has ${names.join(", ")}`}`);
      const gate = (ruleset === null ? snapshot.config?.gate : snapshot.config?.rulesets[ruleset]?.gate) ?? null;
      const rules = ready.rules[ruleset ?? ""] ?? [];
      const [limit, after] = [url.searchParams.get("limit"), url.searchParams.get("after")];
      if (limit !== null && !(/^\d{1,4}$/.test(limit) && Number(limit) >= 1 && Number(limit) <= MOST_RULES)) throw new RequestProblem(400, "INVALID_FIELD", `"limit" must be a number from 1 to ${MOST_RULES}`);
      if (after === "") throw new RequestProblem(400, "INVALID_FIELD", '"after" must be the ID of a rule');
      // They are in order, so it goes on in the right place also when that rule is gone
      const from = after === null ? 0 : rules.findIndex((r) => r.id > after);
      const rest = from === -1 ? [] : rules.slice(from);
      const shown = limit === null ? rest : rest.slice(0, Number(limit));
      return json(200, { version: 1, engine: VERSION, revision: snapshot.revision, loadedAt: snapshot.loadedAt, context: snapshot.context, mistakes, apis: ready.apis, notes: ready.notes, rulesets: names, ruleset, gate, rules: shown, next: shown.length < rest.length ? shown.at(-1)?.id : null });
    }
    const operation = /^\/v1\/([a-z]+(?:\/[a-z]+)?)$/.exec(path)?.[1];
    if (operation === undefined || !Object.hasOwn(OPERATIONS, operation)) throw new RequestProblem(404, "NOT_FOUND", `there is nothing at ${path}; /openapi.json describes this service`);
    allow("POST");
    const type = (req.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
    const raw = RAW.test(type);
    if (!raw && type !== "application/json") throw new RequestProblem(415, "UNSUPPORTED_CONTENT_TYPE", `use Content-Type: application/json, or application/yaml to send a description as it is${type === "" ? "" : `; this was ${type}`}`, { connection: "close" });
    if ((req.headers["content-encoding"] ?? "identity") !== "identity") throw new RequestProblem(415, "UNSUPPORTED_ENCODING", "compressed requests are not supported", { connection: "close" });
    if (waiting >= MAX_WAITING) throw busy();
    let mine = 0;
    waiting++;
    try {
      const body = await readBody(req, (n) => ((held += n), (mine += n)));
      return await pool.run({ operation: operation as Operation, body, raw, fields: Object.fromEntries(url.searchParams), sarif: operation === "check" && (req.headers.accept ?? "").includes("application/sarif+json"), mostItems: options.maxBatch, mostText: mostText(options.workers) }, signal);
    } finally {
      waiting--;
      held -= mine;
    }
  };

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const start = performance.now();
    const gone = new AbortController();
    res.on("close", () => gone.abort());
    const about: About = { purpose: "other" };
    let answer: Answer;
    try {
      answer = await respond(req, gone.signal, about);
    } catch (err) {
      const known = err instanceof RequestProblem ? err : undefined;
      if (known === undefined && !gone.signal.aborted) process.stderr.write(`apiward: internal error: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
      const status = known?.status ?? 500;
      answer = { status, type: "application/problem+json", body: problemBody(status, known?.code ?? "INTERNAL_ERROR", known?.message ?? "internal error; the log of the service has the details"), code: known?.code ?? "INTERNAL_ERROR", ...(known ? { headers: known.headers } : {}) };
    }
    if (!res.destroyed) {
      res.writeHead(answer.status, { "content-type": answer.type, "content-length": Buffer.byteLength(answer.body), "cache-control": "no-store", "x-content-type-options": "nosniff", ...(stop.signal.aborted ? { connection: "close" } : {}), ...answer.headers });
      res.end(req.method === "HEAD" ? undefined : answer.body);
    }
    const cancelled = res.destroyed && !res.writableFinished;
    const ms = performance.now() - start;
    metrics.request(about.purpose, cancelled ? "cancelled" : answer.status, ms / 1000);
    if (!cancelled && answer.code !== undefined) metrics.problem(answer.code);
    const path = (req.url ?? "/").split("?")[0] as string;
    if ((about.purpose === "health" || about.purpose === "metrics") && answer.status === 200) return; // asked every few seconds
    say(`${new Date().toISOString()} ${req.method} ${JSON.stringify(path).slice(1, -1)} ${cancelled ? "cancelled" : answer.status}${answer.pass === undefined ? "" : answer.pass ? " pass" : " fail"} ${Math.round(ms)} ms${about.client === undefined ? "" : ` ${about.client}`}`);
  });

  // -------------------------------------------------------------------------

  try {
    const inputs = new Inputs();
    await load(inputs);
    settings = serviceSettings();
    const oauth2 = current!.snapshot.config?.service.oauth2;
    if (oauth2 !== undefined) {
      if (secret !== undefined) throw new ServeProblem("the config has service.oauth2, and APIWARD_TOKEN is set; use one of them");
      auth = await oauth(oauth2, { warn: (message) => void process.stderr.write(`apiward: ${message}\n`) }).catch((err: unknown) => {
        throw err instanceof OAuthProblem ? new ServeProblem(err.message) : err;
      });
    }
    const stopped = new Promise<void>((resolve) => {
      for (const name of ["SIGINT", "SIGTERM"] as const) process.once(name, () => resolve());
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", (err: NodeJS.ErrnoException) =>
        reject(new ServeProblem(err.code === "EADDRINUSE" ? `port ${options.port} is in use; choose another one with --port` : `can't listen on ${options.host}:${options.port} (${err.code ?? err.message})`)),
      );
      server.listen(options.port, options.host, resolve);
    });
    const { address, port, family } = server.address() as AddressInfo;
    say(`Apiward ${VERSION} is listening on http://${family === "IPv6" ? `[${address}]` : address}:${port}`);
    say(options.config === undefined ? "Rules: built-in and recommended (no .apiward.yaml found; --config names one)" : `Rules: ${displayPath(pathToFileURL(options.config).href, process.cwd())}, revision ${current!.snapshot.revision}`);
    if (page !== undefined) say(`Documentation: http://${family === "IPv6" ? `[${address}]` : address}:${port}/docs/`);
    if (oauth2 !== undefined) say(`Requests need an access token from ${oauth2.issuer}`);
    if (open() && !LOOPBACK.test(options.host)) process.stderr.write("apiward: other computers may be able to use this service without a token; set APIWARD_TOKEN, or service.oauth2 in the config, to ask for one\n");
    if (options.config !== undefined) {
      follow(inputs).catch((err: unknown) => {
        if (stop.signal.aborted) return;
        mistakes = [`changes to the rules are no longer picked up: ${String(err)}`]; // so /health and /metrics say it too
        process.stderr.write(`apiward: ${mistakes[0]}\n`);
      });
    }

    await stopped;
    say("Stopping");
    stop.abort();
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    // Requests that are being answered get their answer. Clients keep their connections open for more.
    const idle = setInterval(() => server.closeIdleConnections(), 50);
    const limit = setTimeout(() => server.closeAllConnections(), options.timeoutMs + 1000);
    await closed;
    clearInterval(idle);
    clearTimeout(limit);
    return 0;
  } finally {
    stop.abort();
    await pool.close();
    rmSync(temp, { recursive: true, force: true });
  }
}

function digest(text: string): Buffer {
  return createHash("sha256").update(text).digest();
}
