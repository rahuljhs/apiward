/** The APIs that traffic is compared with, and which request is for which of them. */
import { HostError, TrafficCheck, type ApiGraph, type ApiSpec, type ApiTraffic, type Compared, type Exchange, type FormatPack, type Host, type TrafficSite, type Unmatched } from "@apiward/engine";
import { packOf, packs } from "../runner.ts";

export interface TrafficApi {
  readonly id: string;
  readonly version: string;
  readonly pack: FormatPack;
  readonly graph: ApiGraph;
  readonly check: TrafficCheck;
}

export interface TrafficSource extends Pick<ApiSpec, "id" | "entry" | "files" | "format"> {
  /** Where a GraphQL API is called. */
  readonly endpoint?: string;
}

/** Or why its traffic can't be compared: `other` for an API that can never be, or not that way. It goes on after its name. */
export async function loadTrafficApi({ id, entry: main, files, format, endpoint }: TrafficSource, host: Host, live = false): Promise<TrafficApi | { readonly failed: string } | { readonly other: string; readonly pack?: FormatPack }> {
  const other = { other: "is neither an OpenAPI description nor a GraphQL schema, and only those can be compared with traffic" };
  const later = { pack: packs.find((p) => p.id === "graphql") as FormatPack, other: 'is a GraphQL schema, and --proxy can\'t compare those yet; record the requests instead, and run "apiward verify traffic.har"' };
  // Only GraphQL has files, and they don't have to be there yet
  if (live && files !== undefined) return later;
  const entry = main ?? files?.[0];
  if (entry === undefined) return files === undefined ? other : { failed: "its files weren't found" };
  let content: string;
  try {
    content = await host.readText(entry);
  } catch (err) {
    if (live && packOf(entry, "", format)?.id === "graphql") return later;
    return { failed: err instanceof HostError && err.code === "not-found" ? "file not found" : "the file can't be read" };
  }
  const pack = packOf(entry, content, format);
  if (pack?.traffic === undefined) return other;
  if (live && pack.id === "graphql") return later;
  const graph = main === undefined && files !== undefined && pack.assembleFiles !== undefined ? await pack.assembleFiles(files, host) : await pack.assemble(entry, host);
  const wrong = graph.diagnostics.find((d) => (d.severity ?? "error") === "error");
  const version = pack.version(graph);
  if (wrong !== undefined) return { failed: `${wrong.message}; apiward check shows where` };
  if (version === undefined || !pack.supports(version)) return { failed: "not a version that Apiward can read; apiward check says more" };
  return { id, version, pack, graph, check: new TrafficCheck(graph, pack.traffic(graph, version, endpoint === undefined ? {} : { endpoint })) };
}

/** A GraphQL API of the project that isn't compared, and still has requests of its own. */
export interface Rival {
  readonly id: string;
  readonly traffic: ApiTraffic;
  /** The user named other APIs, and not this one. */
  readonly unnamed?: boolean;
}

/** Undefined if it isn't GraphQL. Only its address counts, so its schema can have mistakes. */
export async function loadRival({ id, entry, files, format, endpoint }: TrafficSource, host: Host): Promise<Rival | undefined> {
  // Only GraphQL has files
  let pack = files !== undefined ? packs.find((p) => p.id === "graphql") : packs.find((p) => p.id === format);
  if (pack === undefined && entry !== undefined) {
    // One that can't be read has its name
    pack = packOf(entry, await host.readText(entry).catch(() => ""), format);
  }
  if (pack?.id !== "graphql" || pack.traffic === undefined) return undefined;
  const nothing = { documents: new Map(), diagnostics: [], resolve: () => undefined };
  return { id, traffic: pack.traffic(nothing, "", endpoint === undefined ? {} : { endpoint }) };
}

/** Requests that are for several GraphQL APIs, by all that is known. */
export class UnclearTraffic extends Error {
  readonly ids: readonly string[];
  constructor(ids: readonly string[]) {
    super(`requests fit the endpoints of ${ids.join(", ")}`);
    this.ids = ids;
  }
}

