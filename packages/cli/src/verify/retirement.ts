/** `apiward retirement`: what recorded traffic says about APIs that are to go. It has numbers and names of the contract, and nothing that was sent. */
import { visible, type ApiConfig, type ApiStatus, type Compared, type Exchange, type ProjectConfig } from "@apiward/engine";
import { displayPath, expandGlobs } from "../project.ts";
import { host, today } from "../runner.ts";
import { loadRival, loadTrafficApi, sortTraffic, UnclearTraffic, type Rival, type TrafficApi, type TrafficSource } from "./apis.ts";
import { readRecordings, VerifyProblem } from "./index.ts";

export interface OperationCalls {
  readonly operation: string;
  readonly requests: number;
  /** By status, as the API answered. */
  readonly answers: Readonly<Record<string, number>>;
  /** When the last request was sent, if the recording says it. */
  readonly last?: string;
}

export interface Calls {
  readonly requests: number;
  readonly last?: string;
  readonly operations: readonly OperationCalls[];
  /** Operations without a request. */
  readonly notSeen: readonly string[];
  /** Requests for it that are for no operation that can be told. */
  readonly other: number;
  /** Requests that another API of the project could have got as well. They aren't in the other numbers. */
  readonly unclear: number;
}

export interface Retirement extends Partial<Calls> {
  readonly api: string;
  readonly status: ApiStatus;
  readonly sunset?: string;
  /** Days from today to the sunset date; negative after it. */
  readonly daysLeft?: number;
  /** `not-seen`: none in this recording, which has requests for the replacement. `unknown`: the recording can't tell. */
  readonly evidence: "used" | "not-seen" | "unknown";
  /** The APIs that supersede it. `failed`: they can't be read. */
  readonly replacements: readonly (Partial<Calls> & { readonly api: string; readonly failed?: string })[];
  readonly next: readonly string[];
  /** Why there is nothing about it. */
  readonly failed?: string;
}

export interface RetirementReport {
  readonly today: string;
  readonly recording: { readonly requests: number; readonly from?: string; readonly to?: string; /** Requests without a time. */ readonly undated: number };
  readonly apis: readonly Retirement[];
  readonly notes: readonly string[];
}

const DAY = 86_400_000;
/** Shorter recordings miss clients that run once a month. */
const MONTH = 30;
/** Older ones say little about now. */
const STALE = 14;

const number = (n: number) => n.toLocaleString("en-US");
const some = (n: number, one: string, many = `${one}s`) => `${number(n)} ${n === 1 ? one : many}`;
const later = (a: string | undefined, b: string | undefined) => (a === undefined || (b !== undefined && b > a) ? b : a);
const daysBetween = (from: string, to: string) => Math.round((Date.parse(to.slice(0, 10)) - Date.parse(from.slice(0, 10))) / DAY);

/** Counts the requests of one API. */
class Counter {
  private readonly api: TrafficApi;
  private readonly calls = new Map<string, { requests: number; answers: Record<string, number>; last: string | undefined }>();
  private readonly unclear = new Set<Exchange>();
  private requests = 0;
  private other = 0;
  private last: string | undefined;

  constructor(api: TrafficApi) {
    this.api = api;
    api.check.usage = this;
  }

  /** Another API could have got it, too. */
  either(e: Exchange): void {
    this.unclear.add(e);
  }

  add({ operations }: Compared, e: Exchange): void {
    if (this.unclear.has(e)) return;
    this.requests++;
    this.last = later(this.last, e.time);
    if (operations.length === 0) this.other++;
    for (const label of new Set(operations.map((o) => o.label))) {
      const calls = this.calls.get(label) ?? { requests: 0, answers: {}, last: undefined };
      this.calls.set(label, calls);
      calls.requests++;
      calls.answers[e.status] = (calls.answers[e.status] ?? 0) + 1;
      calls.last = later(calls.last, e.time);
    }
  }

  result(): Calls {
    const { check } = this.api;
    // Those that succeeded, for operations that the contract doesn't have
    const unknown = check.compared - check.matched;
    return {
      requests: this.requests + unknown,
      ...(this.last !== undefined ? { last: this.last } : {}),
      operations: [...this.calls].map(([operation, { last, ...rest }]) => ({ operation, ...rest, ...(last !== undefined ? { last } : {}) })).sort((a, b) => b.requests - a.requests || (a.operation < b.operation ? -1 : 1)),
      notSeen: check.traffic.operations.map((o) => o.label).filter((label) => !this.calls.has(label)),
      other: this.other + unknown,
      unclear: this.unclear.size,
    };
  }
}

async function sourceOf({ id, entry, files, format, endpoint }: ApiConfig, root: string): Promise<TrafficSource> {
  return { id, ...(entry !== undefined ? { entry } : {}), ...(files !== undefined ? { files: await expandGlobs(root, files) } : {}), ...(format !== undefined ? { format } : {}), ...(endpoint !== undefined ? { endpoint } : {}) };
}

