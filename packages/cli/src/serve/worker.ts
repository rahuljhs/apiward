/** One worker thread of the service. A request that takes too long ends with its worker. */
import { parentPort, workerData } from "node:worker_threads";
import { MemoryHost, type ConfigError } from "@apiward/engine";
import { ConfigProblem, prepareProject } from "../project.ts";
import { packs } from "../runner.ts";
import { onProcess } from "../sandbox/index.ts";
import { precheckBatch, type BatchItem, type BatchStart } from "./batch.ts";
import { perform, type Operation } from "./operations.ts";
import { problemBody, problemOf, RequestProblem, type Code } from "./problem.ts";
import { testRules } from "./rules-test.ts";
import { serviceOf, type RuleInfo, type Service, type View } from "./rules.ts";
import type { Snapshot } from "./snapshot.ts";

export interface Job {
  readonly operation: Operation;
  readonly body: Uint8Array;
  /** The body is the description itself, and not JSON. */
  readonly raw: boolean;
  /** Fields of the request that are in the query string. */
  readonly fields: Readonly<Record<string, string>>;
  readonly sarif: boolean;
  /** Items that a batch can have. */
  readonly mostItems: number;
  /** Characters that its results can have. */
  readonly mostText: number;
}

export interface Answer {
  readonly status: number;
  readonly type: string;
  readonly body: string;
  readonly pass?: boolean;
  /** Of a problem. */
  readonly code?: Code;
  readonly headers?: Readonly<Record<string, string>>;
}

export type FromWorker =
  | { readonly ready: { /** By rule set; "" is for the project's own rules. */ readonly rules: Readonly<Record<string, readonly RuleInfo[]>>; readonly apis: readonly string[]; readonly notes: readonly string[] } }
  | { readonly failed: readonly ConfigError[] }
  /** A batch has these instead of an answer: first what is in it, then each item when it is done. */
  | { readonly batch: BatchStart }
  | { readonly item: BatchItem }
  | { readonly answer: Answer }
  /** A process for rules in TypeScript started, or ended. */
  | { readonly process: number; readonly runs: boolean };

const snapshot = workerData as Snapshot;
const port = parentPort as NonNullable<typeof parentPort>;
const send = (message: FromWorker) => port.postMessage(message);

async function load(): Promise<View[]> {
  const { views, files, modules } = snapshot;
  if (views.length === 0) return [{ run: { apis: [], waivers: [], acceptedChanges: [], notes: [], recommended: true, optional: [], rules: [], overrides: new Map(), overridesFrom: new Map(), modules: [], packFiles: [] } }];
  const host = new MemoryHost(new Map(files));
  return Promise.all(
    views.map(async ({ config, packSet }) => {
      const run = await prepareProject(config, host, [], packs.map((p) => p.id), packSet);
      return { config, run: { ...run, modules: run.modules.map((m) => ({ ...m, module: modules.get(m.module) ?? m.module })) } };
    }),
  );
}

async function answer(job: Job, service: Service): Promise<Answer | undefined> {
  try {
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(job.body);
    } catch {
      throw new RequestProblem(400, "INVALID_REQUEST", "the request is not valid UTF-8");
    }
    let request: unknown;
    if (job.raw) request = { ...job.fields, spec: text };
    else {
      try {
        request = JSON.parse(text);
        // "?api=…" must not be ignored without a word
        if (typeof request === "object" && request !== null && !Array.isArray(request)) request = { ...job.fields, ...request };
      } catch (err) {
        throw new RequestProblem(400, "INVALID_REQUEST", `the request is not valid JSON: ${(err as Error).message}. To send a description as it is, use Content-Type: application/yaml`);
      }
    }
    if (job.operation === "precheck/batch") {
      await precheckBatch(request, service, { revision: snapshot.revision, mostItems: job.mostItems, mostText: job.mostText }, send);
      return undefined;
    }
    const { body, pass } = job.operation === "rules/test" ? await testRules(request, service, snapshot) : await perform(job.operation, request, service, { sarif: job.sarif });
    return { status: 200, type: job.sarif ? "application/sarif+json" : "application/json", body: `${JSON.stringify(body, null, 2)}\n`, ...(pass !== undefined ? { pass } : {}) };
  } catch (err) {
    const { status, code, detail } = problemOf(err);
    return { status, type: "application/problem+json", body: problemBody(status, code, detail), code, ...(err instanceof RequestProblem ? { headers: err.headers } : {}) };
  }
}

onProcess((pid, runs) => send({ process: pid, runs }));
try {
  const views = await load();
  const service = await serviceOf(views, snapshot.config, snapshot);
  port.on("message", (job: Job) => void answer(job, service).then((a) => a !== undefined && send({ answer: a })));
  send({ ready: { rules: service.infos, apis: (snapshot.config?.apis ?? []).map((a) => a.id), notes: [...new Set(views.flatMap((v) => v.run.notes))] } });
} catch (err) {
  const original = new Map([...snapshot.modules].map(([from, to]) => [to, from]));
  if (!(err instanceof ConfigProblem)) throw err;
  send({ failed: err.errors.map((e) => ({ ...e, uri: original.get(e.uri) ?? e.uri })) });
}