/** What a page loads besides its data. */
const PAGES = /^(?:text\/(?:html|css|javascript)|application\/(?:javascript|x-javascript|wasm|manifest\+json)|image\/|font\/|audio\/|video\/)/i;

/** An address such as "https://staging.example.com/v1". */
export interface Server {
  readonly origin: string;
  readonly base: string;
}

/** Where an API can get requests. */
interface Place<A extends TrafficApi | Rival = TrafficApi | Rival> {
  readonly api: A;
  readonly site: TrafficSite;
  readonly base: string;
  /** The hosts of this site that the recording has. */
  readonly own: ReadonlySet<string>;
  /** Those of all sites of the API: a path with a server of its own can still be called at that of the others. */
  readonly hosts: ReadonlySet<string>;
}

function placesOf<A extends TrafficApi | Rival>(api: A, sites: readonly TrafficSite[], seen: ReadonlySet<string | undefined>, server?: Server): Place<A>[] {
  const own = (site: TrafficSite) => new Set(server !== undefined ? [server.origin] : site.origins.filter((o) => seen.has(o)));
  const hosts = new Set(sites.flatMap((site) => [...own(site)]));
  return sites.flatMap((site) => (server !== undefined ? [server.base] : site.bases).map((base) => ({ api, site, base, own: own(site), hosts })));
}

const isCompared = (place: Place): place is Place<TrafficApi> => "check" in place.api;
const below = (e: Exchange, { base }: Place) => e.path.slice(base.length) || "/";
const reaches = (e: Exchange, { base, hosts }: Place) => (e.origin === undefined || hosts.size === 0 || hosts.has(e.origin)) && (e.path === base || e.path.startsWith(`${base}/`));
const hasHost = (e: Exchange, { own }: Place) => e.origin !== undefined && own.has(e.origin);

/** Rule 2: the places of the GraphQL API that claims a request, or of several that aren't compared. */
function claimOf(e: Exchange, places: readonly Place[], server: Server | undefined): readonly Place[] {
  const claims = places.flatMap((p) => {
    const fit = p.site.takes?.(e, below(e, p), server !== undefined && isCompared(p)) ?? 0;
    return fit > 0 ? [{ p, fit: fit + (server === undefined && hasHost(e, p) ? 10 : 0) }] : [];
  });
  // More than a guess
  const told = server !== undefined && claims.some(({ p, fit }) => isCompared(p) && fit > 1);
  const left = told ? claims.filter(({ p }) => isCompared(p) || (p.api as Rival).unnamed !== true) : claims;
  const best = left.reduce((most, c) => Math.max(most, c.fit), 0);
  const chosen = left.filter((c) => c.fit === best).map((c) => c.p);
  const apis = new Set(chosen.map((p) => p.api));
  if (apis.size > 1 && chosen.some(isCompared)) throw new UnclearTraffic([...apis].map((api) => api.id));
  return chosen;
}

/**
 * Gives each request to the API it is for; how many are for none. The rules, in this order:
 *
 * 1. An API can get what is below the path of one of its servers. The host only counts if some requests have the right one, as tests often
 *    call an API at another address than the contract says. `server`, which the user gave, takes the place of all that.
 * 2. A GraphQL API claims the requests at its endpoint, and one address is for one of them. If the user named APIs and a `server`, what is
 *    there is for those, and not for `rivals` that weren't named. Then the endpoint with the host of the request comes first, then the one
 *    that fits the path best. If that leaves several, nobody knows, and that is an error.
 * 3. What is claimed stays with that API, or is for none if it is a rival. Only a request that asks for nothing of its schema, as far as
 *    that can be told, or that is a rival's, can be for an OpenAPI API, and only for one that has this very path, and not a path with a
 *    parameter that fits.
 * 4. What nobody claims is for the OpenAPI API that has the operation: first those with the host, then those with the longest path.
 * 5. What no contract has is a problem of the API that claims it, or else of the first one that has the path with another method, or else of
 *    the first one. The same goes for a problem with a request that any GraphQL API could get. But only if it is known whose host it is, as
 *    a recording of a browser has other sites, too: another request there was for the API, `server` or the endpoint names the host of a
 *    GraphQL API, or all requests are for the APIs (`sure`). Otherwise it is for none.
 *
 * `tell.either`: about each API that rule 4 could as well have given a request to, as they have the same address and the operation.
 * `tell.rival`: about a request that a rival claims.
 */
