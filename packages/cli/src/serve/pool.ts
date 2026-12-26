import { Worker } from "node:worker_threads";
import { ConfigProblem } from "../project.ts";
import { BatchAnswer } from "./batch.ts";
import { RequestProblem } from "./problem.ts";
import type { Stop } from "./metrics.ts";
import type { Snapshot } from "./snapshot.ts";
import type { Answer, FromWorker, Job } from "./worker.ts";

const WORKER = new URL(import.meta.url.endsWith(".ts") ? "./worker.ts" : "./worker.js", import.meta.url);
const MEMORY_MB = 2048;
/**
 * For new objects. Node takes more for each worker, and keeps it: four workers had 170 MB more after small checks, which
 * were no faster. With less than this, there is hardly anything left to save.
 */
const NEW_MB = 48;
/** For a worker to see that its processes ended. */
const LAST_MS = 500;

export type Ready = Extract<FromWorker, { ready: unknown }>["ready"];

interface Task {
  readonly job: Job;
  readonly resolve: (answer: Answer) => void;
  readonly reject: (error: Error) => void;
}

interface Member {
  readonly worker: Worker;
  readonly snapshot: Snapshot;
  /** Those of rules in TypeScript that are running. */
  readonly processes: Set<number>;
  dropped?: true;
  task?: Task;
  /** What there is of a batch so far. */
  batch?: BatchAnswer;
  timer?: NodeJS.Timeout;
}

/** Nothing catches an error in the main thread, and one request must not end the service. */
function answered(task: Task, answer: () => Answer): void {
  try {
    task.resolve(answer());
  } catch (err) {
    task.reject(err as Error);
  }
}

function end(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // It ended by itself
  }
}

/** Worker threads that all have the same rules. */
export class Pool {
  private readonly size: number;
  private readonly timeoutMs: number;
  private snapshot: Snapshot | undefined;
  private readonly members = new Set<Member>();
  /** Also the ones that are still starting. */
  private readonly workers = new Set<Worker>();
  private starting = 0;
  private readonly queue: Task[] = [];
  private closed = false;
  /** Told when a worker has to be replaced. */
  private readonly stopped: (reason: Stop) => void;

  constructor(size: number, timeoutMs: number, stopped: (reason: Stop) => void) {
    this.size = size;
    this.stopped = stopped;
    this.timeoutMs = timeoutMs;
  }

  /** Use these rules from now on. If they have a mistake, it throws and the old ones stay. */
  async use(snapshot: Snapshot): Promise<Ready> {
    const { member, ready } = await this.start(snapshot);
    this.snapshot = snapshot;
    for (const m of this.members) if (m !== member && m.task === undefined) this.drop(m);
    this.next();
    return ready;
  }

  run(job: Job, signal: AbortSignal): Promise<Answer> {
    return new Promise((resolve, reject) => {
      const task: Task = { job, resolve, reject };
      this.queue.push(task);
      // Nobody waits for the answer any more
      signal.addEventListener("abort", () => {
        const at = this.queue.indexOf(task);
        if (at !== -1) this.queue.splice(at, 1);
        reject(new RequestProblem(503, "BUSY", "the request was cancelled"));
      }, { once: true });
      this.next();
    });
  }

  /** What it does at the moment. */
  get now(): { readonly active: number; readonly queued: number; readonly workers: number } {
    return { active: [...this.members].filter((m) => m.task !== undefined).length, queued: this.queue.length, workers: this.members.size };
  }

  async close(): Promise<void> {
    this.closed = true;
    await Promise.all([...this.workers].map((w) => w.terminate()));
  }

