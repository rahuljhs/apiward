/** "Try it" with a server: the request that the form makes goes there, and not to the mock in the page. */
import type { MockAsk, MockSend, MockSent, Session } from "./session.ts";

export interface Remote {
  /** Where the API is, such as "https://api.example.com/v1". */
  readonly base: string;
  /** It is `apiward mock`, which can be asked for an answer. */
  readonly mock: boolean;
  /** Sent with each request, over what the form has. */
  readonly headers: Readonly<Record<string, string>>;
}

type Request = MockSent["request"];

/** The address of a request. A path in a description, such as "/../../admin", can't lead out of the API. */
export function addressOf(base: string, target: string): string {
  const root = base.replace(/\/+$/, "");
  const url = new URL(`${root}${target}`);
  const { origin, pathname } = new URL(`${root}/`);
  if (url.origin !== origin || !url.pathname.startsWith(pathname)) throw new Error("This request would leave the API, so it isn't sent.");
  return url.href;
}

/** In the query, as names of examples can have commas. */
function wishes({ code, example, made }: MockSend["prefer"]): string {
  return [...(code !== undefined ? [`__code=${code}`] : []), ...(example !== undefined ? [`__example=${encodeURIComponent(example)}`] : []), ...(made !== undefined ? ["__dynamic=true", `__seed=${made}`] : [])].join("&");
}

function payloadOf(method: string, { headers, body, parts }: Request): { readonly headers: Record<string, string>; readonly body?: string | FormData } {
  const sent: Record<string, string> = { ...headers };
  if (method === "GET" || method === "HEAD") return { headers: sent }; // a browser refuses a body here
  if (parts?.some((p) => p.value === undefined) === true) throw new Error("This page can't send files. The command below can.");
  if (parts === undefined || !/^multipart\//i.test(sent["content-type"] ?? "")) return { headers: sent, ...(body !== "" ? { body } : {}) };
  delete sent["content-type"]; // the browser's own has the boundary between the parts
  const form = new FormData();
  for (const { name, value = "" } of parts) form.append(name, value);
  return { headers: sent, body: form };
}

async function send(remote: Remote, method: string, request: Request, prefer: MockSend["prefer"]): Promise<MockSent> {
  const { headers, body } = payloadOf(method, request);
  const url = addressOf(remote.base, request.target);
  const wanted = remote.mock ? wishes(prefer) : "";
  let res: Response;
  try {
    res = await fetch(wanted === "" ? url : `${url}${url.includes("?") ? "&" : "?"}${wanted}`, { method, headers, ...(body !== undefined ? { body } : {}) });
  } catch (err) {
    throw new Error(`${new URL(url).origin} gave no answer: it can't be reached, or it doesn't let this page read it (CORS). ${err instanceof Error ? err.message : ""}`.trim());
  }
  return {
    url,
    request,
    answer: {
      status: res.status,
      headers: Object.fromEntries(res.headers),
      body: await res.text(),
      ...(Object.keys(headers).some((name) => name.toLowerCase() === "cookie") ? { reason: "a page can't send cookies of its own, so the server didn't get the ones above. The command below sends them" } : {}),
    },
    given: false,
  };
}

/** Asks the page for all but the answer. */
export function withRemote(session: Session, ask: MockAsk, remote: Remote): MockAsk {
  const complete = (what: MockSend): Request | undefined => {
    const request = session.request(what);
    return request && { ...request, headers: { ...request.headers, ...remote.headers } };
  };
  return (async (what: { readonly send?: MockSend; readonly request?: MockSend }) => {
    if (what.request !== undefined) {
      const request = complete(what.request);
      return request === undefined ? {} : { request };
    }
    if (what.send === undefined) return (ask as (w: typeof what) => Promise<object>)(what);
    const request = complete(what.send);
    const operation = session.apis.find((a) => a.id === what.send?.api)?.operations[what.send.operation];
    if (request === undefined || operation === undefined) return {};
    return { sent: await send(remote, operation.method, request, what.send.prefer) };
  }) as MockAsk;
}
