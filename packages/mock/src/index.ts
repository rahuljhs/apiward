/** Serves mocks of APIs over HTTP (ADR 0008). What they answer comes from the format packs. */
import { type MockCode } from "./codes.ts";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
export { MOCK_CODES, type MockCode } from "./codes.ts";
export { createProxy, withoutSlash, type ProxyOptions } from "./proxy.ts";
import type { ApiMock, MockAnswer, MockIssue, MockRequest } from "@apiward/engine";

export interface MockApi {
  readonly id: string;
  readonly mock: ApiMock;
  readonly deprecated: boolean;
  /** The last day, such as "2027-06-30". */
  readonly sunset?: string;
}

export interface MockServerOptions {
  /** Only answer to requests that name this computer: a web page could point its own name at it. */
  readonly localOnly: boolean;
  readonly maxBody: number;
  /** One line for each request, and one for each problem. */
  readonly log: (line: string) => void;
  /** For mistakes of Apiward itself. */
  readonly error: (text: string) => void;
  /** Whether web pages that are being developed can use what is at this path. Without it, they can use everything. */
  readonly pages?: (path: string) => boolean;
  /** Log the `Idempotency-Key` of requests, which shows whether one was sent again. */
  readonly keys?: boolean;
  /** Pages of the server itself, which come before the APIs. */
  readonly own?: (head: MockHead, mounts: readonly Mount[]) => MockAnswer | undefined;
}

/** What is asked, without the body. */
export type MockHead = Omit<MockRequest, "body"> & { readonly method: string };

/** Where an API is. */
export interface Mount {
  readonly api: MockApi;
  readonly base: string;
}

/** An API is at the paths of its servers. APIs that would be at the same place get their id in front. */
export function mountsOf(apis: readonly MockApi[]): Mount[] {
  const count = new Map<string, number>();
  for (const { mock } of apis) for (const base of mock.bases) count.set(base, (count.get(base) ?? 0) + 1);
  return apis.flatMap((api) => {
    const shared = api.mock.bases.some((b) => (count.get(b) ?? 0) > 1);
    return api.mock.bases.map((base) => ({ api, base: shared ? `/${api.id}${base}` : base }));
  });
}

export interface MockServer {
  readonly server: Server;
  /** Serve these APIs from now on. */
  use(apis: readonly MockApi[]): readonly Mount[];
}

export function createMockServer(options: MockServerOptions): MockServer {
  let mounts: readonly Mount[] = [];
  return {
    server: createAnswerServer(options, async (req, head) => options.own?.(head, mounts) ?? answerFrom(mounts, head, () => readBody(req, options.maxBody))),
    use(apis) {
      mounts = mountsOf(apis);
      return mounts;
    },
  };
}

/** The answer of the API that is at this path. The body is only read if there is one. */
export async function answerFrom(mounts: readonly Mount[], { method, path, query, headers }: MockHead, readIt: () => Promise<string | MockAnswer>): Promise<MockAnswer> {
  const here = mounts.filter(({ base }) => path === base || path.startsWith(`${base}/`)).sort((a, b) => b.base.length - a.base.length);
  const allow = new Set<string>();
  for (const { api, base } of here) {
    const found = api.mock.find(method, path.slice(base.length) || "/");
    if (found === undefined) continue;
    if ("allow" in found) {
      for (const m of found.allow) allow.add(m);
      continue;
    }
    const body = await readIt();
    if (typeof body !== "string") return body;
    const request: MockRequest = { path, query, headers, body };
    const result = found.answer(request);
    return !api.deprecated ? result : { ...result, headers: { ...result.headers, ...deprecation(api) } };
  }
  if (allow.size > 0) {
    const methods = [...allow].join(", ");
    if (method === "OPTIONS") return { status: 204, headers: { allow: methods }, body: "" };
    return problem(405, "METHOD_NOT_ALLOWED", "Method not allowed", `the API has no ${method} for this path; it has ${methods}`, { allow: methods });
  }
  const places = [...new Set(mounts.map((m) => `${m.base}/`))].slice(0, 20).join(", ");
  return problem(404, "NOT_FOUND", "Not found", here.length > 0 ? "the API has no such path" : `there is no API here; the paths of this mock start with ${places}`);
}

