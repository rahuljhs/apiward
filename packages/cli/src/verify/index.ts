/** `apiward verify`: whether an API does what its contract says, by what it was seen to do. */
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { applyBaseline, applyWaivers, compareIssues, createBaseline, inlineWaivers, parseBaseline, severityFor, TRAFFIC_RULES, versionless, type Baseline, type CheckResult, type Exchange, type ProjectConfig, type SeveritySetting, type TrafficSummary, type Waiver } from "@apiward/engine";
import { createProxy, isLocal, visible, withoutSlash } from "@apiward/mock";
import { listen } from "../mock/listen.ts";
import { MockProblem } from "../mock/load.ts";
import { displayPath, readOptional } from "../project.ts";
import { findUnused, host, notesOf, prepare, today, withProjectRules } from "../runner.ts";
import { gateFor, trafficRulesFor, trafficRulesIn, verifyGates } from "../gate.ts";
import { loadRival, loadTrafficApi, sortTraffic, UnclearTraffic, type Rival, type Server, type TrafficApi, type TrafficSource } from "./apis.ts";
import { readRecording, RecordingProblem } from "./recorded.ts";

export class VerifyProblem extends Error {}

export interface VerifyCommand {
  /** Of the project, or `specs`. */
  readonly config?: ProjectConfig;
  readonly specs: readonly string[];
  /** Names of APIs in the config. Without any, all that aren't retired. */
  readonly only: readonly string[];
  readonly context: string;
  /** Where the API was called, if the contract doesn't say so. */
  readonly server?: string;
  /** The baselines are written anew, so the old ones don't matter. */
  readonly renews?: boolean;
}

/** An API, and how its issues are judged. */
export interface Judged {
  readonly api: TrafficApi | { readonly id: string; readonly failed: string };
  readonly overrides: ReadonlyMap<string, SeveritySetting>;
  readonly waivers: readonly Waiver[];
  /** The file with what was accepted; undefined without a project. */
  readonly baseline?: string;
  readonly accepted?: Baseline;
  /** Entries of its gate that are for traffic. */
  readonly mandatory?: readonly string[];
  /** Whether it fails what no request covered, also when none was for this API. */
  readonly complete?: boolean;
}

export interface Verified {
  readonly result: CheckResult;
  readonly traffic: readonly { readonly api: string; readonly summary: TrafficSummary }[];
}

const formatName = (id: string) => (id === "graphql" ? "GraphQL" : id === "openapi" ? "OpenAPI" : id);

/** Whether an API can't pass if nothing was compared. */
const asksForTraffic = ({ mandatory = [], complete }: Pick<Judged, "mandatory" | "complete">) => mandatory.length > 0 || complete === true;

