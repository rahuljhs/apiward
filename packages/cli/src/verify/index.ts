/** `apiward verify`: whether an API does what its contract says, by what it was seen to do. */
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { applyBaseline, applyWaivers, compareIssues, createBaseline, inlineWaivers, parseBaseline, severityFor, TRAFFIC_RULES, versionless, type ApiSpec, type CheckResult, type Exchange, type Issue, type ProjectConfig, type SeveritySetting, type TrafficSummary, type Waiver } from "@apiward/engine";
import { createProxy, isLocal, visible } from "@apiward/mock";
import { listen } from "../mock/listen.ts";
import { MockProblem } from "../mock/load.ts";
import { displayPath } from "../project.ts";
import { host, prepare, today } from "../runner.ts";
import { loadTrafficApi, sortTraffic, type Server, type TrafficApi } from "./apis.ts";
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
}

/** An API, and how its issues are judged. */
export interface Judged {
  readonly api: TrafficApi | { readonly id: string; readonly failed: string };
  readonly overrides: ReadonlyMap<string, SeveritySetting>;
  readonly waivers: readonly Waiver[];
  /** The file with what was accepted; undefined without a project. */
  readonly baseline?: string;
}

export interface Verified {
  readonly result: CheckResult;
  readonly traffic: readonly { readonly api: string; readonly summary: TrafficSummary }[];
}

export async function loadApis(command: VerifyCommand): Promise<{ readonly apis: readonly Judged[]; readonly root: string; readonly notes: readonly string[] }> {
  const cwd = process.cwd();
  const notes: string[] = [];
  const apis: Judged[] = [];
  const load = async (spec: Pick<ApiSpec, "id" | "entry" | "format">, named: boolean, rest: Omit<Judged, "api">) => {
    const api = await loadTrafficApi(spec, host);
    if ("other" in api) {
      if (named) throw new VerifyProblem(api.other);
      notes.push(`${api.other}, so it is left out`);
    } else apis.push({ api: "failed" in api ? { id: spec.id, failed: api.failed } : api, ...rest });
  };
  if (command.specs.length > 0) {
    for (const f of command.specs) {
      const entry = pathToFileURL(resolve(cwd, f)).href;
      await load({ id: displayPath(entry, cwd), entry }, true, { overrides: new Map(), waivers: [] });
    }
    return { apis, root: pathToFileURL(cwd).href.replace(/\/?$/, "/"), notes };
  }
  const { config } = command;
  if (config === undefined) throw new VerifyProblem('no .apiward.yaml found here or in a parent folder; name the description: "apiward verify traffic.har --spec openapi.yaml"');
  for (const { run } of await prepare(config, command.only)) {
    for (const spec of run.apis) {
      const own = config.apis.find((a) => a.id === spec.id);
      if (own === undefined || (own.status === "retired" && command.only.length === 0)) continue;
      await load(spec, command.only.length > 0, { overrides: new Map([...run.overrides, ...(spec.overrides ?? [])]), waivers: run.waivers, baseline: own.baseline.replace(/(?:\.json)?$/, ".traffic.json") });
    }
  }
  if (apis.length === 0) throw new VerifyProblem(["there is no API to compare with the traffic", ...notes].join("\n  "));
  return { apis, root: config.root, notes };
}

export function serverFrom(text: string): Server {
  let url: URL | undefined;
  try {
    url = new URL(text);
  } catch {
    // Not an address
  }
  if (url === undefined || !/^https?:$/.test(url.protocol) || url.username !== "" || url.search !== "") throw new VerifyProblem(`"${text}" must be an address such as http://localhost:3000/v1`);
  return { origin: url.origin, base: url.pathname.replace(/\/+$/, "") };
}