export function sortTraffic(exchanges: readonly Exchange[], apis: readonly TrafficApi[], server: Server | undefined, sure = false, rivals: readonly Rival[] = [], tell: { readonly either?: (e: Exchange, api: TrafficApi) => void; readonly rival?: () => void } = {}): number {
  const seen = new Set(exchanges.map((e) => e.origin));
  const places = [
    ...apis.flatMap((api) => placesOf(api, api.check.traffic.sites, seen, server)).sort((a, b) => b.base.length - a.base.length),
    // With a server that isn't theirs, rivals have no part in it
    ...rivals.flatMap((api) => placesOf(api, api.traffic.sites.filter((s) => server === undefined || s.origins.length === 0 || s.origins.includes(server.origin)), seen)),
  ];
  const at = new Map<TrafficApi, Set<string | undefined>>();
  const isNamed = (e: Exchange, p: Place) => sure || (p.site.takes !== undefined && (server !== undefined || hasHost(e, p)));
  /** For rule 5, when all hosts are known. */
  const open: { readonly e: Exchange; readonly place: Place<TrafficApi>; readonly result: Compared | Unmatched }[] = [];
  let none = 0;
  next: for (const e of exchanges) {
    // A browser asks first whether a page may call the API
    if (e.method === "OPTIONS" && e.headers["access-control-request-method"] !== undefined) {
      none++;
      continue;
    }
    const near = places.filter((p) => reaches(e, p));
    const claim = claimOf(e, near, server);
    if (claim.length > 0 && !claim.some(isCompared)) tell.rival?.();
    const others = near.filter(isCompared).filter((p) => p.site.takes === undefined && (claim.length === 0 || p.site.names?.(e, below(e, p)) === true));
    const candidates = [...claim.filter(isCompared), ...others.filter((p) => hasHost(e, p)), ...others.filter((p) => !hasHost(e, p))];
    const tried: { readonly place: Place<TrafficApi>; readonly result: Compared | Unmatched }[] = [];
    for (const place of candidates) {
      const result = place.site.compare(e, below(e, place));
      tried.push({ place, result });
      if (!("deviations" in result) || result.unsure === true) continue;
      if (tell.either !== undefined && place.site.takes === undefined) {
        const same = candidates.filter((p) => p.api !== place.api && p.site.takes === undefined && p.base === place.base && hasHost(e, p) === hasHost(e, place) && "deviations" in p.site.compare(e, below(e, p)));
        if (same.length > 0) for (const api of new Set([place, ...same].map((p) => p.api))) tell.either(e, api);
      }
      place.api.check.add(result, e);
      at.set(place.api, (at.get(place.api) ?? new Set()).add(e.origin));
      continue next;
    }
    // One that has the path with another method says more about it
    const best = tried.find(({ result }) => "deviations" in result) ?? (claim.length > 0 ? undefined : tried.find(({ result }) => "path" in result)) ?? tried[0];
    if (best === undefined) none++;
    // What any API could get says nothing about whose host it is
    else if ("deviations" in best.result && (best.result.deviations.length === 0 || isNamed(e, best.place))) best.place.api.check.add(best.result, e);
    else open.push({ e, ...best });
  }
  for (const { e, place, result } of open) {
    const { check } = place.api;
    if (!isNamed(e, place) && at.get(place.api)?.has(e.origin) !== true) none++;
    else if ("deviations" in result) check.add(result, e);
    else if (PAGES.test(e.answerHeaders["content-type"] ?? "") || !check.addUnknown(result, e, below(e, place))) none++;
  }
  return none;
}
