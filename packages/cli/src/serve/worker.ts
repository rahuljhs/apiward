/** One worker thread of the service. A request that takes too long ends with its worker. */
import { parentPort, workerData } from "node:worker_threads";
import { MemoryHost, type ConfigError, type SeveritySetting } from "@apiward/engine";
import { verifyGates } from "../gate.ts";
import { ConfigProblem, prepareProject, type ProjectRun } from "../project.ts";
import { OPTIONAL_PACKS } from "../packs.ts";
import { builtInRules, optionalRules, packs, withProjectRules } from "../runner.ts";
import { perform, type Operation, type Rules } from "./operations.ts";
import { problemBody, RequestProblem } from "./problem.ts";
import type { Snapshot } from "./snapshot.ts";

export interface Job {
  readonly operation: Operation;
  readonly body: Uint8Array;
  /** The body is the description itself, and not JSON. */
  readonly raw: boolean;
  /** Fields of the request that are in the query string. */
  readonly fields: Readonly<Record<string, string>>;
  readonly sarif: boolean;
}

export interface Answer {
  readonly status: number;
  readonly type: string;
  readonly body: string;
  readonly pass?: boolean;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface RuleInfo {
  readonly id: string;
  readonly severity: SeveritySetting;
  readonly source: "built-in" | "recommended" | "custom";
  readonly category: string;
  readonly why: string;
  readonly docs: string;
  readonly formats?: readonly string[];
}

export type FromWorker =
  | { readonly ready: { readonly rules: readonly RuleInfo[]; readonly apis: readonly string[]; readonly notes: readonly string[] } }
  | { readonly failed: readonly ConfigError[] }
  | { readonly answer: Answer };

const snapshot = workerData as Snapshot;
const port = parentPort as NonNullable<typeof parentPort>;
const send = (message: FromWorker) => port.postMessage(message);

async function load(): Promise<ProjectRun> {
  const { config, packSet, files, modules } = snapshot;
  if (config === undefined) return { apis: [], waivers: [], acceptedChanges: [], notes: [], recommended: true, optional: [], rules: [], overrides: new Map(), modules: [], packFiles: [] };
  const run = await prepareProject(config, new MemoryHost(new Map(files)), [], packs.map((p) => p.id), packSet);
  return { ...run, modules: run.modules.map((m) => ({ ...m, module: modules.get(m.module) ?? m.module })) };
}

/** Every rule that is in use, with the severity it has here. */
async function list(run: ProjectRun): Promise<RuleInfo[]> {
  const { config, context } = snapshot;
  const recommended = new Set(packs.flatMap((p) => ["2.0", "3.0.0", "3.1.0", "3.2.0"].flatMap((v) => (p.supports(v) ? (p.recommended?.(v) ?? []) : [])).map((r) => r.meta.id)));
  const builtIn = builtInRules();
  const unused = new Set(OPTIONAL_PACKS.filter((name) => !run.optional.includes(name)).flatMap((name) => [...optionalRules(name).keys()]));
  return withProjectRules(run, async (custom) => {
    if (config !== undefined) verifyGates(config, run, custom, { context, recommended: run.recommended });
    return [...[...builtIn.values()].filter((m) => (run.recommended || !recommended.has(m.id)) && !unused.has(m.id)), ...custom.map((r) => r.meta)]
      .map((m): RuleInfo => {
        const set = run.overrides.get(m.id);
        return {
          id: m.id,
          severity: set === undefined || (m.locked === true && set === "off") ? m.severity : set,
          source: !builtIn.has(m.id) ? "custom" : recommended.has(m.id) ? "recommended" : "built-in",
          category: m.category,
          why: m.why,
          docs: m.docs,
          ...(m.formats !== undefined ? { formats: m.formats } : {}),
        };
      })
      .sort((a, b) => (a.id < b.id ? -1 : 1));
  });
}

async function answer(job: Job, rules: Rules): Promise<Answer> {
  try {
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(job.body);
    } catch {
      throw new RequestProblem(400, "the request is not valid UTF-8");
    }
    let request: unknown;
    if (job.raw) request = { ...job.fields, spec: text };
    else {
      try {
        request = JSON.parse(text);
        // "?api=…" must not be ignored without a word
        if (typeof request === "object" && request !== null && !Array.isArray(request)) request = { ...job.fields, ...request };
      } catch (err) {
        throw new RequestProblem(400, `the request is not valid JSON: ${(err as Error).message}. To send a description as it is, use Content-Type: application/yaml`);
      }
    }
    const { body, pass } = await perform(job.operation, request, rules, { sarif: job.sarif });
    return { status: 200, type: job.sarif ? "application/sarif+json" : "application/json", body: `${JSON.stringify(body, null, 2)}\n`, ...(pass !== undefined ? { pass } : {}) };
  } catch (err) {
    if (err instanceof RequestProblem) return { status: err.status, type: "application/problem+json", body: problemBody(err.status, err.message), headers: err.headers };
    process.stderr.write(`apiward: internal error: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
    const deep = err instanceof RangeError ? "the description is nested too deeply" : "internal error; the log of the service has the details";
    return { status: err instanceof RangeError ? 422 : 500, type: "application/problem+json", body: problemBody(err instanceof RangeError ? 422 : 500, deep) };
  }
}

try {
  const run = await load();
  const rules: Rules = { run, ...(snapshot.config !== undefined ? { config: snapshot.config } : {}), context: snapshot.context, revision: snapshot.revision, ruleTimeoutMs: Math.ceil(snapshot.timeoutMs / 2) };
  const infos = await list(run);
  port.on("message", (job: Job) => void answer(job, rules).then((a) => send({ answer: a })));
  send({ ready: { rules: infos, apis: run.apis.map((a) => a.id), notes: run.notes } });
} catch (err) {
  const original = new Map([...snapshot.modules].map(([from, to]) => [to, from]));
  if (!(err instanceof ConfigProblem)) throw err;
  send({ failed: err.errors.map((e) => ({ ...e, uri: original.get(e.uri) ?? e.uri })) });
}
