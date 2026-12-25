/** Runs each uploaded description in a process of its own, so that one that is made to be slow or large can't stop the others. */
import { fork, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { MockAnswer } from "@apiward/engine";
import { problem, type MockHead } from "@apiward/mock";
import type { FromChild, Loaded, ToChild } from "./child.ts";

const CHILD = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "./child.ts" : "./child.js", import.meta.url));
const MEMORY_MB = 512;
/** Time to read what has arrived. */
const GRACE_MS = 100;
/** Requests that one mock has at the same time. */
const MOST_WAITING = 50;

export interface ProcessOptions {
  readonly seed: number;
  readonly invalidStatus: number;
  readonly strict?: boolean;
  readonly timeoutMs: number;
  /** How many run at the same time. */
  readonly most: number;
  readonly error: (text: string) => void;
}

/** A description that can't be used. */
export class NotUsable extends Error {}
/** The description may be fine: there was no process for it. */
export class NotStarted extends Error {}

const busy = (detail = "there are too many requests; try again soon", seconds = 2) => problem(503, "BUSY", "Not possible at the moment", detail, { "retry-after": String(seconds) });
/** After something else ended a process, such as a system without memory: it could happen again at once. */
export const LATER = 30;
/** Why a process ended. With "passing", the same request can work later. */
type Cause = "memory" | "time" | "description" | "crash" | "passing";
/** For the request that a process ended with. It would end the next one too, so nothing says to try again. */
const FAILED = {
  memory: (why: string) => problem(413, "TOO_LARGE", "The mock stopped", why),
  time: (why: string) => problem(504, "TIMEOUT", "The mock stopped", why),
  description: (why: string) => problem(422, "DESCRIPTION_UNREADABLE", "The description can't be used", why),
  crash: (why: string) => problem(500, "INTERNAL_ERROR", "Something went wrong in the mock", why),
  passing: (why: string) => busy(why, LATER),
} as const satisfies Record<Cause, (why: string) => MockAnswer>;

/** Why a process ended by itself, or because somebody else ended it. */
function causeOf(code: number | null, signal: string | null): { readonly cause: Cause; readonly why: string } {
  // An error that nobody caught, which the log has, or one of the program itself
  if (code === 0 || code === 1 || /^SIG(?:SEGV|BUS|ILL|TRAP|FPE)$/.test(signal ?? "")) return { cause: "crash", why: "internal error; the log of the service has the details" };
  // V8 aborts when it has no memory left. Windows has only a code for that
  if (signal === "SIGABRT" || code !== null) return { cause: "memory", why: "the mock of this description stopped, which happens when it needs too much memory" };
  return { cause: "passing", why: `something else on the computer ended the mock (${signal ?? "no reason is known"}); try again soon` };
}

export class Running {
  readonly loaded: Promise<Loaded>;
  private readonly process: ChildProcess;
  private readonly waiting = new Map<number, { readonly head: MockHead; readonly body: string; readonly resolve: (answer: MockAnswer) => void }>();
  private readonly options: ProcessOptions;
  /** Set when this process ends it. */
  private stopped?: { readonly cause: Cause; readonly why: string; readonly running: number | undefined };
  private next = 0;
  private ending = false;
  private starting = true;
  private timer: NodeJS.Timeout | undefined;
  used = performance.now();

  constructor(name: string, text: string, options: ProcessOptions, gone: () => void) {
    this.options = options;
    this.process = fork(CHILD, [], { execArgv: [`--max-old-space-size=${MEMORY_MB}`], stdio: ["ignore", "ignore", "inherit", "ipc"], serialization: "advanced" });
    this.loaded = new Promise((resolve, reject) => {
      let over = false;
      // A process that can't be started has an "error", and no "exit"
      const ended = (code: number | null, signal: string | null) => {
        if (over) return;
        over = true;
        const { cause, why } = this.stopped ?? causeOf(code, signal);
        // It has one request at a time. Without a description that is read, none can work
        const running = this.stopped === undefined ? this.running : this.stopped.running;
        const all = this.starting;
        this.starting = false;
        gone();
        reject(cause === "passing" ? new NotStarted(why) : cause === "crash" ? new Error(why) : new NotUsable(why));
        clearTimeout(this.timer);
        const left = [...this.waiting];
        this.waiting.clear();
        for (const [id, { resolve }] of left) resolve(all || id === running ? FAILED[cause](why) : busy("another request stopped the mock; try again soon"));
      };
      this.process.on("message", (message: FromChild) => {
        if ("loaded" in message) {
          this.starting = false;
          this.go();
          return resolve(message.loaded);
        }
        if ("failed" in message) {
          return this.stop("description", message.failed);
        }
        if ("error" in message) options.error(message.error);
        this.finish(message.id, "answer" in message ? message.answer : problem(500, "INTERNAL_ERROR", "Something went wrong in the mock", "internal error; the log of the mock has the details"));
      });
      this.process.on("error", (err) => {
        options.error(String(err));
        if (this.process.pid === undefined) this.stop("passing", "the mock can't be started at the moment; the log of the service has the details");
        else this.kill();
        if (this.process.pid === undefined) ended(null, null);
      });
      this.process.on("exit", ended);
    });
    this.loaded.catch(() => undefined); // who asks for it gets it
    this.watch();
    this.send({ load: { name, text, seed: options.seed, invalidStatus: options.invalidStatus, ...(options.strict === true ? { strict: true } : {}) } });
  }

