/** What recorded traffic shows about a change. How breaking a change is never depends on it. */
import type { Compared, Exchange } from "../traffic.ts";
import type { RawChange } from "./types.ts";

/** What a recording shows about a change. It has numbers and nothing that was sent. */
export interface Observed {
  /**
   * `not-seen`: there is traffic that could have it, and none does. `unobserved`: there is no such traffic.
   * `unknown`: the recording can't tell. None of these says that nobody uses it.
   */
  readonly status: "seen" | "not-seen" | "unobserved" | "unknown";
  /** What is counted. */
  readonly in: "requests" | "answers";
  /** How many have it. */
  readonly count: number;
  /** Of how many that could have it, such as those with the object that a property is in. Missing if that isn't clear. */
  readonly of?: number;
  /** The count is for what the change is in, such as the operation that gets a new parameter: the old version doesn't have the thing itself. */
  readonly around?: true;
  /** The count is of those without it: something became required, which only they notice. */
  readonly missing?: true;
  /** If several operations use what changed: how many of them have traffic. */
  readonly operations?: { readonly covered: number; readonly all: number };
  /** Why it is unknown. */
  readonly reason?: string;
}

export interface UsageSummary {
  readonly requests: number;
  readonly operations: { readonly covered: number; readonly all: number };
  /** When the first and the last request were sent, if the recording says it. */
  readonly from?: string;
  readonly to?: string;
}

/** What recorded traffic uses of a contract. */
export interface ApiUsage {
  /** What `compare` of a site said about a request. */
  add(result: Compared, exchange: Exchange): void;
  /** `names`: the operations that the change is about. Undefined if there is nothing to look for, as when something was added to the API. */
  observed(change: RawChange, names: readonly string[]): Observed | undefined;
  /** Undefined if nobody can tell which requests were for it. */
  summary(): UsageSummary | undefined;
}

export const unknownUse = (reason: string, where: Observed["in"] = "requests"): Observed => ({ status: "unknown", in: where, count: 0, reason });

const number = (n: number) => n.toLocaleString("en-US");
const some = (n: number, what: "requests" | "answers") => `${number(n)} ${n === 1 ? what.slice(0, -1) : what}`;

/** For people. Several are the same change in several media types, which have requests of their own. Undefined without a recording. */
export function observedText(all: readonly (Observed | undefined)[]): string | undefined {
  const known = all.filter((o) => o !== undefined);
  const [first] = known;
  if (first === undefined) return undefined;
  const sum = (of: (o: Observed) => number) => known.reduce((n, o) => n + of(o), 0);
  const what = first.in;
  const count = sum((o) => o.count);
  const total = known.every((o) => o.of !== undefined || o.status === "unobserved") ? sum((o) => o.of ?? 0) : 0;
  const { operations } = first;
  const covered = operations === undefined || operations.covered === operations.all ? "" : `; ${number(operations.covered)} of its ${number(operations.all)} operations ${operations.covered === 1 ? "has" : "have"} traffic`;
  if (count > 0) {
    const how = total > 0 ? `${number(count)} of ${some(total, what)}` : some(count, what);
    const seen = known.filter((o) => o.count > 0);
    return `${seen.some((o) => o.missing) ? "missing" : seen.some((o) => o.around) ? "what it belongs to was seen" : "seen"} in ${how}${covered}`;
  }
  const unknown = known.find((o) => o.status === "unknown");
  if (unknown !== undefined) return `unknown: ${unknown.reason}`;
  if (known.some((o) => o.missing)) return `missing in 0 of ${some(total, what)}${covered}`;
  if (known.some((o) => o.status === "not-seen")) return `not seen${total > 0 ? ` in ${some(total, what)} that could have it` : ""}${covered}`;
  return "no traffic for it, so nothing is known";
}

/** How much was recorded, and what that doesn't say. */
export function usageText({ requests, operations, from, to }: UsageSummary): string {
  if (requests === 0) return "Recorded traffic: no request was for it";
  const day = (time: string) => time.slice(0, 10);
  const when = from === undefined || to === undefined ? "" : day(from) === day(to) ? `, on ${day(from)}` : `, from ${day(from)} to ${day(to)}`;
  return `Recorded traffic: ${some(requests, "requests")} for ${number(operations.covered)} of ${number(operations.all)} operations${when}. Clients that weren't recorded can use what isn't seen here`;
}