const keyOf = (req: IncomingMessage) => {
  const key = req.headers["idempotency-key"];
  return key === undefined ? "" : `, Idempotency-Key: ${visible(String(key).slice(0, 100))}`;
};

/** Sends the answers that `answer` gives, and logs them. */
export function createAnswerServer(options: MockServerOptions, answer: (req: IncomingMessage, head: MockHead, res: ServerResponse) => Promise<MockAnswer>): Server {
  const pages = options.pages ?? (() => true);
  return createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const start = performance.now();
    const url = req.url ?? "/";
    const at = url.indexOf("?");
    const path = at === -1 ? url : url.slice(0, at);
    let result: MockAnswer;
    try {
      const method = req.method ?? "GET";
      const headers = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(", ") : v]));
      if (options.localOnly && !isLocal(req.headers.host)) result = problem(403, "LOCAL_ONLY", "Not allowed", "this mock only answers to localhost; --host makes it answer to other names");
      // A browser asks first whether a page may call the API. That isn't a request for the API's own OPTIONS
      else if (method === "OPTIONS" && req.headers["access-control-request-method"] !== undefined && localOrigin(req) !== undefined && pages(path)) result = { status: 204, headers: {}, body: "" };
      else result = await answer(req, { method, path, query: at === -1 ? "" : url.slice(at + 1), headers }, res);
    } catch (err) {
      if (res.destroyed) return; // the client went away
      options.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
      result = problem(500, "INTERNAL_ERROR", "Something went wrong in the mock", "internal error; the log of the mock has the details");
    }
    const empty = result.status === 204 || result.status === 304;
    // Who can read the answers is up to the mock, not to the API's gateway
    const headers = Object.fromEntries(Object.entries(result.headers).filter(([name]) => !/^access-control-/i.test(name)));
    if (result.dropped === true) req.socket.destroy();
    else if (!res.destroyed) {
      const length = empty ? {} : { "content-length": String(Buffer.byteLength(result.body)) };
      try {
        res.writeHead(result.status, { "cache-control": "no-store", ...headers, ...length, ...(pages(path) ? cors(req) : {}) });
        res.end(req.method === "HEAD" || empty ? undefined : result.body);
      } catch (err) {
        options.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
        result = { status: 500, headers: {}, body: "" };
        if (res.headersSent) res.destroy();
        else res.writeHead(500, { "content-length": "0" }).end();
      }
      if (!req.complete) req.resume(); // what isn't read would keep the connection busy
    }
    // Without the query, which can have credentials
    options.log(`${req.method} ${visible(path)} ${result.dropped === true ? "no answer" : result.status} ${Math.round(performance.now() - start)} ms${result.reason === undefined ? "" : `: ${visible(result.reason)}`}${options.keys === true ? keyOf(req) : ""}`);
    for (const issue of result.issues ?? []) options.log(`  ${line(issue)}`);
    for (const warning of result.warnings ?? []) options.log(`  ${line(warning)}`);
    for (const what of result.unchecked ?? []) options.log(`  ⚠ ${visible(what)}`);
  });
}

export function problem(status: number, code: MockCode, title: string, detail: string, headers: Readonly<Record<string, string>> = {}): MockAnswer {
  return { status, headers: { "content-type": "application/problem+json", ...headers }, body: `${JSON.stringify({ title, status, code, detail }, null, 2)}\n`, reason: detail };
}

const line = (issue: MockIssue) => `${issue.severity === "warn" ? "⚠" : "✖"} ${visible(issue.message)}  ${issue.ruleId}`;

/** Text from a request or a description can't move the cursor or make lines of its own. */
export const visible = (text: string) => text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

