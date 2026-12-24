/** "Try it" with a server: the request that the form makes goes there, and not to the mock in the page. */
import { works, type MockAsk, type MockSend, type MockSent, type Session } from "./session.ts";

export interface Remote {
  /** Where the API is, such as "https://api.example.com/v1". */
  readonly base: string;
  /** It is `apiward mock`, which can be asked for an answer. */
  readonly mock: boolean;
  /** Sent with each request, instead of those in the form with the same name. */
  readonly headers: Readonly<Record<string, string>>;
}

type Request = MockSent["request"];
const PATIENCE = 60_000;

const stepsOf = (target: string): string[] => (target.split(/[?#]/, 1)[0] ?? "").split("/");

/**
 * Why a request isn't sent, and no command for it is shown either. A description that somebody else wrote
 * can have a path such as "/../../admin". And without its value, "/pets/{id}" would be all pets.
 */
export function refusalOf(base: string, path: string, target: string): string | undefined {
  const root = base.replace(/\/+$/, "");
  const { origin, pathname } = new URL(`${root}/`);
  const url = URL.canParse(`${root}${target}`) ? new URL(`${root}${target}`) : undefined;
  // Some servers decode a slash before they look at the dots
  const dots = stepsOf(target).some((s) => s.split(/\\|%2f|%5c/i).some((part) => /^(?:\.|%2e){1,2}$/i.test(part)));
  if (url === undefined || url.origin !== origin || !url.pathname.startsWith(pathname) || dots) return 'This request isn\'t sent: with "." or ".." in its path, it could leave the API.';
  const steps = stepsOf(target);
  const without = stepsOf(path).find((s, i) => s.includes("{") && s.replace(/\{[^{}]*\}/g, "") === steps[i]);
  return without === undefined ? undefined : `Fill in ${without} first: without it, this would be another request.`;
}

/** In the query, as names of examples can have commas. */
function wishes({ code, example, made }: MockSend["prefer"]): string {
  return [...(code !== undefined ? [`__code=${code}`] : []), ...(example !== undefined ? [`__example=${encodeURIComponent(example)}`] : []), ...(made !== undefined ? ["__dynamic=true", `__seed=${made}`] : [])].join("&");
}

/** What a page can send. If it isn't what the form says, nothing is sent. */
function payloadOf(remote: Remote, method: string, what: MockSend, { headers, body, parts }: Request): { readonly headers: Record<string, string>; readonly body?: string | FormData } {
  const sent: Record<string, string> = { ...headers };
  if (method === "GET" || method === "HEAD") {
    if (body !== "" || parts !== undefined) throw new Error(`A browser can't send a body with ${method}. The command can.`);
    return { headers: sent };
  }
  if (parts === undefined) return { headers: sent, ...(body !== "" ? { body } : {}) };
  // Our mock doesn't look into forms. A real API does, and what was typed as the body of one isn't in the parts
  if (!remote.mock && (parts.some((p) => p.value === undefined) || /^multipart\//i.test(what.body?.type ?? ""))) throw new Error("This page can't send files or multipart bodies. The command can, with your values in it.");
  if (parts.length === 1 && parts[0]?.name === "") return { headers: sent, body: "file" };
  delete sent["content-type"]; // the browser's own has the boundary between the parts
  const form = new FormData();
  for (const { name, value } of parts) form.append(name, value ?? new Blob(["file"]));
  return { headers: sent, body: form };
}

async function send(remote: Remote, { method, path }: { readonly method: string; readonly path: string }, what: MockSend, request: Request, local: () => MockSent["answer"] | undefined, cancelled: AbortSignal, patience: number): Promise<MockSent> {
  const refusal = refusalOf(remote.base, path, request.target);
  if (refusal !== undefined) throw new Error(refusal);
  const url = `${remote.base}${request.target}`;
  const { headers, body } = payloadOf(remote, method, what, request);
  const wanted = remote.mock ? wishes(what.prefer) : "";
  const asked = (address: string) => (wanted === "" ? address : `${address}${address.includes("?") ? "&" : "?"}${wanted}`);
  const late = AbortSignal.timeout(patience);
  let answer: { readonly status: number; readonly headers: Record<string, string>; readonly body: string };
  let redirected: boolean;
  try {
    // A redirect could lead out of the API, with the same method and headers
    const res = await fetch(asked(url), { method, headers, redirect: "manual", signal: AbortSignal.any([cancelled, late]), ...(body !== undefined ? { body } : {}) });
    redirected = res.type === "opaqueredirect";
    answer = { status: res.status, headers: Object.fromEntries(res.headers), body: await res.text() };
  } catch (err) {
    if (late.aborted) throw new Error(`${new URL(url).origin} didn't finish its answer within ${patience / 1000} seconds.`);
    throw new Error(`${new URL(url).origin} gave no answer: it can't be reached, or it doesn't let this page read it (CORS). ${err instanceof Error ? err.message : ""}`.trim());
  }
  const sent = { url, request: { ...request, target: asked(request.target) }, given: false };
  if (redirected) {
    // A browser hides it. The mock in the page has the same answer
    const same = remote.mock ? local() : undefined;
    if (same !== undefined && same.status >= 300 && same.status < 400) return { ...sent, answer: { ...same, reason: "a browser hides redirects from a page. This is what the mock answers" } };
    throw new Error("The server answered with a redirect. This page doesn't follow it, because it could lead out of the API. The command shows where it leads if you add -i.");
  }
  const cookie = Object.keys(headers).includes("cookie");
  return { ...sent, answer: { ...answer, ...(cookie ? { reason: "a page can't send cookies of its own, so the server didn't get those of the form. The command sends them" } : {}) } };
}

export interface RemoteAsk {
  readonly ask: MockAsk;
  /** Stop waiting for the last answer. */
  cancel(): void;
}

/** Asks the page for all but the answer. */
export function withRemote(session: Session, ask: MockAsk, remote: Remote, patience = PATIENCE): RemoteAsk {
  const ours = Object.fromEntries(Object.entries(remote.headers).map(([name, value]) => [name.toLowerCase(), value]));
  let last = new AbortController();
  const complete = (what: MockSend): Request | undefined => {
    const request = session.request(what);
    if (request === undefined) return undefined;
    const typed = Object.fromEntries(Object.entries(request.headers).map(([name, value]) => [name.toLowerCase(), value]));
    if (what.body?.value.trim() !== "") return { ...request, headers: { ...typed, ...ours } };
    // Who empties the body wants none, also not the example of a file
    delete typed["content-type"];
    return { target: request.target, headers: { ...typed, ...ours }, body: "" };
  };
  return {
    cancel: () => last.abort(),
    ask: (async (what: { readonly send?: MockSend; readonly request?: MockSend }) => {
      if (what.request !== undefined) {
        const request = complete(what.request);
        return request === undefined ? {} : { request };
      }
      if (what.send === undefined) return (ask as (w: typeof what) => Promise<object>)(what);
      let wanted = what.send;
      const request = complete(wanted);
      const operation = session.apis.find((a) => a.id === wanted.api)?.operations[wanted.operation];
      if (request === undefined || operation === undefined) return {};
      if (remote.mock && wanted.prefer.made !== undefined) {
        // The page has the same mock, and knows whether data can be generated. If not, the example answers
        const known = session.send(wanted)?.answer;
        const { made: _, ...prefer } = wanted.prefer;
        if (known === undefined || !works(known)) wanted = { ...wanted, prefer };
      }
      last.abort();
      last = new AbortController();
      return { sent: await send(remote, operation, wanted, request, () => session.send(wanted)?.answer, last.signal, patience) };
    }) as MockAsk,
  };
}
