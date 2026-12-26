/**
 * Which API recorded requests were for, to find out whether somebody still calls it.
 *
 * `sortTraffic` leaves out what shows nothing about a contract, such as an error for an unknown path. Here that would hide a client,
 * so each request that can be for an API is counted for it, or is unclear.
 */
import type { ApiTraffic, Exchange, TrafficSite } from "@apiward/engine";

export interface Callable {
  readonly id: string;
  readonly traffic: ApiTraffic;
}

export interface Told {
  /** For one API: with the operations, or none if it was at its address and asked for something that the contract doesn't have. */
  called(api: Callable, operations: readonly string[], e: Exchange): void;
  /** Can be for each of these, or for something else. */
  unclear(apis: ReadonlySet<Callable>, e: Exchange): void;
}

interface Candidate {
  readonly api: Callable;
  readonly site: TrafficSite;
  readonly base: string;
  /** At a host that the API says it has. */
  readonly isHere: boolean;
  /** At a host that none of the APIs has, though others in the recording are at theirs. */
  readonly isForeign: boolean;
  /** For GraphQL: how well the address fits; 1 is a guess. */
  readonly fit: number;
}

interface Asked {
  readonly c: Candidate;
  readonly operations: readonly string[];
  /** The contract has the path, with other methods. */
  readonly isPath: boolean;
}

/** From here on, `takes` of a GraphQL site means the endpoint that the user gave. */
const ENDPOINT = 3;

export const originsOf = ({ traffic }: Callable): ReadonlySet<string> => new Set(traffic.sites.flatMap((s) => s.origins));

/** A browser asks first whether a page may call the API. The call itself comes after it. */
export const isPreflight = (e: Exchange): boolean => e.method === "OPTIONS" && e.headers["access-control-request-method"] !== undefined;

/** Returns how many requests can't be for any of the APIs. */
export function findCallers(exchanges: readonly Exchange[], callable: readonly Callable[], told: Told): number {
  const apis = callable.map((api) => ({ api, hosts: originsOf(api) }));
  const isAtHome = exchanges.some(({ origin }) => origin !== undefined && apis.some((a) => a.hosts.has(origin)));
  let none = 0;
  for (const e of exchanges) {
    const near = candidatesFor(e, apis, isAtHome);
    const claims = near.filter((c) => c.fit > 0);
    const best = Math.max(...claims.map((c) => c.fit));
    const graphql = claims.filter((c) => c.fit === best).map((c) => ask(c, e));
    // At the endpoint of a GraphQL API, only those that have this very path
    const others = near.filter((c) => c.site.takes === undefined && (claims.length === 0 || c.site.names?.(e, below(c, e)) === true)).map((c) => ask(c, e));
    const found = [graphql, others].map((all) => longest(preferred(all.filter((a) => a.operations.length > 0), ({ c }) => c.isHere))).find((all) => all.length > 0);
    if (found !== undefined) {
      const at = new Set(found.map(({ c }) => c.api));
      const [first] = found;
      if (first !== undefined && at.size === 1 && !found.every(({ c }) => c.isForeign)) told.called(first.c.api, [...new Set(found.flatMap((f) => f.operations))], e);
      else told.unclear(at, e);
      continue;
    }
    // It asks for nothing that a contract has. At another host, it is for another site, unless a contract has the path
    const all = (graphql.length > 0 ? graphql : others).filter((a) => !a.c.isForeign || a.isPath);
    const left = preferred(longest(preferred(all, (a) => a.isPath)), ({ c }) => c.isHere);
    const [first] = left;
    if (first === undefined) none++;
    else {
      const at = new Set(left.map(({ c }) => c.api));
      const isAddress = first.c.fit > 0 ? first.c.fit >= ENDPOINT : first.isPath || first.c.base !== ""; // else such as a health check of the server
      if (at.size === 1 && isAddress && (first.c.isHere || e.origin === undefined)) told.called(first.c.api, [], e);
      else told.unclear(at, e);
    }
  }
  return none;
}

const below = ({ base }: Pick<Candidate, "base">, e: Exchange) => e.path.slice(base.length) || "/";

function longest(all: readonly Asked[]): readonly Asked[] {
  const most = Math.max(...all.map(({ c }) => c.base.length));
  return all.filter(({ c }) => c.base.length === most);
}

function preferred(all: readonly Asked[], by: (a: Asked) => boolean): readonly Asked[] {
  const first = all.filter(by);
  return first.length > 0 ? first : all;
}

/** The APIs that have the path below one of their servers: at the right host if there is one, or else at any. */
function candidatesFor(e: Exchange, apis: readonly { readonly api: Callable; readonly hosts: ReadonlySet<string> }[], isAtHome: boolean): readonly Candidate[] {
  const all = apis.flatMap(({ api, hosts }) =>
    api.traffic.sites.flatMap((site) =>
      site.bases.flatMap((base) => {
        if (e.path !== base && !e.path.startsWith(`${base}/`)) return [];
        const fit = fitOf(e, api, site, base);
        if (site.takes !== undefined && fit === 0) return [];
        const isHere = e.origin !== undefined && hosts.has(e.origin);
        return [{ api, site, base, fit, isHere, isAnywhere: hosts.size === 0, isForeign: e.origin !== undefined && !isHere && hosts.size > 0 && isAtHome }];
      }),
    ),
  );
  return all.some((c) => c.isHere) ? all.filter((c) => c.isHere || c.isAnywhere) : all;
}

function fitOf(e: Exchange, { traffic }: Callable, site: TrafficSite, base: string): number {
  const fit = site.takes?.(e, below({ base }, e), false) ?? 0;
  if (fit > 0 || site.takes === undefined) return fit;
  // Clients open WebSockets with a GET that asks for nothing. A page to try queries isn't a client
  if (e.method !== "GET" || /^text\/html/i.test(e.answerHeaders["content-type"] ?? "")) return 0;
  const at = e.path.replace(/\/$/, "");
  return traffic.guessed === undefined ? (at === base ? ENDPOINT : 0) : at.endsWith(traffic.guessed) ? 1 : 0;
}

function ask(c: Candidate, e: Exchange): Asked {
  const isGraphql = c.site.takes !== undefined;
  // What was asked is in the request, also for OpenAPI: `/messages#create` and `/messages#cancel` differ in the body
  const { answerBody: _answer, ...request } = e;
  const result = c.site.compare(isGraphql ? e : request, below(c, e));
  if (!("deviations" in result)) return { c, operations: [], isPath: !isGraphql && result.path !== undefined };
  return { c, operations: result.unsure === true ? [] : result.operations.map((o) => o.label), isPath: false };
}
