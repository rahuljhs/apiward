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

/** Or why its traffic can't be compared: `other` for an API that isn't HTTP with paths, such as GraphQL. */
export async function loadTrafficApi({ id, entry, format }: Pick<ApiSpec, "id" | "entry" | "format">, host: Host): Promise<TrafficApi | { readonly failed: string } | { readonly other: string }> {
  const other = { other: `${id} is not an OpenAPI description, and only those can be compared with traffic` };
  if (entry === undefined) return other;
  let content: string;
  try {
    content = await host.readText(entry);
  } catch (err) {
    return { failed: err instanceof HostError && err.code === "not-found" ? "file not found" : "the file can't be read" };
  }
  const pack = format !== undefined ? packs.find((p) => p.id === format) : packs.map((p) => ({ p, score: p.detect(entry, content) })).filter((x) => x.score > 0.5).sort((a, b) => b.score - a.score)[0]?.p;
  if (pack?.traffic === undefined) return other;
  const graph = await pack.assemble(entry, host);
  const wrong = graph.diagnostics.find((d) => (d.severity ?? "error") === "error");
  const version = pack.version(graph);
  if (wrong !== undefined) return { failed: `${wrong.message}; apiward check shows where` };
  if (version === undefined || !pack.supports(version)) return { failed: "not a version that Apiward can read; apiward check says more" };
  return { id, version, pack, graph, check: new TrafficCheck(graph, pack.traffic(graph, version)) };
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
    .flatMap((api) => {
      const { bases, origins } = api.check.traffic;
      const own = server !== undefined ? [server.origin] : origins.filter((o) => seen.has(o));
      return (server !== undefined ? [server.base] : bases).map((base) => ({ api, base, own: new Set(own) }));
    })
    .sort((a, b) => b.base.length - a.base.length);
  const at = new Map<TrafficApi, Set<string | undefined>>();
  const unknown: { readonly exchange: Exchange; readonly api: TrafficApi; readonly path: string }[] = [];
  let none = 0;
  for (const e of exchanges) {
    // A browser asks first whether a page may call the API
    if (e.method === "OPTIONS" && e.headers["access-control-request-method"] !== undefined) {
      none++;
      continue;
    }
    const here = places.filter(({ base, own }) => (own.size === 0 || e.origin === undefined || own.has(e.origin)) && (e.path === base || e.path.startsWith(`${base}/`)));
    const below = (base: string) => e.path.slice(base.length) || "/";
    const hit = here.find(({ api, base }) => api.check.add(e, below(base)));
    if (hit !== undefined) at.set(hit.api, (at.get(hit.api) ?? new Set()).add(e.origin));
    else if (here[0] !== undefined) unknown.push({ exchange: e, api: here[0].api, path: below(here[0].base) });
    else none++;
  }
  for (const { exchange, api, path } of unknown) {
    // Only where the API is for certain: a recording of a browser has other sites, too
    if ((sure || at.get(api)?.has(exchange.origin) === true) && !PAGES.test(exchange.answerHeaders["content-type"] ?? "")) api.check.addUnknown(exchange, path);
    else none++;
  }
  return none;
}