export interface ReadLimits {
  readonly most: number;
  /** Told about each part that arrives. When it returns false, there is no room for more. */
  readonly room?: (bytes: number) => boolean;
  /** For all of it. */
  readonly timeoutMs?: number;
}

/** The body as text, or why it can't be read. */
export async function readBody(req: IncomingMessage, most: number): Promise<string | MockAnswer> {
  const body = await readBytes(req, { most });
  if (!Buffer.isBuffer(body)) return body;
  try {
    return body.toString("utf8");
  } catch {
    return tooLarge(most); // more than a string can hold
  }
}

const tooLarge = (most: number) => problem(413, "TOO_LARGE", "The request is too large", `a request can have ${most / 1024 / 1024} MB; --max-body sets the limit`, { connection: "close" });

export async function readBytes(req: IncomingMessage, { most, room, timeoutMs }: ReadLimits): Promise<Buffer | MockAnswer> {
  if ((req.headers["content-encoding"] ?? "identity") !== "identity") return problem(415, "UNSUPPORTED_ENCODING", "Unsupported encoding", "the mock doesn't read compressed requests", { connection: "close" });
  if (Number(req.headers["content-length"] ?? 0) > most) return tooLarge(most);
  let chunks: Buffer[] = [];
  let size = 0;
  let timer: NodeJS.Timeout | undefined;
  // Not `for await`, which would close the connection when it stops early
  return new Promise<Buffer | MockAnswer>((resolve, reject) => {
    let refused = false;
    const refuse = (why: MockAnswer) => {
      refused = true;
      chunks = [];
      resolve(why);
    };
    if (timeoutMs !== undefined) timer = setTimeout(() => refuse(problem(408, "REQUEST_TIMEOUT", "The request took too long", `the body of the request didn't arrive within ${timeoutMs / 1000} seconds`, { connection: "close" })), timeoutMs);
    req.on("data", (chunk: Buffer) => {
      if (refused) return;
      size += chunk.length;
      if (size > most) refuse(tooLarge(most));
      else if (room?.(chunk.length) === false) refuse(problem(503, "BUSY", "Not possible at the moment", "there are too many requests; try again soon", { "retry-after": "2", connection: "close" }));
      else chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
    req.on("close", () => reject(new Error("the client went away")));
  }).finally(() => clearTimeout(timer));
}

const LOCAL = /^(?:localhost|[a-z0-9-]{1,63}\.localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::\d{1,5})?$/i;
export const isLocal = (host: string | undefined): boolean => LOCAL.test(host ?? "");

function localOrigin(req: IncomingMessage): string | undefined {
  const { origin } = req.headers;
  return origin !== undefined && /^https?:\/\//.test(origin) && isLocal(origin.slice(origin.indexOf("//") + 2)) ? origin : undefined;
}

/** Pages that are being developed on this computer can use the mock. */
function cors(req: IncomingMessage): Record<string, string> {
  const origin = localOrigin(req);
  if (origin === undefined) return {};
  const asked = req.headers["access-control-request-headers"];
  const method = req.headers["access-control-request-method"];
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-credentials": "true",
    "access-control-expose-headers": "Deprecation, Sunset, Location, Link, ETag, Retry-After, WWW-Authenticate, X-Mock-Issues",
    vary: "Origin",
    ...(method !== undefined ? { "access-control-allow-methods": method } : {}),
    ...(asked !== undefined ? { "access-control-allow-headers": asked } : {}),
  };
}

/** RFC 9745 wants the time since when, which nobody has said: any time that has passed means that it is deprecated. RFC 8594 has `Sunset`. */
function deprecation(api: MockApi): Record<string, string> {
  const last = api.sunset === undefined ? undefined : new Date(`${api.sunset}T23:59:59Z`);
  return { deprecation: "@0", ...(last !== undefined && !Number.isNaN(last.getTime()) ? { sunset: last.toUTCString() } : {}) };
}
