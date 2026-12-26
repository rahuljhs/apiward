/** What recorded traffic uses of APIs as they were, for `apiward diff --traffic`. */
import { TrafficCheck, unknownUse, type ApiUsage, type ProjectConfig } from "@apiward/engine";
import type { BaseApi } from "../diff.ts";
import { host } from "../runner.ts";
import { loadRival, sortTraffic, type Rival, type TrafficApi } from "./apis.ts";
import { nothingFits, readRecordings, serverFrom, VerifyProblem } from "./index.ts";

/** For a format whose traffic can't be mapped to changes, or a description that can't be read. */
const nothingKnown = (reason: string): ApiUsage => ({
  add: () => {},
  observed: ({ direction }) => unknownUse(reason, direction === "output" ? "answers" : "requests"),
  summary: () => ({ requests: 0, operations: { covered: 0, all: 0 } }),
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
  for (const base of bases) {
    const { id, pack, graph } = base;
    const version = pack.version(graph);
    const traffic = version === undefined || !pack.supports(version) ? undefined : pack.traffic?.(graph, version);
    const counts = traffic?.usage?.();
    usage.set(base, counts ?? nothingKnown(traffic === undefined ? "the old description can't be compared with traffic" : "Apiward can't map recorded GraphQL to changes yet"));
    if (version === undefined || traffic === undefined || counts === undefined) continue;
    const check = new TrafficCheck(graph, traffic);
    check.usage = counts;
    apis.push({ id, version, pack, graph, check });
  }
  // Their requests aren't for the others
  const rivals: Rival[] = [];
  for (const { id, entry, files: own, format, endpoint, status } of options.config?.apis ?? []) {
    if (status === "retired") continue;
    const rival = await loadRival({ id, ...(entry !== undefined ? { entry } : {}), ...(own !== undefined ? { files: own } : {}), ...(format !== undefined ? { format } : {}), ...(endpoint !== undefined ? { endpoint } : {}) }, host);
    if (rival !== undefined) rivals.push(rival);
  }
  const others = sortTraffic(exchanges, apis, server, false, rivals);
  const left = apis.reduce((n, { check }) => n + check.compared - check.matched, others);
  // Otherwise a wrong address would look like an API that nobody uses
  if (apis.length > 0 && apis.every((a) => a.check.matched === 0)) throw new VerifyProblem(nothingFits(exchanges, apis, server));
  const some = (n: number, one: string, many: string) => `${n.toLocaleString("en-US")} recorded ${n === 1 ? `request ${one}` : `requests ${many}`}`;
  return {
    usage,
    notes: [
      ...(left > 0 ? [`${some(left, "isn't", "aren't")} for an operation that the old version has, so nothing is said about ${left === 1 ? "it" : "them"}`] : []),
      ...(unanswered > 0 ? [`${some(unanswered, "has", "have")} no answer, so ${unanswered === 1 ? "it isn't" : "they aren't"} counted`] : []),
    ],
  };
}
