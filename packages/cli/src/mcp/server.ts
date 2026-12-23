/**
 * `apiward mcp`: the checks as tools for AI agents, over the Model Context Protocol on
 * stdin and stdout.
 *
 * Since 2026-07-28 each request says which version of the protocol it uses. Clients for
 * earlier versions open with `initialize`, and are answered as before.
 */
import { realpathSync, statSync } from "node:fs";
import { availableParallelism } from "node:os";
import type { Readable, Writable } from "node:stream";
import { VERSION } from "../runner.ts";
import { runner } from "./run.ts";
import { listed, toolNamed, ToolProblem, verify } from "./tools.ts";

const CURRENT = "2026-07-28";
/** Newest first. 2025-03-26 isn't here: it has batches, which no other version has. */
const EARLIER = ["2025-11-25", "2025-06-18", "2024-11-05"];
const META = "io.modelcontextprotocol/";
const HOUR = 3_600_000;
const LONGEST_LINE = 4 * 1024 * 1024;

const INSTRUCTIONS =
  "Apiward checks API descriptions (OpenAPI, Swagger 2.0, GraphQL SDL). After you write or change one, run `check` and correct the errors. Before you finish a change to an API that has clients, run `diff` with the main branch as `base`, and prefer the way in `instead` to a breaking change. Don't accept a breaking change or turn off a rule without asking the user.";

type Id = string | number;
type Fields = Readonly<Record<string, unknown>>;