/** `live`: for a proxy, and not for a recording. */
export async function loadApis(command: VerifyCommand, live = false): Promise<{ readonly apis: readonly Judged[]; readonly rivals: readonly Rival[]; readonly root: string; readonly notes: readonly string[] }> {
  const cwd = process.cwd();
  const notes: string[] = [];
  const apis: Judged[] = [];
  /** `isShared`: the gate is for several APIs, and not of this one. */
  const load = async (spec: TrafficSource, named: boolean, { isShared = false, ...rest }: Omit<Judged, "api"> & { readonly isShared?: boolean }) => {
    let api = await loadTrafficApi(spec, host, live);
    // As in `check`, a rule that the format doesn't have is nothing that all APIs can break. An API's own gate must mean it
    if (isShared && "pack" in api && api.pack !== undefined) {
      const { pack } = api;
      const [possible, impossible] = [true, false].map((is) => (rest.mandatory ?? []).filter((entry) => trafficRulesFor(entry, pack).length > 0 === is)) as [string[], string[]];
      if (impossible.length > 0) notes.push(`${impossible.join(", ")} can't be checked for ${spec.id}: ${formatName(pack.id)} has nothing for ${impossible.length === 1 ? "it" : "them"}`);
      rest = { ...rest, mandatory: possible };
    }
    if ("other" in api) {
      if (named) throw new VerifyProblem(`${spec.id} ${api.other}`);
      if (!asksForTraffic(rest)) return void notes.push(`${spec.id} ${api.other}, so it is left out`);
      // Its gate asks for what nobody can look at
      api = { failed: `it ${api.other}, so its rules for traffic weren't checked${live ? "; name the other APIs with --api" : ""}` };
    }
    if ("check" in api) {
      const { problems } = api.check.traffic;
      notes.push(...problems.slice(0, 10).map((p) => `${displayPath(p.uri, cwd)}: ${p.message}`));
      if (problems.length > 10) notes.push(`${api.id} has ${problems.length - 10} more such problems; apiward check shows them`);
    }
    // Before anything runs: a mistake in it would lose the report of a long test run
    const accepted = command.renews === true ? undefined : await readBaseline(spec.id, rest.baseline);
    apis.push({ api: "failed" in api ? { id: spec.id, failed: api.failed } : api, ...rest, ...(accepted !== undefined ? { accepted } : {}) });
  };
  if (command.specs.length > 0) {
    for (const f of command.specs) {
      const entry = pathToFileURL(resolve(cwd, f)).href;
      await load({ id: displayPath(entry, cwd), entry }, true, { overrides: new Map(), waivers: [] });
    }
    onlyOneGuess(apis, [], command);
    return { apis, rivals: [], root: pathToFileURL(cwd).href.replace(/\/?$/, "/"), notes };
  }
  const { config } = command;
  if (config === undefined) throw new VerifyProblem('no .apiward.yaml found here or in a parent folder; name the description: "apiward verify traffic.har --spec openapi.yaml"');
  const views = await prepare(config, command.only);
  for (const view of views) {
    const { run } = view;
    // A mandatory rule with a typo would be none. Those in TypeScript have to be loaded to be known
    if (view.config.gate !== undefined || view.config.apis.some((a) => a.gate !== undefined)) await withProjectRules(run, async (rules) => verifyGates(view.config, run, rules, { context: command.context, recommended: run.recommended }));
    else await findUnused(run);
    for (const spec of run.apis) {
      const own = config.apis.find((a) => a.id === spec.id);
      if (own === undefined || (own.status === "retired" && command.only.length === 0)) continue;
      const overrides = new Map([...run.overrides, ...(spec.overrides ?? [])]);
      const { id, severity } = TRAFFIC_RULES["not-covered"];
      const gate = gateFor(view.config, spec.id);
      const complete = gate === undefined ? severityFor(overrides.get(id) ?? severity, command.context) === "error" : gate.mandatory.includes(id);
      await load(own.endpoint === undefined ? spec : { ...spec, endpoint: own.endpoint }, command.only.length > 0, { isShared: own.gate === undefined, overrides, complete, mandatory: trafficRulesIn(gate), waivers: run.waivers, baseline: own.baseline.replace(/(?:\.json)?$/, ".traffic.json") });
    }
  }
  const rivals: Rival[] = [];
  for (const { id, entry, files, format, endpoint, status } of config.apis) {
    if (status === "retired" || apis.some(({ api }) => api.id === id && "check" in api)) continue;
    const rival = await loadRival({ id, ...(entry !== undefined ? { entry } : {}), ...(files !== undefined ? { files } : {}), ...(format !== undefined ? { format } : {}), ...(endpoint !== undefined ? { endpoint } : {}) }, host);
    if (rival !== undefined) rivals.push({ ...rival, unnamed: command.only.length > 0 && !command.only.includes(id) });
  }
  notes.push(...onlyOneGuess(apis, rivals, command));
  notes.unshift(...notesOf(views));
  if (apis.length === 0) throw new VerifyProblem(["there is no API to compare with the traffic", ...notes].join("\n  "));
  return { apis, rivals, root: config.root, notes };
}

const NAME_THEM = 'give each an "endpoint" in .apiward.yaml, such as /shop/graphql';

