/** Reads recorded traffic: HAR 1.2, as browsers, proxies and test tools write it, or a file with one request and answer per line. */
import type { Exchange } from "@apiward/engine";
import { isRecord } from "../compare.ts";

export class RecordingProblem extends Error {}

type Body = { readonly body?: string };

/** `file` is only for messages. Nothing that couldn't be read is left out silently. */
export function readRecording(bytes: Uint8Array, file: string): { readonly exchanges: Exchange[]; readonly unanswered: number; readonly lost: Exchange[] } {
  let text: string;
  try {
    // `>` in Windows PowerShell writes UTF-16. A decoder leaves out the mark at the start
    text = new TextDecoder(bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le" : "utf-8").decode(bytes);
  } catch {
    throw new RecordingProblem(`${file} is too large to read at once; split it`);
  }
  if (text.trim() === "") throw new RecordingProblem(`${file} is empty`);
  const whole = parsed(text);
  if (isRecord(whole) && isRecord(whole["log"]) && Array.isArray(whole["log"]["entries"])) return collect(whole["log"]["entries"].map((e, i) => [`entry ${i + 1}`, e] as const), file, fromHar);
  const lines = text.split("\n").flatMap((l, i) => (l.trim() === "" ? [] : [[`line ${i + 1}`, whole !== undefined && isRecord(whole) ? whole : parsed(l)] as const]));
  return collect(whole !== undefined && isRecord(whole) ? lines.slice(0, 1) : lines, file, fromLine);
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function collect(entries: readonly (readonly [string, unknown])[], file: string, read: (entry: Record<string, unknown>, at: string) => Exchange | "unanswered" | string[]) {
  const exchanges: Exchange[] = [];
  /** Those of `unanswered` that went to an address. The status is 0 if there was none. */
  const lost: Exchange[] = [];
  let unanswered = 0;
  for (const [place, entry] of entries) {
    const at = `${place} of ${file}`;
    const result = isRecord(entry) ? read(entry, at) : ['it isn\'t a JSON object; a line looks like {"request": {"method": "GET", "url": "/orders"}, "response": {"status": 200, "body": []}}'];
    if (result === "unanswered") {
      unanswered++;
      const sent = isRecord(entry) ? unansweredBy(entry, at, read) : undefined;
      if (sent !== undefined) lost.push(sent);
    }
    else if (Array.isArray(result)) throw new RecordingProblem(`${at} can't be read: ${result[0]}`);
    else exchanges.push(result);
  }
  return { exchanges, unanswered, lost };
}

/** What was sent, to `ws:` addresses too. */
function unansweredBy(entry: Record<string, unknown>, at: string, read: (entry: Record<string, unknown>, at: string) => Exchange | "unanswered" | string[]): Exchange | undefined {
  const request = isRecord(entry["request"]) ? entry["request"] : {};
  const response = isRecord(entry["response"]) ? entry["response"] : {};
  const isAnswered = typeof response["status"] === "number" && response["status"] !== 0;
  const found = read({ ...entry, request: { ...request, url: String(request["url"]).replace(/^ws(s?:)/i, "http$1") }, response: isAnswered ? response : { status: 200 } }, at);
  if (found === "unanswered" || Array.isArray(found)) return undefined;
  const { answerBody: _none, ...sent } = found;
  return isAnswered ? sent : { ...sent, status: 0, answerHeaders: {} };
}

/** Undefined for what isn't an address. */
export function splitUrl(url: string): Pick<Exchange, "origin" | "path" | "query"> | undefined {
  const clean = url.split("#", 1)[0] as string;
  const mark = clean.indexOf("?");
  const [before, query] = mark === -1 ? [clean, ""] : [clean.slice(0, mark), clean.slice(mark + 1)];
  if (before.startsWith("/")) return { path: before, query };
  if (!/^https?:\/\//i.test(before)) return undefined;
  try {
    const { origin } = new URL(before);
    const slash = before.indexOf("/", before.indexOf("//") + 2);
    // As it was sent: a URL object would change how some characters are written
    return { origin, path: slash === -1 ? "/" : before.slice(slash), query };
  } catch {
    return undefined;
  }
}

/** HAR has this name, and lines can have it too. */
function timeOf(entry: Record<string, unknown>): string | undefined {
  const time = typeof entry["startedDateTime"] === "string" ? Date.parse(entry["startedDateTime"]) : NaN;
  return Number.isNaN(time) ? undefined : new Date(time).toISOString();
}

function common(entry: Record<string, unknown>, at: string): { readonly request: Record<string, unknown>; readonly response: Record<string, unknown>; readonly base: Pick<Exchange, "at" | "time" | "method" | "origin" | "path" | "query" | "status"> } | "unanswered" | string[] {
  const { request, response } = entry;
  if (!isRecord(request)) return ['it has no "request"'];
  const { method, url } = request;
  if (typeof method !== "string" || typeof url !== "string") return ['the request needs a "method" and a "url"'];
  const address = splitUrl(url);
  if (address === undefined) return /^[a-z][a-z\d+.-]*:/i.test(url) ? "unanswered" : ['the "url" must start with http://, https:// or /'];
  // Browsers write 0 for what was cancelled or blocked
  if (response === undefined || response === null || (isRecord(response) && response["status"] === 0)) return "unanswered";
  const status = isRecord(response) ? response["status"] : undefined;
  if (!isRecord(response) || !Number.isInteger(status) || (status as number) < 100 || (status as number) > 599) return ['the response needs a "status" such as 200'];
  const time = timeOf(entry);
  return { request, response, base: { at, ...(time !== undefined ? { time } : {}), method: method.toUpperCase(), ...address, status: status as number } };
}

function fromHar(entry: Record<string, unknown>, at: string): Exchange | "unanswered" | string[] {
  const read = common(entry, at);
  if (typeof read === "string" || Array.isArray(read)) return read;
  const { request, response, base } = read;
  const [headers, answerHeaders] = [request, response].map((r) => headersOf(r["headers"])) as [Exchange["headers"], Exchange["headers"]];
  const sent = harRequestBody(request);
  const type = isRecord(request["postData"]) && typeof request["postData"]["mimeType"] === "string" ? request["postData"]["mimeType"] : "";
  const content = isRecord(response["content"]) ? response["content"] : {};
  const mime = typeof content["mimeType"] === "string" && content["mimeType"] !== "x-unknown" ? content["mimeType"] : "";
  const got = harAnswerBody(content);
  return {
    ...base,
    headers: headers["content-type"] === undefined && type !== "" ? { ...headers, "content-type": type } : headers,
    ...sent,
    // What the browser took it for is all there is if the header was left out
    answerHeaders: answerHeaders["content-type"] === undefined && mime !== "" && Object.keys(answerHeaders).length === 0 ? { "content-type": mime } : answerHeaders,
    ...(got.body !== undefined ? { answerBody: got.body } : {}),
  };
}

/** A size of -1, or none, means that nobody knows. */
function harRequestBody({ method, postData, bodySize }: Record<string, unknown>): Body {
  const none: Body = bodySize === 0 || (!(typeof bodySize === "number" && bodySize > 0) && /^(?:GET|HEAD|DELETE|OPTIONS|TRACE)$/i.test(String(method))) ? { body: "" } : {};
  if (!isRecord(postData)) return none;
  const { text, params, mimeType, encoding } = postData;
  if (typeof text === "string" && text !== "") return encoding === "base64" ? decoded(text) : { body: text };
  // Forms can have their fields instead of the text
  if (Array.isArray(params) && params.length > 0) {
    if (typeof mimeType !== "string" || !/^application\/x-www-form-urlencoded/i.test(mimeType)) return {};
    return { body: params.flatMap((p) => (isRecord(p) && typeof p["name"] === "string" ? [`${encodeURIComponent(p["name"])}=${encodeURIComponent(String(p["value"] ?? ""))}`] : [])).join("&") };
  }
  return none;
}

function harAnswerBody({ text, encoding, size }: Record<string, unknown>): Body {
  if (typeof text === "string" && text !== "") return encoding === "base64" ? decoded(text) : { body: text };
  // Without the text, the size says whether there was one
  return size === 0 ? { body: "" } : {};
}

function decoded(base64: string): Body {
  try {
    return { body: new TextDecoder("utf-8").decode(Buffer.from(base64, "base64")) };
  } catch {
    return {};
  }
}

/** Such as `{"request": {"method": "GET", "url": "/orders", "headers": {}, "body": {}}, "response": {"status": 200, "headers": {}, "body": []}}`. */
function fromLine(entry: Record<string, unknown>, at: string): Exchange | "unanswered" | string[] {
  const read = common(entry, at);
  if (typeof read === "string" || Array.isArray(read)) return read;
  const { request, response, base } = read;
  const [sent, got] = [lineBody(request), lineBody(response)];
  const [headers, answerHeaders] = [withType(headersOf(request["headers"]), request["body"]), withType(headersOf(response["headers"]), response["body"])];
  return { ...base, headers, ...(sent.body !== undefined ? { body: sent.body } : {}), answerHeaders, ...(got.body !== undefined ? { answerBody: got.body } : {}) };
}

/** Text is as it was sent; anything else is JSON. Null is a body that isn't known, and none at all is an empty one. */
function lineBody({ body }: Record<string, unknown>): Body {
  return body === undefined ? { body: "" } : body === null ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) };
}

const withType = (headers: Exchange["headers"], body: unknown) => (headers["content-type"] === undefined && typeof body !== "string" && body !== undefined && body !== null ? { ...headers, "content-type": "application/json" } : headers);

/** A list of names and values, or an object. Names in small letters; the same name twice is one list. */
function headersOf(value: unknown): Record<string, string | undefined> {
  const pairs = Array.isArray(value) ? value.flatMap((h) => (isRecord(h) && typeof h["name"] === "string" ? [[h["name"], h["value"]] as const] : [])) : isRecord(value) ? Object.entries(value) : [];
  const out = new Map<string, string>();
  for (const [name, v] of pairs) {
    if (name.startsWith(":") || v === null || v === undefined) continue; // `:path` and such are how HTTP/2 writes the first line
    const key = name.toLowerCase();
    const written = Array.isArray(v) ? v.map(String).join(", ") : String(v);
    const before = out.get(key);
    out.set(key, before === undefined ? written : `${before}${key === "cookie" ? "; " : ", "}${written}`);
  }
  return Object.fromEntries(out);
}
