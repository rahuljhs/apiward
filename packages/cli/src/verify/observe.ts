/** What recorded traffic uses of APIs as they were, for `apiward diff --traffic`. */
import { TrafficCheck, unknownUse, type ApiUsage, type Exchange, type ProjectConfig } from "@apiward/engine";
import type { BaseApi } from "../diff.ts";
import { host } from "../runner.ts";
import { loadRival, sortTraffic, type Rival, type TrafficApi } from "./apis.ts";
import { nothingFits, readRecordings, serverFrom, VerifyProblem } from "./index.ts";

/** For a format whose traffic can't be mapped to changes, or a description that can't be read. */
const nothingKnown = (reason: string): ApiUsage => ({
  add: () => {},
  observed: ({ direction }) => unknownUse(reason, direction === "output" ? "answers" : "requests"),
  summary: () => undefined,
});

export interface Observation {
  readonly usage: ReadonlyMap<BaseApi, ApiUsage>;
  readonly notes: readonly string[];
}

export async function observeRecordings(files: readonly string[], bases: readonly BaseApi[], options: { readonly server?: string | undefined; readonly config?: ProjectConfig | undefined }): Promise<Observation> {
  const server = options.server === undefined ? undefined : serverFrom(options.server);
  const { exchanges, unanswered } = await readRecordings(files);
  const usage = new Map<BaseApi, ApiUsage>();
  const apis: TrafficApi[] = [];
  // GraphQL APIs: their requests aren't for the others
  const rivals: Rival[] = [];
  /** APIs that others could have taken requests from. */
  const unclear = new Set<TrafficApi>();
  const retired = new Set<TrafficApi>();
  // With the same address, a retired API gets what is left
  for (const base of [...bases].sort((a, b) => Number(a.retired === true) - Number(b.retired === true))) {
    const { id, pack, graph, endpoint } = base;
    const version = pack.version(graph);
    const traffic = version === undefined || !pack.supports(version) ? undefined : pack.traffic?.(graph, version, endpoint === undefined ? {} : { endpoint });
    const counts = traffic?.usage?.();
    usage.set(base, counts ?? nothingKnown(traffic === undefined ? "the old description can't be compared with traffic" : "Apiward can't map recorded GraphQL to changes yet"));
    if (version === undefined || traffic === undefined) continue;
    if (counts === undefined) {
      rivals.push({ id, traffic });
      continue;
    }
    const check = new TrafficCheck(graph, traffic);
    check.usage = counts;
    const api: TrafficApi = { id, version, pack, graph, check };
    apis.push(api);
    if (base.retired === true) retired.add(api);
    usage.set(base, {
      add: (result, exchange) => counts.add(result, exchange),
      summary: () => counts.summary(),
      observed(change, names) {
        const seen = counts.observed(change, names);
        return seen !== undefined && seen.count === 0 && unclear.has(api) ? unknownUse("another API has the same address, so nobody can tell which requests were for it", seen.in) : seen;
      },
    });
  }
  for (const { id, entry, files: own, format, endpoint, status } of options.config?.apis ?? []) {
    if (status === "retired" || bases.some((b) => b.id === id)) continue;
    const rival = await loadRival({ id, ...(entry !== undefined ? { entry } : {}), ...(own !== undefined ? { files: own } : {}), ...(format !== undefined ? { format } : {}), ...(endpoint !== undefined ? { endpoint } : {}) }, host);
    if (rival !== undefined) rivals.push(rival);
  }
  let claimed = 0;
  const same = new Map<Exchange, Set<TrafficApi>>();
  const others = sortTraffic(exchanges, apis, server, false, rivals, {
    either: (e, api) => void (same.get(e) ?? same.set(e, new Set()).get(e) as Set<TrafficApi>).add(api),
    rival: () => void claimed++,
  });
  for (const all of same.values()) {
    const active = [...all].filter((api) => !retired.has(api));
    for (const api of all) if (active.length !== 1 || api !== active[0]) unclear.add(api);
  }
  const left = apis.reduce((n, { check }) => n + check.compared - check.matched, others);
  // Otherwise a wrong address would look like an API that nobody uses
  if (claimed === 0 && apis.length > 0 && apis.every((a) => a.check.matched === 0)) throw new VerifyProblem(nothingFits(exchanges, apis, server));
  const some = (n: number, one: string, many: string) => `${n.toLocaleString("en-US")} recorded ${n === 1 ? `request ${one}` : `requests ${many}`}`;
  return {
    usage,
    notes: [
      ...(left > 0 && apis.length > 0 ? [`${some(left, "isn't", "aren't")} for an operation that ${bases.length > 1 ? "an old version" : "the old version"} has${rivals.length > 0 ? ", or for GraphQL" : ""}, so nothing is said about ${left === 1 ? "it" : "them"}`] : []),
      ...(unanswered > 0 ? [`${some(unanswered, "has", "have")} no answer, so ${unanswered === 1 ? "it isn't" : "they aren't"} counted`] : []),
    ],
  };
}
