/** Forwards requests to a real API, and tells what was sent and answered (FR-MOCK-9). It changes nothing, and keeps nothing. */
import { createServer, request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";
import type { Exchange } from "@apiward/engine";
import { isLocal } from "./index.ts";

export interface ProxyOptions {
  /** Where requests go. A path in it comes before that of each request. */
  readonly upstream: URL;
  /** Only answer to requests that name this computer: a web page could point its own name at it. */
  readonly localOnly: boolean;
  /** Larger bodies are forwarded, but not looked into. */
  readonly maxBody: number;
  /** After each answer. */
  readonly seen: (exchange: Exchange, ms: number) => void;
  /** What couldn't be forwarded. */
  readonly failed: (what: string) => void;
}

/** About one connection, and not about the message (RFC 9110, 7.6.1). */
const HOP = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade"]);

/** As they were sent, with names as they were written and in their order. */
function forwarded(raw: readonly string[], connection: string | undefined, without: ReadonlySet<string>): string[] {
  const named = new Set((connection ?? "").split(",").map((n) => n.trim().toLowerCase()));
  const out: string[] = [];
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const name = (raw[i] as string).toLowerCase();
    if (!HOP.has(name) && !named.has(name) && !without.has(name)) out.push(raw[i] as string, raw[i + 1] as string);
  }
  return out;
}

/** Without a length, Node would send an empty body in chunks, which some servers refuse. */
function length(req: IncomingMessage): string[] {
  if (req.headers["transfer-encoding"] !== undefined) return ["Transfer-Encoding", "chunked"];
  return req.headers["content-length"] === undefined && !/^(?:GET|HEAD|DELETE|OPTIONS|TRACE)$/.test(req.method ?? "") ? ["Content-Length", "0"] : [];
}

export function withoutSlash(path: string): string {
  let end = path.length;
  while (path[end - 1] === "/") end--;
  return path.slice(0, end);
}

/** Listens along. Undefined when it was more than `most`. */
function copy(from: IncomingMessage, most: number): () => Buffer | undefined {
  let chunks: Buffer[] | undefined = [];
  let size = 0;
  from.on("data", (chunk: Buffer) => {
    size += chunk.length;
    if (size > most) chunks = undefined;
    else chunks?.push(chunk);
  });
  return () => chunks && Buffer.concat(chunks);
}

/** Undefined for what can't be read. */
function textOf(bytes: Buffer | undefined, encoding: string | undefined, most: number): string | undefined {
  if (bytes === undefined) return undefined;
  if (bytes.length === 0) return "";
  try {
    // A small body can become a very large one
    const options = { maxOutputLength: most };
    const how = (encoding ?? "identity").trim().toLowerCase();
    const plain = how === "identity" || how === "" ? bytes : how === "gzip" || how === "x-gzip" ? gunzipSync(bytes, options) : how === "br" ? brotliDecompressSync(bytes, options) : how === "deflate" ? inflateSync(bytes, options) : undefined;
    return plain?.toString("utf8");
  } catch {
    return undefined;
  }
}

const joined = (headers: IncomingHttpHeaders): Record<string, string | undefined> => Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(", ") : v]));

export function createProxy({ upstream, localOnly, maxBody, seen, failed }: ProxyOptions): Server {
  const send = upstream.protocol === "https:" ? httpsRequest : httpRequest;
  const base = withoutSlash(upstream.pathname);
  const refuse = (res: ServerResponse, status: number, title: string, detail: string) => {
    if (res.headersSent) return void res.destroy();
    res.writeHead(status, { "content-type": "application/problem+json" }).end(`${JSON.stringify({ title, status, detail }, null, 2)}\n`);
  };
  let count = 0;
  return createServer((req, res) => {
    const start = performance.now();
    const url = req.url ?? "/";
    if (localOnly && !isLocal(req.headers.host)) return refuse(res, 403, "Not allowed", "this proxy only answers to localhost; --host makes it answer to other names");
    // `GET http://other.example/`: it is for one API, and not for the rest of the network
    if (!url.startsWith("/")) return refuse(res, 400, "Not possible", "the request must have a path");
    const number = ++count;
    const mark = url.indexOf("?");
    const path = base + (mark === -1 ? url : url.slice(0, mark));
    const sent = copy(req, maxBody);
    let answered = false;
    const out = send(
      {
        protocol: upstream.protocol,
        hostname: upstream.hostname.replace(/^\[|\]$/g, ""),
        ...(upstream.port !== "" ? { port: upstream.port } : {}),
        method: req.method,
        path: base + url,
        headers: ["Host", upstream.host, ...forwarded(req.rawHeaders, req.headers.connection, new Set(["host"])), ...length(req)] as unknown as Record<string, string>,
      },
      (answer) => {
        answered = true;
        const got = copy(answer, maxBody);
        const status = answer.statusCode ?? 502;
        try {
          res.writeHead(status, answer.statusMessage, forwarded(answer.rawHeaders, answer.headers.connection, new Set()));
        } catch {
          answer.destroy();
          failed(`${req.method} ${url.split("?", 1)[0]}: the answer isn't valid HTTP, so it wasn't compared`);
          return refuse(res, 502, "No answer", `the answer of ${upstream.origin} isn't valid HTTP`);
        }
        let told = false;
        const tell = (complete: boolean) => {
          if (told) return;
          told = true;
          const [body, answerBody] = [req.complete ? textOf(sent(), req.headers["content-encoding"], maxBody) : undefined, complete ? textOf(got(), answer.headers["content-encoding"], maxBody) : undefined];
          seen({ at: `request ${number}`, method: req.method ?? "GET", origin: upstream.origin, path, query: mark === -1 ? "" : url.slice(mark + 1), headers: joined(req.headers), ...(body !== undefined ? { body } : {}), status, answerHeaders: joined(answer.headers), ...(answerBody !== undefined ? { answerBody } : {}) }, performance.now() - start);
        };
        answer.pipe(res);
        answer.on("error", () => {
          // A client that read enough of a stream goes away: the status and the headers were there
          if (res.destroyed) return tell(false);
          failed(`${req.method} ${url.split("?", 1)[0]}: the answer stopped in the middle, so it wasn't compared`);
          res.destroy();
        });
        answer.on("end", () => tell(true));
      },
    );
    out.on("error", (err: NodeJS.ErrnoException) => {
      // An API can refuse a large request before it has read all of it. The answer goes on, or fails by itself
      if (answered) return;
      if (res.destroyed) return res.headersSent ? undefined : failed(`${req.method} ${url.split("?", 1)[0]}: the client went away before the answer`);
      failed(`${req.method} ${url.split("?", 1)[0]}: ${upstream.origin} can't be reached (${err.code ?? err.message})`);
      refuse(res, 502, "No answer", `${upstream.origin} can't be reached`);
    });
    // The client went away
    res.on("close", () => void (res.writableFinished || out.destroy()));
    req.pipe(out);
  });
}