class RpcError extends Error {
  readonly code: number;
  readonly data: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

const isFields = (v: unknown): v is Fields => typeof v === "object" && v !== null && !Array.isArray(v);

export interface McpOptions {
  readonly folder: string;
  /** The file of this command line. */
  readonly main: string;
  readonly timeoutMs?: number;
  /** For severities. Default: the one in the config, or ci. */
  readonly context?: string;
}

/** Ends when the client closes the connection. */
export function runMcp(input: Readable, output: Writable, options: McpOptions): Promise<number> {
  const folder = realpathSync(options.folder);
  if (!statSync(folder).isDirectory()) throw new Error(`${options.folder} is not a folder`);
  const command = runner({ main: options.main, folder, timeoutMs: options.timeoutMs ?? 120_000, atOnce: Math.max(1, Math.min(4, availableParallelism() - 1)) });
  const { context } = options;
  const running = new Map<Id, AbortController>();
  /** The client opened with `initialize`. */
  let earlier = false;

  const send = (message: object) => void output.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const fail = (id: Id | null, code: number, message: string, data?: unknown) => send({ ...(id === null ? {} : { id }), error: { code, message, ...(data !== undefined ? { data } : {}) } });

  /** Whether the request is for the current version. Refuses one that is for neither. */
  const isCurrent = (method: string, params: Fields): boolean => {
    const meta = params["_meta"];
    const version = isFields(meta) ? meta[`${META}protocolVersion`] : undefined;
    if (version === undefined) {
      if (earlier || method === "initialize" || method === "ping") return false;
      throw new RpcError(-32602, `_meta needs ${META}protocolVersion (${CURRENT}); clients for earlier versions start with initialize (${EARLIER.join(", ")})`);
    }
    if (version !== CURRENT) throw new RpcError(-32022, "Unsupported protocol version", { supported: [CURRENT, ...EARLIER], requested: version });
    if (!isFields((meta as Fields)[`${META}clientCapabilities`])) throw new RpcError(-32602, `_meta needs ${META}clientCapabilities`);
    return true;
  };

  const call = async (params: Fields, signal: AbortSignal) => {
    const tool = toolNamed(params["name"]);
    if (tool === undefined) throw new RpcError(-32602, `Unknown tool: ${String(params["name"]).slice(0, 100)}`);
    const args = params["arguments"] ?? {};
    if (!isFields(args)) throw new RpcError(-32602, "arguments must be an object");
    try {
      verify(tool, args);
      return { content: [{ type: "text", text: await tool.run(args, { folder, context, signal, command }) }], isError: false };
    } catch (err) {
      if (!(err instanceof ToolProblem)) throw err;
      return { content: [{ type: "text", text: err.message }], isError: true };
    }
  };

  const respond = async (method: string, params: Fields, signal: AbortSignal): Promise<object> => {
    const current = isCurrent(method, params);
    const capabilities = { tools: {} };
    const serverInfo = { name: "apiward", title: "Apiward", version: VERSION };
    const complete = (result: object) => (current ? { resultType: "complete", ...result } : result);
    const stays = current ? { ttlMs: HOUR, cacheScope: "public" } : {};
    if (method === "tools/list") return complete({ tools: listed, ...stays });
    if (method === "tools/call") return complete(await call(params, signal));
    if (current && method === "server/discover") return complete({ supportedVersions: [CURRENT, ...EARLIER], capabilities, instructions: INSTRUCTIONS, _meta: { [`${META}serverInfo`]: serverInfo }, ...stays });
    if (!current && method === "ping") return {};
    if (!current && method === "initialize") {
      earlier = true;
      const wanted = params["protocolVersion"];
      return { protocolVersion: EARLIER.find((v) => v === wanted) ?? EARLIER[0], capabilities, serverInfo, instructions: INSTRUCTIONS };
    }
    throw new RpcError(-32601, `Method not found: ${method.slice(0, 100)}`);
  };

  const receive = async (line: string): Promise<void> => {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return fail(null, -32700, "Parse error: each line must be one JSON message");
    }
    if (!isFields(message)) return fail(null, -32600, "Invalid request: a message is a JSON object");
    const { id, method } = message;
    const params = message["params"] ?? {};
    if (typeof method !== "string") {
      // An answer: this server never asks anything
      if ("result" in message || "error" in message) return;
      return fail(null, -32600, "Invalid request: it has no method");
    }
    if (!("id" in message)) {
      const which = isFields(params) ? params["requestId"] : undefined;
      if (method === "notifications/cancelled" && (typeof which === "string" || typeof which === "number")) running.get(which)?.abort();
      return;
    }
    if (typeof id !== "string" && typeof id !== "number") return fail(null, -32600, "Invalid request: id must be a text or a number");
    if (!isFields(params)) return fail(id, -32602, "params must be an object");
    if (running.has(id)) return fail(id, -32600, "Invalid request: another request with this id is still running");
    const stop = new AbortController();
    running.set(id, stop);
    try {
      const result = await respond(method, params, stop.signal);
      if (!stop.signal.aborted) send({ id, result });
    } catch (err) {
      if (stop.signal.aborted) return; // nobody waits for it
      if (err instanceof RpcError) fail(id, err.code, err.message, err.data);
      else {
        process.stderr.write(`apiward: internal error: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
        fail(id, -32603, "Internal error; the server's log has the details");
      }
    } finally {
      running.delete(id);
    }
  };

  return new Promise((resolve) => {
    const end = () => {
      for (const stop of running.values()) stop.abort();
      resolve(0);
    };
    output.on("error", end); // the client is gone
    readLines(input, (line) => void receive(line), () => fail(null, -32600, "Invalid request: the message is too long"), end);
  });
}

/** Each line as soon as it is there. One that is too long is skipped. */
function readLines(input: Readable, onLine: (line: string) => void, onTooLong: () => void, onEnd: () => void): void {
  let parts: Buffer[] = [];
  let size = 0;
  let skipping = false;
  const add = (part: Buffer) => {
    if (skipping) return;
    size += part.length;
    if (size <= LONGEST_LINE) return void parts.push(part);
    skipping = true;
    parts = [];
    onTooLong();
  };
  input.on("data", (chunk: Buffer) => {
    let from = 0;
    for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, from)) {
      add(chunk.subarray(from, end));
      from = end + 1;
      const line = skipping ? "" : Buffer.concat(parts).toString("utf8").trim();
      [parts, size, skipping] = [[], 0, false];
      if (line !== "") onLine(line);
    }
    if (from < chunk.length) add(chunk.subarray(from));
  });
  input.on("end", onEnd);
  input.on("error", onEnd);
}