/** Leaves out APIs that would all get the same requests, and says so. The first one would get those of the others. */
function onlyOneGuess(apis: Judged[], rivals: Rival[], command: VerifyCommand): string[] {
  const guessed = apis.filter(({ api }) => "check" in api && api.check.traffic.guessed !== undefined);
  const others = rivals.filter((r) => r.traffic.guessed !== undefined);
  if (guessed.length === 0 || guessed.length + others.length < 2) return [];
  const named = command.specs.length > 0 || command.only.length > 0;
  // `--api shop --server http://localhost:3000/shop/graphql` says it. If it doesn't say enough, that is found with the requests
  if (guessed.length === 1 && named && command.server !== undefined) return [];
  const problem = `nothing says which GraphQL requests are for which of ${[...guessed.map(({ api }) => api.id), ...others.map((r) => r.id)].join(", ")}`;
  if (named) throw new VerifyProblem(`${problem}; ${NAME_THEM}, or list the files of one schema there under "files"`);
  const left = guessed.filter((a) => !asksForTraffic(a));
  // Their requests are still not for the other APIs
  rivals.push(...guessed.flatMap(({ api }) => ("check" in api ? [{ id: api.id, traffic: api.check.traffic }] : [])));
  // Its gate asks for what nobody looked at
  apis.splice(0, apis.length, ...apis.flatMap((a) => (left.includes(a) ? [] : guessed.includes(a) ? [{ ...a, api: { id: a.api.id, failed: `${problem}, so its rules for traffic weren't checked; ${NAME_THEM}` } }] : [a])));
  return left.length === 0 ? [] : [`${problem}, so ${left.length === guessed.length ? "they are" : `${left.map(({ api }) => api.id).join(", ")} ${left.length === 1 ? "is" : "are"}`} left out; ${NAME_THEM}`];
}

export function serverFrom(text: string): Server {
  let url: URL | undefined;
  try {
    url = new URL(text);
  } catch {
    // Not an address
  }
  if (url === undefined || !/^https?:$/.test(url.protocol) || url.username !== "" || url.search !== "") throw new VerifyProblem(`"${text}" must be an address such as http://localhost:3000/v1`);
  return { origin: url.origin, base: withoutSlash(url.pathname) };
}

export async function readRecordings(files: readonly string[]): Promise<ReturnType<typeof readRecording>> {
  const exchanges: Exchange[] = [];
  const lost: Exchange[] = [];
  let unanswered = 0;
  for (const file of files) {
    let bytes: Uint8Array;
    try {
      bytes = await readFile(resolve(process.cwd(), file));
    } catch {
      throw new VerifyProblem(`${file} can't be read; it takes a HAR file, or one with a request and its answer in each line`);
    }
    try {
      const read = readRecording(bytes, file);
      for (const e of read.exchanges) exchanges.push(e);
      for (const e of read.lost) lost.push(e);
      unanswered += read.unanswered;
    } catch (err) {
      throw err instanceof RecordingProblem ? new VerifyProblem(err.message) : err;
    }
  }
  return { exchanges, unanswered, lost };
}

export interface VerifyRun extends Verified {
  readonly root: string;
  readonly notes: readonly string[];
  readonly judged: readonly Judged[];
}

export interface ProxyCommand {
  readonly upstream: string;
  readonly host: string;
  readonly port: number;
  readonly maxBody: number;
}