/** `only`: names of APIs. Without any, those that are deprecated. */
export async function retirementReport(config: ProjectConfig, recordings: readonly string[], only: readonly string[]): Promise<RetirementReport> {
  const where = displayPath(config.uri, process.cwd());
  const missing = only.find((id) => !config.apis.some((a) => a.id === id));
  if (missing !== undefined) throw new VerifyProblem(`no API "${missing}" in ${where}`);
  const asked = config.apis.filter((a) => (only.length > 0 ? only.includes(a.id) : a.status === "deprecated"));
  if (asked.length === 0) throw new VerifyProblem(`no API in ${where} has "status: deprecated"; set it, or name an API with --api`);

  const { exchanges, unanswered } = await readRecordings(recordings);
  const notes: string[] = [];
  const failed = new Map<string, string>();
  const counters = new Map<string, Counter>();
  const apis: TrafficApi[] = [];
  const rivals: Rival[] = [];
  // All of them: a request for another API must not count for these
  for (const own of config.apis) {
    const source = await sourceOf(own, config.root);
    const api = await loadTrafficApi(source, host);
    if ("check" in api) {
      apis.push(api);
      counters.set(own.id, new Counter(api));
      continue;
    }
    const why = "failed" in api ? api.failed : `it ${api.other}`;
    failed.set(own.id, why);
    const rival = await loadRival(source, host);
    if (rival !== undefined) rivals.push(rival);
    else if (!asked.includes(own) && "failed" in api) notes.push(`${own.id} can't be read (${why}), so requests for it can be counted for another API`);
  }

  let left: number;
  try {
    left = sortTraffic(exchanges, apis, undefined, false, rivals, { either: (e, api) => counters.get(api.id)?.either(e) });
  } catch (err) {
    if (!(err instanceof UnclearTraffic)) throw err;
    throw new VerifyProblem(`nothing says which GraphQL requests are for which of ${err.ids.join(", ")}; give each an "endpoint" of its own in .apiward.yaml, such as /shop/graphql`);
  }
  if (exchanges.length === 0) throw new VerifyProblem("there are no requests with an answer in the recording");
  if (apis.length > 0 && left === exchanges.length) throw new VerifyProblem(`none of the ${some(exchanges.length, "request")} fits an API in ${where}; the paths of the "servers" in the descriptions must be those that were called`);
  if (left > 0) notes.push(`${some(left, "request fits", "requests fit")} no API of the project, so nothing is said about ${left === 1 ? "it" : "them"}`);
  if (unanswered > 0) notes.push(`${some(unanswered, "request has", "requests have")} no answer in the recording, so ${unanswered === 1 ? "it isn't" : "they aren't"} counted`);

  let from: string | undefined;
  let to: string | undefined;
  let undated = 0;
  for (const { time } of exchanges) {
    if (time === undefined) undated++;
    else {
      if (from === undefined || time < from) from = time;
      to = later(to, time);
    }
  }
  const now = today();
  const recording = { requests: exchanges.length, ...(from !== undefined && to !== undefined ? { from, to } : {}), undated };
  return {
    today: now,
    recording,
    apis: asked.map((api) => retirementOf(api, config, counters, failed, now)),
    notes: [...limitsOf(recording, now), ...notes].map(visible),
  };
}

function retirementOf(api: ApiConfig, config: ProjectConfig, counters: ReadonlyMap<string, Counter>, failed: ReadonlyMap<string, string>, now: string): Retirement {
  const { id, status, sunset } = api;
  const daysLeft = sunset === undefined ? NaN : daysBetween(now, sunset);
  const head = { api: id, status, ...(sunset !== undefined ? { sunset } : {}), ...(Number.isNaN(daysLeft) ? {} : { daysLeft }) };
  const replacements = config.apis.filter((a) => a.supersedes === id).map((a) => ({ api: a.id, ...(counters.get(a.id)?.result() ?? { failed: failed.get(a.id) ?? "it can't be read" }) }));
  const calls = counters.get(id)?.result();
  if (calls === undefined) return { ...head, evidence: "unknown", replacements, next: [], failed: failed.get(id) ?? "it can't be read" };
  // Otherwise nothing shows that the recording was made where its clients call
  const isCovered = replacements.some((r) => "requests" in r && r.requests > 0);
  const evidence = calls.requests > 0 ? "used" : calls.unclear === 0 && isCovered ? "not-seen" : "unknown";
  const names = replacements.map((r) => r.api).join(" or ");
  return {
    ...head,
    ...calls,
    evidence,
    replacements,
    next: [
      ...(evidence === "used" ? [`Keep it for now. Move the clients of the operations above${names === "" ? "" : ` to ${names}`}, then record again`] : []),
      ...(evidence === "used" && daysLeft < 0 ? ["Its sunset date has passed, and it is still called: tell its clients, or set a later date"] : []),
      ...(evidence === "not-seen" ? ["Look for clients that the recording can't have, such as monthly jobs, other regions or partners. Then its owner can decide on `status: retired`"] : []),
      ...(evidence === "unknown" && calls.unclear === 0 ? ["Record where its clients call it, such as at the gateway"] : []),
      ...(calls.unclear > 0 ? ["Record with full addresses, and give each API its own `servers`, so that the versions can be told apart"] : []),
      ...(sunset === undefined && status === "deprecated" ? ["Set a `sunset` date in .apiward.yaml, so that clients know how long it works"] : []),
      ...(replacements.length === 0 ? [`If another API replaces it, give that one \`supersedes: ${id}\``] : []),
    ],
  };
}

