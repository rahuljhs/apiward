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
  /** At a host that none of the APIs has, though others in the recording are at theirs. */
  readonly isForeign: boolean;
  /** For GraphQL: how well the address fits; 1 is a guess. */
  readonly fit: number;
}

export const originsOf = ({ traffic }: Callable): ReadonlySet<string> => new Set(traffic.sites.flatMap((s) => s.origins));

/** Returns how many requests can't be for any of the APIs. */
export function findCallers(exchanges: readonly Exchange[], apis: readonly Callable[], told: Told): number {
  const hosts = new Set(apis.flatMap((api) => [...originsOf(api)]));
  const isAtHome = exchanges.some((e) => e.origin !== undefined && hosts.has(e.origin));
  let none = 0;
  for (const e of exchanges) {
    // A browser asks first whether a page may call the API; the call comes after it
    if (e.method === "OPTIONS" && e.headers["access-control-request-method"] !== undefined) continue;
    const near = candidatesFor(e, apis, isAtHome);
    const claims = near.filter((c) => c.fit > 0);
    const best = Math.max(...claims.map((c) => c.fit));
    const graphql = claims.filter((c) => c.fit === best).map((c) => ({ c, ...ask(c, e) }));
    // At the endpoint of a GraphQL API, only those that have this very path
    const others = near.filter((c) => c.site.takes === undefined && (claims.length === 0 || c.site.names?.(e, below(c, e)) === true)).map((c) => ({ c, ...ask(c, e) }));
    const found = [graphql, others].map((all) => longest(all.filter((a) => a.operations.length > 0))).find((all) => all.length > 0);
    if (found !== undefined) {
      const at = new Set(found.map(({ c }) => c.api));
      const [first] = found;
      if (first !== undefined && at.size === 1 && !found.every(({ c }) => c.isForeign)) told.called(first.c.api, [...new Set(found.flatMap((f) => f.operations))], e);
      else told.unclear(at, e);
      continue;
    }
    // It asks for nothing that a contract has. At another host, it is for another site
    const left = longest(graphql.length > 0 ? graphql : others).filter(({ c }) => !c.isForeign);
    const [first] = left;
    if (first === undefined) none++;
    else {
      const at = new Set(left.map(({ c }) => c.api));
      // Below a server without a path is all that the host has, such as its health check
      const isSure = at.size === 1 && !first.isUnsure && (first.c.fit > 0 || first.c.base !== "");
      if (isSure) told.called(first.c.api, [], e);
      else told.unclear(at, e);
    }
  }
  return none;
}

const below = ({ base }: Pick<Candidate, "base">, e: Exchange) => e.path.slice(base.length) || "/";

function longest<T extends { readonly c: Candidate }>(all: readonly T[]): T[] {
  const most = Math.max(...all.map(({ c }) => c.base.length));
  return all.filter(({ c }) => c.base.length === most);
}

/** The APIs that have the path below one of their servers: at the right host if there is one, or else at any. */
function candidatesFor(e: Exchange, apis: readonly Callable[], isAtHome: boolean): Candidate[] {
  const all = apis.flatMap((api) => {
    const own = originsOf(api);
    return api.traffic.sites.flatMap((site) =>
      site.bases.flatMap((base) => {
        if (e.path !== base && !e.path.startsWith(`${base}/`)) return [];
        const fit = site.takes?.(e, below({ base }, e), false) ?? 0;
        if (site.takes !== undefined && fit === 0) return [];
        const isHere = e.origin !== undefined && own.has(e.origin);
        return [{ api, site, base, fit, isHere, isAnywhere: own.size === 0, isForeign: e.origin !== undefined && !isHere && own.size > 0 && isAtHome }];
      }),
    );
  });
  return all.some((c) => c.isHere) ? all.filter((c) => c.isHere || c.isAnywhere) : all;
}

function ask(c: Candidate, e: Exchange): { readonly operations: readonly string[]; readonly isUnsure: boolean } {
  // Only GraphQL has the operation in the body
  const { body: _body, answerBody: _answer, ...bare } = e;
  const result = c.site.compare(c.site.takes === undefined ? bare : e, below(c, e));
  if (!("deviations" in result)) return { operations: [], isUnsure: false };
  return { operations: result.unsure === true ? [] : result.operations.map((o) => o.label), isUnsure: result.unsure === true };
}