/** Forwards requests to a real API and compares them, until the process is told to stop. */
export async function verifyProxy(command: VerifyCommand, proxy: ProxyCommand): Promise<VerifyRun> {
  // The report goes to stdout
  const tell = (line: string) => void process.stderr.write(`${visible(line)}\n`);
  const { origin, base } = serverFrom(proxy.upstream);
  const upstream = new URL(`${origin}${base}`);
  const server = command.server === undefined ? undefined : serverFrom(command.server);
  if (server !== undefined && server.origin !== origin) throw new VerifyProblem(`--server must be an address at ${origin}, where --proxy sends the requests`);
  const { apis, rivals, root, notes } = await loadApis(command, true);
  const usable: TrafficApi[] = [];
  for (const { api, overrides } of apis) {
    if ("failed" in api) throw new VerifyProblem(`${api.id}: ${api.failed}`);
    usable.push(api);
    api.check.onNew = ({ rule, message, detail = "" }) => {
      const { id, severity } = TRAFFIC_RULES[rule];
      if (severityFor(overrides.get(id) ?? severity, command.context) !== "off") tell(`  ${message}${detail}  ${id}`);
    };
  }
  for (const n of notes) tell(`apiward: ${n}`);
  let left = 0;
  let all = 0;
  let lost = 0;
  let crashed = 0;
  const listener = createProxy({
    upstream,
    localOnly: isLocal(proxy.host.includes(":") ? `[${proxy.host}]` : proxy.host),
    maxBody: proxy.maxBody,
    failed: (what) => {
      lost++;
      tell(`apiward: ${what}`);
    },
    seen(exchange, ms) {
      all++;
      tell(`${exchange.method} ${exchange.path} ${exchange.status} ${Math.round(ms)} ms`);
      try {
        left += sortTraffic([exchange], usable, server, true, rivals);
      } catch (err) {
        crashed++;
        tell(`apiward: internal error: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
      }
    },
  });
  const { stopped } = await listen(listener, proxy, { what: `forwards to ${upstream.href.replace(/\/$/, "")}`, tell }).catch((err: unknown) => {
    throw err instanceof MockProblem ? new VerifyProblem(err.message) : err;
  });
  tell("Ctrl-C to stop, and to see the report");
  await stopped(() => {});
  if (all === 0) throw new VerifyProblem(`there were no ${lost > 0 ? "answers" : "requests"}, so nothing was compared`);
  const nothing = crashed === 0 && usable.every(untouched) ? [`none of the ${all.toLocaleString("en-US")} requests fits an operation; the contract has paths below ${basesIn(usable)}. If the API is at another one, name it: --server ${origin}`] : [];
  const failures = [...nothing, ...(crashed === 0 ? [] : [`${count(crashed, "request")} couldn't be compared because of an internal error, which is above`])];
  if (nothing.length > 0 && !usable.some(hasFindings)) throw new VerifyProblem(nothing.join());
  return { ...judge(apis, root, command.context, (api) => (nothing.length === 0 || hasFindings(api) ? failures : [])), root, notes: [
    ...(left > 0 ? [`${left.toLocaleString("en-US")} of the ${all.toLocaleString("en-US")} requests ${left === 1 ? "wasn't" : "weren't"} for an operation that the contract or the API has, so nothing is said about ${left === 1 ? "it" : "them"}`] : []),
    ...(lost > 0 ? [`${count(lost, "request")} got no complete answer, so ${lost === 1 ? "it wasn't" : "they weren't"} compared`] : []),
  ], judged: apis };
}

/** Compares recorded traffic with the APIs. */
export async function verifyRecordings(command: VerifyCommand, files: readonly string[]): Promise<VerifyRun> {
  const server = command.server === undefined ? undefined : serverFrom(command.server);
  const { exchanges, unanswered } = await readRecordings(files);
  const { apis, rivals, root, notes: loaded } = await loadApis(command);
  const usable = apis.flatMap(({ api }) => ("failed" in api ? [] : [api]));
  let left: number;
  try {
    left = sortTraffic(exchanges, usable, server, false, rivals);
  } catch (err) {
    if (!(err instanceof UnclearTraffic)) throw err;
    throw new VerifyProblem([`nothing says which GraphQL requests are for which of ${err.ids.join(", ")}: some fit ${err.ids.length === 2 ? "both" : "all of them"}; give each an "endpoint" of its own in .apiward.yaml, such as /shop/graphql, or name one with --api and its address with --server, such as http://localhost:3000/shop/graphql`, ...loaded].join("\n  "));
  }
  const either = (n: number, one: string, many: string) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
  const notes = [
    ...loaded,
    ...(left > 0 ? [`${either(left, "request isn't for this API", "requests aren't for this API")}${usable.length > 1 ? " or the others" : ""}, so nothing is said about ${left === 1 ? "it" : "them"}`] : []),
    ...(unanswered > 0 ? [`${either(unanswered, "request has", "requests have")} no answer in the recording`] : []),
  ];
  const nothing = usable.length > 0 && usable.every(untouched) ? [nothingFits(exchanges, usable, server)] : [];
  // There is no report that could have them
  if (nothing.length > 0 && !usable.some(hasFindings)) throw new VerifyProblem([...nothing, ...apis.flatMap(({ api }) => ("failed" in api ? [`${api.id}: ${api.failed}`] : [])), ...notes].join("\n  "));
  return { ...judge(apis, root, command.context, (api) => (hasFindings(api) ? nothing : [])), root, notes, judged: apis };
}

const untouched = (a: TrafficApi) => a.check.matched === 0;
/** Also of an API that has none of the operations that were asked for. */
const hasFindings = (a: TrafficApi) => a.check.compared > 0;
const basesIn = (apis: readonly TrafficApi[]) => [...new Set(apis.flatMap((a) => a.check.traffic.sites.flatMap((s) => (s.takes !== undefined ? [] : s.bases.map((b) => `${b}/`)))))].slice(0, 5).join(", ");

/** What the requests are that show nothing about the APIs. */
const notCompared = (apis: readonly TrafficApi[]) => apis.flatMap(({ check }) => [...check.empty, ...Object.entries(check.summary().unchecked)]).slice(0, 5).map(([what, n]) => `${n.toLocaleString("en-US")} ${n === 1 ? one(what) : what}`).join(", ");

export function nothingFits(exchanges: readonly Exchange[], apis: readonly TrafficApi[], server: Server | undefined): string {
  const skipped = notCompared(apis);
  if (skipped !== "" && !apis.some(hasFindings)) return `nothing was compared: the requests that fit are ${skipped}`;
  // Those of GraphQL have one address, and not paths below it
  const endpoints = [...new Set(apis.flatMap((a) => (a.check.traffic.sites.some((s) => s.takes !== undefined) ? [a.check.traffic.guessed ?? a.check.traffic.sites.flatMap((s) => s.bases.map((b) => b || "/")).join(", ")] : [])))].slice(0, 5).join(", ");
  const below = basesIn(apis);
  const places = [...(below === "" ? [] : [`the contract has paths below ${below}`]), ...(endpoints === "" ? [] : [`GraphQL requests are expected at ${endpoints}`])].join(", and ");
  const seen = [...new Set(exchanges.flatMap((e) => e.origin ?? []))].slice(0, 5).join(", ");
  const what = exchanges.length === 0 ? "there are no requests with an answer in the recording" : `none of the ${exchanges.length.toLocaleString("en-US")} requests fits an operation`;
  return `${what}${exchanges.length === 0 ? "" : server !== undefined ? ` at ${server.origin}${server.base}; the requests went to ${seen || "no host"}` : `; ${places}. If the API was called at another path, name it: --server ${seen.split(", ")[0] || "http://localhost:3000"}${below === "" ? "/query" : ""}`}`;
}

/** The issues of all APIs, with what was accepted. */
export function judge(apis: readonly Judged[], root: string, context: string, failures: (api: TrafficApi) => readonly string[] = () => []): Verified {
  const results: CheckResult["apis"][number][] = [];
  const traffic: { api: string; summary: TrafficSummary }[] = [];
  for (const { api, overrides, waivers, accepted, complete, mandatory = [] } of apis) {
    if ("failed" in api) {
      results.push({ api: api.id, issues: [], toolErrors: [api.failed], stats: { documents: 0, nodesVisited: 0 } });
      continue;
    }
    const summary = api.check.summary();
    traffic.push({ api: api.id, summary });
    const nameOf = versionless(api.pack.versionNamespaces);
    const inline = inlineWaivers(api.graph.documents.values(), api.id);
    // One without any traffic would be a list of all its operations
    const found = api.check.compared === 0 && complete !== true ? [] : api.check.issues({ api: api.id, format: api.pack.id, root, context, overrides });
    const waived = applyWaivers(found, [...waivers, ...inline.waivers], today(), nameOf, { root });
    const why = untouched(api) && complete !== true ? (summary.requests === 0 ? "no request was for it" : hasFindings(api) ? "no request was for an operation that it has" : "nothing of the requests for it could be compared") : undefined;
    // `traffic/*` is for those that the format has
    const impossible = mandatory.filter((entry) => trafficRulesFor(entry, api.pack).length === 0);
    results.push({
      api: api.id,
      format: api.pack.id,
      version: api.version,
      issues: accepted === undefined ? waived.issues : applyBaseline(waived.issues, accepted).issues,
      toolErrors: [
        ...failures(api),
        ...(mandatory.length > 0 && why !== undefined ? [`${why}, so its mandatory rules for traffic weren't checked${summary.requests === 0 || hasFindings(api) ? "" : `: ${notCompared([api])}`}`] : []),
        ...(impossible.length > 0 ? [`its gate asks for ${impossible.join(", ")}, which apiward verify can't check for ${formatName(api.pack.id)}; use traffic/* for those that it can`] : []),
      ],
      stats: { documents: api.graph.documents.size, nodesVisited: 0 },
      ...(waived.expired.length > 0 ? { expiredWaivers: waived.expired } : {}),
      ...(inline.problems.length > 0 ? { waiverProblems: inline.problems } : {}),
    });
  }
  return { result: { apis: results, issues: results.flatMap((r) => r.issues).sort(compareIssues) }, traffic };
}

async function readBaseline(api: string, uri: string | undefined): Promise<Baseline | undefined> {
  if (uri === undefined) return undefined;
  const { text, error: unread } = await readOptional(host, uri, pathToFileURL(`${process.cwd()}/`).href);
  if (unread !== undefined) throw new VerifyProblem(unread);
  if (text === undefined) return undefined;
  const { baseline, error } = parseBaseline(text, uri);
  if (baseline?.api !== api) throw new VerifyProblem(`${displayPath(uri, process.cwd())} ${error ?? `belongs to API "${baseline?.api}"`}`);
  return baseline;
}

/** Accepts what is wrong now. What no request covered isn't a problem to accept. */
export async function writeBaselines(judged: readonly Judged[], result: CheckResult): Promise<string[]> {
  const out: string[] = [];
  for (const { api, baseline } of judged) {
    if ("failed" in api || baseline === undefined) continue;
    if (!hasFindings(api)) {
      out.push(`- ${api.id}: nothing was compared, so its baseline isn't written`);
      continue;
    }
    const issues = result.issues.filter((i) => i.api === api.id && i.suppressed?.kind !== "waiver" && i.ruleId !== "traffic/not-covered");
    const path = fileURLToPath(baseline);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, createBaseline(api.id, issues));
    out.push(`✔ ${api.id}: ${issues.length} issue${issues.length === 1 ? "" : "s"} recorded in ${displayPath(baseline, process.cwd())}`);
  }
  return out;
}

const count = (n: number, word: string) => `${n.toLocaleString("en-US")} ${word}${n === 1 ? "" : "s"}`;

/** What wasn't looked into, if it was one. */
const one = (what: string) => what.replace(/^bodies/, "body").replace(/^(persisted )?queries, whose text/, "$1query, whose text").replace(/^batches/, "batch").replace(/^subscriptions/, "subscription").replace(/^queries that are/, "query that is").replace(/^requests that take/, "request that takes").replace(/^requests without/, "request without").replace(/^answers without a result, such as redirects/, "answer without a result, such as a redirect").replace(/^answers that have/, "answer that has").replace(/^answers without an operation/, "answer without an operation").replace(/^errors that don't come/, "error that doesn't come");

/** How much was checked, for people. */
export function trafficText(traffic: Verified["traffic"]): string {
  return traffic
    .map(({ api, summary: s }) => {
      if (s.requests === 0) return `${api}: no request was for it\n`;
      const lines = [`${api}: ${count(s.requests, "request")} for ${s.operations.covered} of ${count(s.operations.all, "operation")}${s.answers.all === 0 ? "" : `, with ${s.answers.covered} of ${count(s.answers.all, "documented answer")}`}`];
      if (s.refused > 0) lines.push(`  ${count(s.refused, "wrong request")} got an error, as ${s.refused === 1 ? "it" : "they"} should`);
      if (s.failed !== undefined) lines.push(`  ${count(s.failed, "answer")} ${s.failed === 1 ? "has" : "have"} errors`);
      if (s.notListed > 0) lines.push(`  ⚠ ${count(s.notListed, "more problem")} ${s.notListed === 1 ? "isn't" : "aren't"} listed: too many are at the same place`);
      for (const [what, n] of Object.entries(s.unchecked)) lines.push(`  ⚠ not looked into: ${n.toLocaleString("en-US")} ${n === 1 ? one(what) : what}`);
      return `${lines.join("\n")}\n`;
    })
    .join("");
}
