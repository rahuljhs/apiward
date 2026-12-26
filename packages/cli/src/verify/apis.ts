/** The APIs that traffic is compared with, and which request is for which of them. */
import { HostError, TrafficCheck, type ApiGraph, type ApiSpec, type Exchange, type FormatPack, type Host } from "@apiward/engine";
import { packs } from "../runner.ts";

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
  const entry = main ?? files?.[0];
  if (entry === undefined) return files === undefined ? other : { failed: "its files weren't found" };
  let content: string;
  try {
    content = await host.readText(entry);
  } catch (err) {
    return { failed: err instanceof HostError && err.code === "not-found" ? "file not found" : "the file can't be read" };
  }
  const pack = format !== undefined ? packs.find((p) => p.id === format) : packs.map((p) => ({ p, score: p.detect(entry, content) })).filter((x) => x.score > 0.5).sort((a, b) => b.score - a.score)[0]?.p;
  if (pack?.traffic === undefined) return other;
  if (live && pack.id === "graphql") return { other: `${id} is a GraphQL schema, and --proxy can't compare those yet; record the requests instead, and run "apiward verify traffic.har"` };
  const graph = main === undefined && files !== undefined && pack.assembleFiles !== undefined ? await pack.assembleFiles(files, host) : await pack.assemble(entry, host);
  const wrong = graph.diagnostics.find((d) => (d.severity ?? "error") === "error");
  const version = pack.version(graph);
  if (wrong !== undefined) return { failed: `${wrong.message}; apiward check shows where` };
  if (version === undefined || !pack.supports(version)) return { failed: "not a version that Apiward can read; apiward check says more" };
  return { id, version, pack, graph, check: new TrafficCheck(graph, pack.traffic(graph, version, endpoint === undefined ? {} : { endpoint })) };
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
 * Tests often call an API at another address than the contract says, so the host only counts if some requests have the right one.
 */
export function sortTraffic(exchanges: readonly Exchange[], apis: readonly TrafficApi[], server: Server | undefined, sure = false): number {
  const seen = new Set(exchanges.map((e) => e.origin));
  const places = apis
    .flatMap((api) =>
      api.check.traffic.sites.flatMap((site) => {
        const own = new Set(server !== undefined ? [server.origin] : site.origins.filter((o) => seen.has(o)));
        return (server !== undefined ? [server.base] : site.bases).map((base) => ({ api, site, base, own }));
      }),
    )
    // One that is only for some requests, such as those of GraphQL, comes first
    .sort((a, b) => b.base.length - a.base.length || Number(b.site.takes !== undefined) - Number(a.site.takes !== undefined));
  /** A path with a server of its own can still be called at that of the others. */
  const hosts = new Map(apis.map((api) => [api, new Set(places.flatMap((p) => (p.api === api ? [...p.own] : [])))]));
  const at = new Map<TrafficApi, Set<string | undefined>>();
  const unknown: { readonly exchange: Exchange; readonly place: (typeof places)[number]; readonly path: string }[] = [];
  let none = 0;
  for (const e of exchanges) {
    // A browser asks first whether a page may call the API
    if (e.method === "OPTIONS" && e.headers["access-control-request-method"] !== undefined) {
      none++;
      continue;
    }
    const below = (base: string) => e.path.slice(base.length) || "/";
    const fits = places.filter(({ api, site, base }) => (e.origin === undefined || hosts.get(api)?.size === 0 || hosts.get(api)?.has(e.origin) === true) && (e.path === base || e.path.startsWith(`${base}/`)) && site.takes?.(e, below(base), server !== undefined) !== false);
    // Several can have the same paths. The one that names the host comes first
    const owns = (p: (typeof places)[number]) => e.origin !== undefined && p.own.has(e.origin);
    const here = [...fits.filter(owns), ...fits.filter((p) => !owns(p))];
    const hit = here.find(({ api, site, base }) => api.check.add(e, below(base), site));
    if (hit !== undefined) at.set(hit.api, (at.get(hit.api) ?? new Set()).add(e.origin));
    else {
      // One that has the path with another method says more about it
      const place = here.find(({ site, base }) => "path" in site.compare(e, below(base))) ?? here[0];
      if (place === undefined) none++;
      else unknown.push({ exchange: e, place, path: below(place.base) });
    }
  }
  for (const { exchange, place: { api, site }, path } of unknown) {
    // Only where the API is for certain: a recording of a browser has other sites, too
    const known = (sure || at.get(api)?.has(exchange.origin) === true) && !PAGES.test(exchange.answerHeaders["content-type"] ?? "");
    if (!known || !api.check.addUnknown(exchange, path, site)) none++;
  }
  return none;
}
