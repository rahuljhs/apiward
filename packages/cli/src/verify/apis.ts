/** The APIs that traffic is compared with, and which request is for which of them. */
import { HostError, TrafficCheck, type ApiGraph, type ApiSpec, type ApiTraffic, type Exchange, type FormatPack, type Host } from "@apiward/engine";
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

/** Or why its traffic can't be compared: `other` for an API that can never be, or not that way. */
export async function loadTrafficApi({ id, entry: main, files, format, endpoint }: TrafficSource, host: Host, live = false): Promise<TrafficApi | { readonly failed: string } | { readonly other: string }> {
  const other = { other: `${id} is neither an OpenAPI description nor a GraphQL schema, and only those can be compared with traffic` };
  const later = { other: `${id} is a GraphQL schema, and --proxy can't compare those yet; record the requests instead, and run "apiward verify traffic.har"` };
  // Only GraphQL has files, and they don't have to be there yet
  if (live && files !== undefined) return later;
  const entry = main ?? files?.[0];
  if (entry === undefined) return files === undefined ? other : { failed: "its files weren't found" };
  let content: string;
  try {
    content = await host.readText(entry);
  } catch (err) {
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
}

/** Undefined if it isn't GraphQL. Only its address counts, so its schema can have mistakes. */
export async function loadRival({ id, entry, files, format, endpoint }: TrafficSource, host: Host): Promise<Rival | undefined> {
  // Only GraphQL has files
  let pack = files !== undefined ? packs.find((p) => p.id === "graphql") : packs.find((p) => p.id === format);
  if (pack === undefined && entry !== undefined) {
    try {
      pack = packOf(entry, await host.readText(entry), format);
    } catch {
      return undefined;
    }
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

/**
 * Gives each request to the API it is for, by the paths of its servers; how many are for none.
 * `sure`: all of them went to the API, so that what the contract doesn't have is the API's.
 * `rivals`: what is for them is left out.
 * Tests often call an API at another address than the contract says, so the host only counts if some requests have the right one.
 */
export function sortTraffic(exchanges: readonly Exchange[], apis: readonly TrafficApi[], server: Server | undefined, sure = false, rivals: readonly Rival[] = []): number {
  const seen = new Set(exchanges.map((e) => e.origin));
  /** With a server that isn't theirs, rivals have no part in it. */
  const others = rivals.flatMap((api) => api.traffic.sites.filter((s) => server === undefined || s.origins.length === 0 || s.origins.includes(server.origin)).flatMap((site) => site.bases.map((base) => ({ api, site, base, own: new Set(site.origins.filter((o) => seen.has(o))) }))));
  const places = apis
    .flatMap((api) =>
      api.check.traffic.sites.flatMap((site) => {
        const own = new Set(server !== undefined ? [server.origin] : site.origins.filter((o) => seen.has(o)));
        return (server !== undefined ? [server.base] : site.bases).map((base) => ({ api, site, base, own }));
      }),
    )
    .sort((a, b) => b.base.length - a.base.length);
  /** A path with a server of its own can still be called at that of the others. */
  const hosts = new Map<TrafficApi | Rival, Set<string>>();
  for (const { api, own } of [...places, ...others]) hosts.set(api, new Set([...(hosts.get(api) ?? []), ...own]));
  const at = new Map<TrafficApi, Set<string | undefined>>();
  const unknown: { readonly exchange: Exchange; readonly place: (typeof places)[number]; readonly path: string }[] = [];
  /** Something is wrong with them, and any API could get them. */
  const held: typeof unknown = [];
  let none = 0;
  for (const e of exchanges) {
    // A browser asks first whether a page may call the API
    if (e.method === "OPTIONS" && e.headers["access-control-request-method"] !== undefined) {
      none++;
      continue;
    }
    const below = (base: string) => e.path.slice(base.length) || "/";
    const reaches = ({ api, base }: (typeof places)[number] | (typeof others)[number]) => (e.origin === undefined || hosts.get(api)?.size === 0 || hosts.get(api)?.has(e.origin) === true) && (e.path === base || e.path.startsWith(`${base}/`));
    const owns = (p: { readonly own: ReadonlySet<string> }) => e.origin !== undefined && p.own.has(e.origin);
    // One address is for one GraphQL API: that which names the host, and then the path
    const claims = [...places, ...others].flatMap((p) => {
      const fit = p.site.takes !== undefined && reaches(p) ? p.site.takes(e, below(p.base), server !== undefined && "check" in p.api) : 0;
      return fit > 0 ? [{ p, fit: fit + (server === undefined && owns(p) ? 10 : 0) }] : [];
    });
    const best = claims.reduce((most, c) => Math.max(most, c.fit), 0);
    const chosen = claims.filter((c) => c.fit === best).map((c) => c.p);
    const unclear = new Set(chosen.map((p) => p.api));
    if (unclear.size > 1 && [...unclear].some((api) => "check" in api)) throw new UnclearTraffic([...unclear].map((api) => api.id));
    const fits = places.filter((p) => (p.site.takes === undefined ? reaches(p) : chosen.includes(p)));
    const foreign = chosen.length > 0 && !chosen.some((p) => "check" in p.api);
    // Several can have the same paths. One that is only for some requests, such as those of GraphQL, comes first, and then the one that names the host
    const rank = (p: (typeof places)[number]) => (p.site.takes !== undefined ? 2 : owns(p) ? 1 : 0);
    const here = fits.sort((a, b) => rank(b) - rank(a));
    const found = { fit: "" as string | false };
    const hit = here.find((p) => (found.fit = p.api.check.add(e, below(p.base), p.site, sure || server !== undefined || owns(p))) !== false);
    if (hit !== undefined && found.fit === "held") held.push({ exchange: e, place: hit, path: below(hit.base) });
    else if (hit !== undefined) {
      // What any API could get says nothing about whose host it is
      if (found.fit !== "unsure") at.set(hit.api, (at.get(hit.api) ?? new Set()).add(e.origin));
    } else if (foreign) none++;
    else {
      // One that has the path with another method says more about it
      const place = here.find(({ site, base }) => "path" in site.compare(e, below(base))) ?? here[0];
      if (place === undefined) none++;
      else unknown.push({ exchange: e, place, path: below(place.base) });
    }
  }
  for (const { exchange, place: { api, site }, path } of held) {
    if (at.get(api)?.has(exchange.origin) === true) api.check.add(exchange, path, site);
    else none++;
  }
  for (const { exchange, place: { api, site }, path } of unknown) {
    // Only where the API is for certain: a recording of a browser has other sites, too
    const known = (sure || at.get(api)?.has(exchange.origin) === true) && !PAGES.test(exchange.answerHeaders["content-type"] ?? "");
    if (!known || !api.check.addUnknown(exchange, path, site)) none++;
  }
  return none;
}