  private start(snapshot: Snapshot): Promise<{ member: Member; ready: Ready }> {
    this.starting++;
    return new Promise((resolve, reject) => {
      const worker = new Worker(WORKER, { workerData: snapshot, resourceLimits: { maxOldGenerationSizeMb: MEMORY_MB, maxYoungGenerationSizeMb: NEW_MB } });
      const processes = new Set<number>();
      const member: Member = { worker, snapshot, processes };
      this.workers.add(worker);
      worker.on("exit", () => {
        // A rule that never ends doesn't notice that its worker is gone, and the worker can't end it any more
        for (const pid of processes) end(pid);
        this.workers.delete(worker);
        if (!started) reject(new Error("the worker stopped while it was starting"));
      });
      let started = false;
      const begun = () => {
        if (!started) this.starting--;
        started = true;
      };
      worker.on("message", (message: FromWorker) => {
        if ("process" in message) {
          if (message.runs) processes.add(message.process);
          else processes.delete(message.process);
          if (member.dropped && message.runs) end(message.process);
          if (member.dropped && processes.size === 0) void worker.terminate();
        } else if ("ready" in message) {
          begun();
          this.members.add(member);
          resolve({ member, ready: message.ready });
        } else if ("failed" in message) {
          begun();
          void worker.terminate();
          reject(new ConfigProblem(message.failed));
        } else if ("batch" in message) {
          if (member.task !== undefined) member.batch = new BatchAnswer(message.batch);
        } else if ("item" in message) {
          const { batch } = member;
          batch?.add(message.item);
          if (batch?.complete) this.finish(member, (task) => answered(task, () => batch.answer()));
        } else this.finish(member, (task) => task.resolve(message.answer));
      });
      worker.on("error", (err: NodeJS.ErrnoException) => {
        if (!started) {
          begun();
          return reject(err);
        }
        const memory = err.code === "ERR_WORKER_OUT_OF_MEMORY";
        if (!memory) process.stderr.write(`apiward: internal error: ${err.stack ?? err.message}\n`);
        this.stopped(memory ? "memory" : "error");
        this.drop(member);
        this.fail(member, new RequestProblem(memory ? 413 : 500, memory ? "TOO_LARGE" : "INTERNAL_ERROR", memory ? "there was not enough memory to check this description" : "internal error; the log of the service has the details"));
      });
    });
  }

  private drop(member: Member): void {
    this.members.delete(member);
    member.dropped = true;
    const { worker, processes } = member;
    if (processes.size === 0) return void worker.terminate();
    // The worker has to see its processes end: otherwise the system keeps an entry for each until the service ends
    for (const pid of processes) end(pid);
    setTimeout(() => void worker.terminate(), LAST_MS).unref();
  }

  /** The worker is gone. The items of a batch that were done keep their results. */
  private fail(member: Member, problem: RequestProblem): void {
    const { batch } = member;
    this.finish(member, (task) => (batch === undefined ? task.reject(problem) : answered(task, () => batch.stop(problem))));
  }

  private finish(member: Member, tell: (task: Task) => void): void {
    const { task } = member;
    clearTimeout(member.timer);
    delete member.task;
    delete member.batch;
    if (task !== undefined) tell(task);
    if (member.snapshot !== this.snapshot && this.members.has(member)) this.drop(member);
    this.next();
  }

  private next(): void {
    const { snapshot } = this;
    if (this.closed || snapshot === undefined) return;
    for (const member of this.members) {
      if (member.task !== undefined || member.snapshot !== snapshot) continue;
      const task = this.queue.shift();
      if (task === undefined) return;
      member.task = task;
      member.timer = setTimeout(() => {
        this.stopped("timeout");
        this.drop(member);
        this.fail(member, new RequestProblem(504, "TIMEOUT", `the request took longer than ${this.timeoutMs / 1000} seconds and was stopped; "apiward serve --timeout" sets the limit`));
      }, this.timeoutMs);
      member.worker.postMessage(task.job);
    }
    if (this.queue.length > this.starting && [...this.members].filter((m) => m.snapshot === snapshot).length + this.starting < this.size) {
      this.start(snapshot).then(
        () => this.next(),
        (err: Error) => {
          if (this.closed) return;
          // These rules worked before, so this is about the computer
          this.stopped("start");
          process.stderr.write(`apiward: a worker could not start: ${err.message}\n`);
          if (this.members.size === 0) for (const task of this.queue.splice(0)) task.reject(new RequestProblem(500, "INTERNAL_ERROR", "a worker could not start; the log of the service has the details"));
        },
      );
    }
  }
}
