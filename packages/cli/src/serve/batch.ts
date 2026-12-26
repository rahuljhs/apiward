/**
 * `POST /v1/precheck/batch`: several prechecks with the same rules. It is one request in every way:
 * one worker does the items one after another, within the time of one request. So a batch can't
 * keep the service busier than a single precheck, and a reload of the rules can't come in between.
 */
import { bad, isRecord, OPERATIONS, perform } from "./operations.ts";
import { problemFields, problemOf, RequestProblem, type Problem } from "./problem.ts";
import type { Service } from "./rules.ts";
import type { Answer } from "./worker.ts";

/**
 * Characters of the results of one batch. They stay in the main thread until the last one is there, so that a stop
 * doesn't lose them, and each worker can have a batch: this is for all of them together, with 2 bytes for each
 * character and once more to join them. A typical result has some 10,000.
 */
export const mostText = (workers: number) => Math.min(16, Math.floor(64 / workers)) * 1024 * 1024;

/** What a worker says before the first item. */
export interface BatchStart {
  readonly revision: string;
  /** The name of the API in each item, if it has one. */
  readonly apis: readonly (string | null)[];
}

/** One item of the answer. */
export interface BatchItem {
  readonly pass: boolean;
  /** There is a result, and not a problem. */
  readonly checked: boolean;
  readonly report: string;
  /** Its JSON, indented for its place in the answer. */
  readonly json: string;
}

export async function precheckBatch(request: unknown, service: Service, use: { readonly revision: string; readonly mostItems: number; readonly mostText: number; /** For the whole batch. */ readonly timeoutMs: number }, tell: (message: { readonly batch: BatchStart } | { readonly item: BatchItem }) => void): Promise<void> {
  const end = performance.now() + use.timeoutMs;
  const shape = '"items" must be a list of prechecks: [{ "api": "orders", "spec": "…" }]';
  if (!isRecord(request)) throw bad("INVALID_REQUEST", 'send a JSON object, such as { "items": [{ "api": "orders", "spec": "…" }] }');
  const known = OPERATIONS["precheck/batch"];
  for (const key of Object.keys(request)) if (!known.includes(key)) throw bad("UNKNOWN_FIELD", `unknown field "${key}"; precheck/batch takes ${known.join(", ")}`);
  const items = request["items"];
  if (items === undefined || items === null) throw bad("MISSING_FIELD", `"items" is missing: ${shape}`);
  if (!Array.isArray(items) || items.length === 0) throw bad("INVALID_FIELD", shape);
  if (items.length > use.mostItems) throw new RequestProblem(413, "TOO_LARGE", `a batch can have ${use.mostItems} items, and this one has ${items.length}; send several requests. "apiward serve --max-batch" sets the limit`);

  const apis = items.map((item: unknown) => (isRecord(item) && typeof item["api"] === "string" && item["api"] !== "" ? item["api"] : null));
  tell({ batch: { revision: use.revision, apis } });
  let length = 0;
  for (const [i, item] of items.entries()) {
    const api = apis[i] ?? null;
    let done: BatchItem;
    try {
      const { body, pass } = await perform("precheck", item, within(service, end - performance.now()));
      done = { pass: pass === true, checked: true, report: titled(i, api, (body as { report: string }).report), json: entry({ api, pass: pass === true, result: body, problem: null }) };
      if (length + done.json.length + done.report.length > use.mostText) throw new RequestProblem(413, "TOO_LARGE", "the results of this batch are too large together; send this item in another request");
    } catch (err) {
      done = failed(i, api, problemOf(err));
    }
    length += done.json.length + done.report.length;
    tell({ item: done });
  }
}

/**
 * The rules for an item that starts with `ms` left. A rule in TypeScript that never ends has to be stopped before the
 * worker is: only the worker can stop the process of the rule, which would go on for good.
 */
function within(service: Service, ms: number): Service {
  const most = Math.max(1, Math.ceil(ms / 2));
  return { ...service, sets: new Map([...service.sets].map(([name, rules]) => [name, { ...rules, ruleTimeoutMs: Math.min(rules.ruleTimeoutMs, most) }])) };
}

/** The items that are done, in the main thread. They are kept when the worker has to be stopped. */
export class BatchAnswer {
  private readonly start: BatchStart;
  private readonly items: BatchItem[] = [];

  constructor(start: BatchStart) {
    this.start = start;
  }

  add(item: BatchItem): void {
    this.items.push(item);
  }

  get complete(): boolean {
    return this.items.length === this.start.apis.length;
  }

  /** The worker is gone: `problem` is about the item that it was at. The ones after it had no turn. */
  stop({ status, code, message }: RequestProblem): Answer {
    const { apis } = this.start;
    const at = this.items.length;
    for (let i = at; i < apis.length; i++) {
      this.add(failed(i, apis[i] ?? null, i === at ? { status, code, detail: message } : { status: 503, code: "NOT_REACHED", detail: `the batch was stopped at items[${at}], before this item; send this one again` }));
    }
    return this.answer();
  }

  answer(): Answer {
    const { items } = this;
    const passed = items.filter((i) => i.pass).length;
    const unchecked = items.filter((i) => !i.checked).length;
    const pass = passed === items.length;
    const apis = `API${items.length === 1 ? "" : "s"}`;
    const title = pass ? `✔ ${passed} of ${items.length} ${apis} passed` : `✖ ${items.length - passed} of ${items.length} ${apis} did not pass`;
    const head = JSON.stringify(
      {
        version: 1,
        pass,
        report: `${[title, ...items.map((i) => i.report.trimEnd())].join("\n\n")}\n`,
        summary: { apis: items.length, passed, failed: items.length - passed - unchecked, unchecked },
        revision: this.start.revision,
      },
      null,
      2,
    );
    return { status: 200, type: "application/json", body: `${head.slice(0, -2)},\n  "results": [\n    ${items.map((i) => i.json).join(",\n    ")}\n  ]\n}\n`, pass };
  }
}

/** JSON has line breaks only between its parts, so this changes no text in it. */
const entry = (value: { readonly api: string | null; readonly pass: boolean; readonly result: unknown; readonly problem: ReturnType<typeof problemFields> | null }) => JSON.stringify(value, null, 2).replaceAll("\n", "\n    ");

/** An API without a name is only known by its place. */
const titled = (i: number, api: string | null, report: string) => (api === null ? `items[${i}]: ${report}` : report);

function failed(i: number, api: string | null, problem: Problem): BatchItem {
  return { pass: false, checked: false, report: `✖ ${api ?? `items[${i}]`} was not checked\n\n${problem.detail}\n`, json: entry({ api, pass: false, result: null, problem: problemFields(problem) }) };
}