  /** Nothing is waiting for it. */
  get idle(): boolean {
    return !this.starting && this.waiting.size === 0;
  }

  answer(head: MockHead, body: string): Promise<MockAnswer> {
    this.used = performance.now();
    if (this.waiting.size >= MOST_WAITING) return Promise.resolve(busy());
    return new Promise((resolve) => {
      const id = this.next++;
      this.waiting.set(id, { head, body, resolve });
      if (this.waiting.size === 1 && !this.starting) this.go();
    });
  }

  /** The request that it works on. */
  private get running(): number | undefined {
    return this.starting ? undefined : this.waiting.keys().next().value;
  }

  /** Ends when it has answered what it was asked. */
  end(): void {
    this.ending = true;
    if (this.waiting.size === 0) this.kill();
  }

  kill(): void {
    this.process.kill("SIGKILL");
  }

  /** Ends now, for this reason. */
  stop(cause: Cause, why: string): void {
    // A late answer can still arrive, and the next request isn't to blame then
    this.stopped ??= { cause, why, running: this.running };
    this.kill();
  }

  private send(message: ToChild): void {
    // When it has stopped, "exit" tells everyone who waits
    if (this.process.connected) this.process.send(message, () => undefined);
  }

  /** Gives it the next request. It gets one at a time, so that waiting for others doesn't count as its time. */
  private go(): void {
    clearTimeout(this.timer);
    const [next] = this.waiting;
    if (next === undefined) return;
    this.watch();
    this.send({ id: next[0], head: next[1].head, body: next[1].body });
  }

  private watch(): void {
    const stop = () => {
      this.stop("time", `${this.starting ? "reading the description" : "an answer"} took longer than ${this.options.timeoutMs / 1000} seconds, so the mock was stopped; --timeout sets the limit`);
    };
    // If this process was busy, the answer may be there already: messages are read before the second timer ends
    this.timer = setTimeout(() => (this.timer = setTimeout(stop, GRACE_MS)), this.options.timeoutMs);
  }

  private finish(id: number, answer: MockAnswer): void {
    const task = this.waiting.get(id);
    if (task === undefined) return;
    this.waiting.delete(id);
    this.go();
    task.resolve(answer);
    if (this.ending && this.waiting.size === 0) this.kill();
  }
}

/** The mocks that run now. Others start when they are asked for something. */
export class Processes {
  private readonly options: ProcessOptions;
  private readonly all = new Set<Running>();
  private readonly named = new Map<string, Running>();
  private closed = false;

  constructor(options: ProcessOptions) {
    this.options = options;
  }

  /** Undefined when there is no room at the moment. */
  start(name: string, text: string): Running | undefined {
    if (this.closed) return undefined;
    if (this.all.size >= this.options.most) {
      const [oldest] = [...this.all].filter((r) => r.idle).sort((a, b) => a.used - b.used);
      if (oldest === undefined) return undefined;
      this.forget(oldest);
      oldest.kill();
    }
    const running: Running = new Running(name, text, this.options, () => this.forget(running));
    this.all.add(running);
    return running;
  }

  /** Use this one for the name from now on, or none. */
  use(name: string, running: Running | undefined): void {
    const old = this.named.get(name);
    // One that had to make room is started again when it is needed
    if (running === undefined || !this.all.has(running)) this.named.delete(name);
    else this.named.set(name, running);
    if (old !== running) old?.end();
  }

  async answer(name: string, text: () => Promise<string>, head: MockHead, body: string): Promise<MockAnswer> {
    let running = this.named.get(name);
    if (running === undefined) {
      const it = await text();
      running = this.named.get(name); // another request may have started it
      if (running === undefined) {
        running = this.start(name, it);
        if (running === undefined) return busy();
        this.named.set(name, running);
      }
    }
    return running.answer(head, body);
  }

  /** Nothing starts any more. */
  close(): void {
    this.closed = true;
    for (const running of this.all) running.stop("passing", "the service is stopping");
  }

  private forget(running: Running): void {
    this.all.delete(running);
    for (const [name, r] of this.named) if (r === running) this.named.delete(name);
  }
}
