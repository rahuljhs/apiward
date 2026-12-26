/**
 * `GET /metrics`: how the service is doing, in the text format of Prometheus. Labels only have values from lists in
 * the code, so that nobody can make their number grow, and nothing of a request or a description can get into them.
 * The one exception is the revision of the rules in use, of which there is always one.
 */
import type { Operation } from "./operations.ts";
import type { Code } from "./problem.ts";

export const METRICS_TYPE = "text/plain; version=0.0.4; charset=utf-8";

/** What a request was for. "other" is any path that the service doesn't have. */
export type Purpose = Operation | "rules" | "health" | "openapi" | "docs" | "metrics" | "other";
/** Why a worker had to be replaced. */
export type Stop = "timeout" | "memory" | "error" | "start";

/** What there is at the moment. */
export interface Now {
  readonly version: string;
  readonly revision: string;
  readonly upToDate: boolean;
  /** When the rules in use were loaded. */
  readonly loadedAt: string;
  readonly active: number;
  readonly queued: number;
  readonly workers: number;
  readonly mostWorkers: number;
  readonly heldBytes: number;
}

/** Seconds. Most checks take milliseconds, and a request can have a minute or more. */
const BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60];

type Labels = Readonly<Record<string, string | number>>;
const text = (value: string | number) => String(value).replace(/[\\"\n]/g, (c) => (c === "\n" ? "\\n" : `\\${c}`));
const labels = (of: Labels) => {
  const all = Object.entries(of).map(([name, value]) => `${name}="${text(value)}"`);
  return all.length === 0 ? "" : `{${all.join(",")}}`;
};

interface Times {
  readonly of: Labels;
  /** How many were in each bucket, and in none of them at the end. */
  readonly counts: number[];
  sum: number;
}

export class Metrics {
  private readonly requests = new Map<string, Times>();
  private readonly problems = new Map<Code, number>();
  private readonly stops: Record<Stop, number> = { timeout: 0, memory: 0, error: 0, start: 0 };
  private readonly reloads = { success: 0, failure: 0 };

  /** `status` is "cancelled" if the client didn't wait for the answer. */
  request(operation: Purpose, status: number | "cancelled", seconds: number): void {
    const key = `${operation} ${status}`;
    let times = this.requests.get(key);
    if (times === undefined) this.requests.set(key, (times = { of: { operation, status }, counts: new Array<number>(BUCKETS.length + 1).fill(0), sum: 0 }));
    const at = BUCKETS.findIndex((most) => seconds <= most);
    const bucket = at === -1 ? BUCKETS.length : at;
    times.counts[bucket] = (times.counts[bucket] ?? 0) + 1;
    times.sum += seconds;
  }

  problem(code: Code): void {
    this.problems.set(code, (this.problems.get(code) ?? 0) + 1);
  }

  stopped(reason: Stop): void {
    this.stops[reason]++;
  }

  reloaded(result: "success" | "failure"): void {
    this.reloads[result]++;
  }

  write(now: Now): string {
    const lines: string[] = [];
    const add = (name: string, type: "counter" | "gauge" | "histogram", help: string, values: readonly (readonly [Labels, number, suffix?: string])[]) => {
      lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`, ...values.map(([of, value, suffix = ""]) => `${name}${suffix}${labels(of)} ${value}`));
    };
    const by = (label: string, of: Iterable<readonly [string, number]>) => [...of].map(([value, count]) => [{ [label]: value }, count] as const);

    add("apiward_http_request_duration_seconds", "histogram", "Time from the start of a request to its answer, with the time to receive it and to wait for a worker.", [...this.requests.values()].flatMap(({ of, counts, sum }) => {
      let total = 0;
      const buckets = counts.map((count, i) => [{ ...of, le: BUCKETS[i] ?? "+Inf" }, (total += count), "_bucket"] as const);
      return [...buckets, [of, sum, "_sum"] as const, [of, total, "_count"] as const];
    }));
    add("apiward_problems_total", "counter", "Requests that were answered with a problem, by its code.", by("code", this.problems));
    add("apiward_requests_active", "gauge", "Requests that a worker is doing.", [[{}, now.active]]);
    add("apiward_requests_queued", "gauge", "Requests that wait for a worker.", [[{}, now.queued]]);
    add("apiward_request_bytes_held", "gauge", "Size of the requests that are not answered yet.", [[{}, now.heldBytes]]);
    add("apiward_workers", "gauge", "Workers that are ready or busy. They start when they are needed.", [[{}, now.workers]]);
    add("apiward_workers_max", "gauge", "Most workers at the same time (--workers).", [[{}, now.mostWorkers]]);
    add("apiward_worker_stops_total", "counter", "Workers that had to be replaced: a request took too long or too much memory, an internal error, or it could not start.", by("reason", Object.entries(this.stops)));
    add("apiward_rules_reloads_total", "counter", "Times that changed rules were loaded. After a failure, the rules before stay in use.", by("result", Object.entries(this.reloads)));
    add("apiward_rules_up_to_date", "gauge", "0 if the files of the rules have a mistake, so that older rules are in use.", [[{}, now.upToDate ? 1 : 0]]);
    add("apiward_rules_loaded_timestamp_seconds", "gauge", "When the rules in use were loaded.", [[{}, Date.parse(now.loadedAt) / 1000]]);
    add("apiward_rules_info", "gauge", "The revision of the rules in use.", [[{ revision: now.revision }, 1]]);
    add("apiward_build_info", "gauge", "The version of Apiward.", [[{ version: now.version }, 1]]);
    // These names are the same for all programs that Prometheus asks
    const { user, system } = process.cpuUsage();
    add("process_cpu_seconds_total", "counter", "Processor time, of all workers together.", [[{}, (user + system) / 1e6]]);
    add("process_resident_memory_bytes", "gauge", "Memory in use.", [[{}, process.memoryUsage.rss()]]);
    add("process_start_time_seconds", "gauge", "When the service was started.", [[{}, performance.timeOrigin / 1000]]);
    return `${lines.join("\n")}\n`;
  }
}