export async function readRecordings(files: readonly string[]): Promise<{ readonly exchanges: Exchange[]; readonly unanswered: number }> {
  const exchanges: Exchange[] = [];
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
      unanswered += read.unanswered;
    } catch (err) {
      throw err instanceof RecordingProblem ? new VerifyProblem(err.message) : err;
    }
  }
  return { exchanges, unanswered };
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
  const { apis, root, notes } = await loadApis(command);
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
  const listener = createProxy({
    upstream,
    localOnly: isLocal(proxy.host.includes(":") ? `[${proxy.host}]` : proxy.host),
    maxBody: proxy.maxBody,
    failed: (what) => tell(`apiward: ${what}`),
    seen(exchange, ms) {
      all++;
      tell(`${exchange.method} ${exchange.path} ${exchange.status} ${Math.round(ms)} ms`);
      try {
        left += sortTraffic([exchange], usable, server, true);
      } catch (err) {
        tell(`apiward: internal error: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
      }
    },
  });
  const { stopped } = await listen(listener, proxy, { what: `forwards to ${upstream.href.replace(/\/$/, "")}`, tell }).catch((err: unknown) => {
    throw err instanceof MockProblem ? new VerifyProblem(err.message) : err;
  });
  tell("Ctrl-C to stop, and to see the report");
  await stopped(() => {});
  if (all === 0) throw new VerifyProblem("there were no requests, so nothing was compared");
  if (left === all) throw new VerifyProblem(`none of the ${all.toLocaleString("en-US")} requests was below a path of the contract's servers (${[...new Set(usable.flatMap((a) => a.check.traffic.bases.map((b) => `${b}/`)))].slice(0, 5).join(", ")}); if the API is at another one, name it: --server ${origin}`);
  return { ...(await judge(apis, root, command.context)), root, notes: left > 0 ? [`${left.toLocaleString("en-US")} of the ${all.toLocaleString("en-US")} requests ${left === 1 ? "wasn't" : "weren't"} for ${usable.length > 1 ? "these APIs" : "this API"}, so nothing is said about ${left === 1 ? "it" : "them"}`] : [], judged: apis };
}

/** Compares recorded traffic with the APIs. */
export async function verifyRecordings(command: VerifyCommand, files: readonly string[]): Promise<VerifyRun> {
  const server = command.server === undefined ? undefined : serverFrom(command.server);
  const { exchanges, unanswered } = await readRecordings(files);
  const { apis, root, notes: loaded } = await loadApis(command);
  const usable = apis.flatMap(({ api }) => ("failed" in api ? [] : [api]));
  const left = sortTraffic(exchanges, usable, server);
  if (usable.length > 0 && usable.every((a) => a.check.summary().requests === 0)) throw new VerifyProblem(nothingFits(exchanges, usable, server));
  const count = (n: number, one: string, many: string) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
  const notes = [
    ...loaded,
    ...(left > 0 ? [`${count(left, "request isn't for this API", "requests aren't for this API")}${usable.length > 1 ? " or the others" : ""}, so nothing is said about ${left === 1 ? "it" : "them"}`] : []),
    ...(unanswered > 0 ? [`${count(unanswered, "request has", "requests have")} no answer in the recording`] : []),
  ];
  return { ...(await judge(apis, root, command.context)), root, notes, judged: apis };
}

function nothingFits(exchanges: readonly Exchange[], apis: readonly TrafficApi[], server: Server | undefined): string {
  const places = [...new Set(apis.flatMap((a) => a.check.traffic.bases.map((b) => `${b}/`)))].slice(0, 5).join(", ");
  const seen = [...new Set(exchanges.flatMap((e) => e.origin ?? []))].slice(0, 5).join(", ");
  const what = exchanges.length === 0 ? "there are no requests with an answer in the recording" : `none of the ${exchanges.length.toLocaleString("en-US")} requests fits an operation`;
  return `${what}${exchanges.length === 0 ? "" : server !== undefined ? ` at ${server.origin}${server.base}; the requests went to ${seen || "no host"}` : `; the contract has paths below ${places}. If the API was called at another path, name it: --server ${seen.split(", ")[0] || "http://localhost:3000"}`}`;
}

/** The issues of all APIs, with what was accepted. */
export async function judge(apis: readonly Judged[], root: string, context: string): Promise<Verified> {
  const results: CheckResult["apis"][number][] = [];
  const traffic: { api: string; summary: TrafficSummary }[] = [];
  for (const { api, overrides, waivers, baseline } of apis) {
    if ("failed" in api) {
      results.push({ api: api.id, issues: [], toolErrors: [api.failed], stats: { documents: 0, nodesVisited: 0 } });
      continue;
    }
    const summary = api.check.summary();
    traffic.push({ api: api.id, summary });
    const nameOf = versionless(api.pack.versionNamespaces);
    const inline = inlineWaivers(api.graph.documents.values(), api.id);
    // One without any traffic would be a list of all its operations
    const found = summary.requests === 0 ? [] : api.check.issues({ api: api.id, format: api.pack.id, root, context, overrides });
    const waived = applyWaivers(found, [...waivers, ...inline.waivers], today(), nameOf, { root });
    results.push({
      api: api.id,
      format: api.pack.id,
      version: api.version,
      issues: await withBaseline(waived.issues, api.id, baseline),
      toolErrors: [],
      stats: { documents: api.graph.documents.size, nodesVisited: 0 },
      ...(waived.expired.length > 0 ? { expiredWaivers: waived.expired } : {}),
    });
  }
  return { result: { apis: results, issues: results.flatMap((r) => r.issues).sort(compareIssues) }, traffic };
}

async function withBaseline(issues: Issue[], api: string, uri: string | undefined): Promise<readonly Issue[]> {
  const text = uri === undefined ? undefined : await host.readText(uri).catch(() => undefined);
  if (text === undefined || uri === undefined) return issues;
  const { baseline, error } = parseBaseline(text, uri);
  if (baseline?.api !== api) throw new VerifyProblem(`${displayPath(uri, process.cwd())} ${error ?? `belongs to API "${baseline?.api}"`}`);
  return applyBaseline(issues, baseline).issues;
}

/** Accepts what is wrong now. What no request covered isn't a problem to accept. */
export async function writeBaselines(judged: readonly Judged[], result: CheckResult): Promise<string[]> {
  const out: string[] = [];
  for (const { api, baseline } of judged) {
    if ("failed" in api || baseline === undefined || api.check.summary().requests === 0) continue;
    const issues = result.issues.filter((i) => i.api === api.id && i.suppressed?.kind !== "waiver" && i.ruleId !== "traffic/not-covered");
    const path = fileURLToPath(baseline);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, createBaseline(api.id, issues));
    out.push(`✔ ${api.id}: ${issues.length} issue${issues.length === 1 ? "" : "s"} recorded in ${displayPath(baseline, process.cwd())}`);
  }
  return out;
}

const count = (n: number, word: string) => `${n.toLocaleString("en-US")} ${word}${n === 1 ? "" : "s"}`;

/** How much was checked, for people. */
export function trafficText(traffic: Verified["traffic"]): string {
  return traffic
    .map(({ api, summary: s }) => {
      if (s.requests === 0) return `${api}: no request was for it\n`;
      const lines = [`${api}: ${count(s.requests, "request")} for ${s.operations.covered} of ${count(s.operations.all, "operation")}, with ${s.answers.covered} of ${count(s.answers.all, "documented answer")}`];
      if (s.refused > 0) lines.push(`  ${count(s.refused, "wrong request")} got an error, as ${s.refused === 1 ? "it" : "they"} should`);
      if (s.notListed > 0) lines.push(`  ⚠ ${count(s.notListed, "more problem")} ${s.notListed === 1 ? "isn't" : "aren't"} listed: too many are at the same place`);
      for (const [what, n] of Object.entries(s.unchecked)) lines.push(`  ⚠ not looked into: ${n.toLocaleString("en-US")} ${n === 1 ? what.replace(/^bodies/, "body") : what}`);
      return `${lines.join("\n")}\n`;
    })
    .join("");
}