/** What the recording can't show, whatever is in it. */
function limitsOf({ requests, from, to, undated }: RetirementReport["recording"], now: string): string[] {
  if (from === undefined || to === undefined) return ["The recording doesn't say when requests were sent, so it can be old, or short"];
  const [length, age] = [daysBetween(from, to) + 1, daysBetween(to, now)];
  return [
    ...(length < MONTH ? [`The recording covers ${some(length, "day")}. Clients that call less often, such as once a month, can be missing`] : []),
    ...(age > STALE ? [`The last request in it is ${some(age, "day")} old. Clients can have come since then`] : []),
    ...(undated > 0 ? [`${number(undated)} of the ${some(requests, "request")} ${undated === 1 ? "has" : "have"} no time`] : []),
  ];
}

const day = (time: string) => time.slice(0, 10);
const lastOf = (last: string | undefined) => (last === undefined ? "" : `, last on ${day(last)}`);
const shown = (all: readonly string[], whole: boolean): readonly string[] => (whole || all.length <= 10 ? all : [...all.slice(0, 10), `… and ${number(all.length - 10)} more (--all shows them)`]);

function sunsetText({ sunset, daysLeft }: Retirement): string {
  if (sunset === undefined) return "no sunset date";
  if (daysLeft === undefined) return `sunset ${sunset}`;
  return `sunset ${sunset}, ${daysLeft === 0 ? "today" : daysLeft > 0 ? `in ${some(daysLeft, "day")}` : `${some(-daysLeft, "day")} ago`}`;
}

function replacementText(r: Retirement["replacements"][number]): string {
  if (r.requests === undefined) return `  ${r.api} replaces it, and can't be compared: ${r.failed}`;
  const all = (r.operations?.length ?? 0) + (r.notSeen?.length ?? 0);
  return `  ${r.api} replaces it: ${r.requests === 0 ? "no request in this recording" : `${some(r.requests, "request")} for ${number(r.operations?.length ?? 0)} of ${some(all, "operation")}${lastOf(r.last)}`}`;
}

export function retirementText({ recording, apis, notes }: RetirementReport, whole = false): string {
  const lines: string[] = [];
  for (const a of apis) {
    lines.push(`${a.api}  ${a.status}, ${sunsetText(a)}`);
    if (a.failed !== undefined) {
      lines.push(`  can't be compared: ${a.failed}`, "");
      continue;
    }
    const { requests = 0, operations = [], notSeen = [], other = 0, unclear = 0 } = a;
    if (a.evidence === "used") {
      lines.push(`  Still used: ${some(requests, "request")} for ${number(operations.length)} of ${some(operations.length + notSeen.length, "operation")}${lastOf(a.last)}`);
      lines.push(...shown(operations.map((o) => `${o.operation}  ${some(o.requests, "request")} (${Object.entries(o.answers).map(([status, n]) => `${status}: ${number(n)}`).join(", ")})${lastOf(o.last)}`), whole).map((l) => `    ${l}`));
      if (other > 0) lines.push(`    ${some(other, "request")} for no operation that can be told`);
      if (notSeen.length > 0) lines.push("  Not called in this recording:", ...shown(notSeen, whole).map((l) => `    ${l}`));
    } else if (a.evidence === "not-seen") lines.push("  No request in this recording. That doesn't show that no clients are left");
    else lines.push(unclear > 0 ? "  Unknown: the recording can't tell its requests from those for another version" : "  Unknown: no request was for it, and nothing shows that the recording would have them");
    if (unclear > 0) lines.push(`  ${some(unclear, "request")} could be for it or for another API at the same address, and ${unclear === 1 ? "isn't" : "aren't"} counted`);
    lines.push(...a.replacements.map(replacementText), ...a.next.map((n) => `  → ${n}`), "");
  }
  const { from, to } = recording;
  lines.push(`Recording: ${some(recording.requests, "request")}${from === undefined || to === undefined ? "" : day(from) === day(to) ? `, on ${day(from)}` : `, from ${day(from)} to ${day(to)}`}`, ...notes.map((n) => `  ${n}`));
  return `${lines.map(visible).join("\n")}\n`;
}
