/** Runs each uploaded description in a process of its own, so that one that is made to be slow or large can't stop the others. */
import { fork, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { MockAnswer } from "@apiward/engine";
import { problem, type MockHead } from "@apiward/mock";
import type { FromChild, Loaded, ToChild } from "./child.ts";

const CHILD = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "./child.ts" : "./child.js", import.meta.url));
const MEMORY_MB = 512;
/** Requests that one mock has at the same time. */
const MOST_WAITING = 50;

export interface ProcessOptions {
  readonly seed: number;
  readonly invalidStatus: number;
  readonly timeoutMs: number;
  /** How many run at the same time. */
  readonly most: number;
  readonly error: (text: string) => void;
}

/** A description that can't be used. */
export class NotUsable extends Error {}

const busy = () => problem(503, "Not possible at the moment", "there are too many requests; try again soon", { "retry-after": "2" });

export class Running {
  readonly loaded: Promise<Loaded>;
  private readonly process: ChildProcess;
  private readonly waiting = new Map<number, { readonly resolve: (answer: MockAnswer) => void; readonly timer: NodeJS.Timeout }>();
  private readonly options: ProcessOptions;
  private why = "the mock of this description stopped, which happens when it needs too much memory";
  private next = 0;
  private ending = false;
  private starting = true;
  used = performance.now();

  constructor(name: string, text: string, options: ProcessOptions, gone: () => void) {
    this.options = options;
    this.process = fork(CHILD, [], { execArgv: [`--max-old-space-size=${MEMORY_MB}`], stdio: ["ignore", "ignore", "inherit", "ipc"], serialization: "advanced" });
    this.loaded = new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.tooLong(), options.timeoutMs);
      const done = () => {
        clearTimeout(timer);
        this.starting = false;
      };
      this.process.on("message", (message: FromChild) => {
        if ("loaded" in message) return done(), resolve(message.loaded);
        if ("failed" in message) {
          this.why = message.failed;
          return this.kill();
        }
        if ("error" in message) options.error(message.error);
        this.finish(message.id, "answer" in message ? message.answer : problem(500, "Something went wrong in the mock", "internal error; the log of the mock has the details"));
      });
      this.process.on("error", (err) => (options.error(String(err)), this.kill()));
      this.process.on("exit", () => {
        done();
        gone();
        reject(new NotUsable(this.why));
        for (const id of [...this.waiting.keys()]) this.finish(id, problem(503, "The mock stopped", this.why));
      });
    });
    this.loaded.catch(() => undefined); // who asks for it gets it
    this.send({ load: { name, text, seed: options.seed, invalidStatus: options.invalidStatus } });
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
      this.waiting.set(id, { resolve, timer: setTimeout(() => this.tooLong(), this.options.timeoutMs) });
      this.send({ id, head, body });
    });
  }

  /** Ends when it has answered what it was asked. */
  end(): void {
    this.ending = true;
    if (this.waiting.size === 0) this.kill();
  }

  kill(): void {
    this.process.kill("SIGKILL");
  }

  private send(message: ToChild): void {
    // When it has stopped, "exit" tells everyone who waits
    if (this.process.connected) this.process.send(message, () => undefined);
  }

  private tooLong(): void {
    this.why = `it took longer than ${this.options.timeoutMs / 1000} seconds and was stopped; --timeout sets the limit`;
    this.kill();
  }

  private finish(id: number, answer: MockAnswer): void {
    const task = this.waiting.get(id);
    if (task === undefined) return;
    clearTimeout(task.timer);
    this.waiting.delete(id);
    task.resolve(answer);
    if (this.ending && this.waiting.size === 0) this.kill();
  }
}

/** The mocks that run now. Others start when they are asked for something. */
export class Processes {
  private readonly options: ProcessOptions;
  private readonly all = new Set<Running>();
  private readonly named = new Map<string, Running>();

  constructor(options: ProcessOptions) {
    this.options = options;
  }

  /** Undefined when there is no room at the moment. */
  start(name: string, text: string): Running | undefined {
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

  close(): void {
    for (const running of this.all) running.kill();
  }

  private forget(running: Running): void {
    this.all.delete(running);
    for (const [name, r] of this.named) if (r === running) this.named.delete(name);
  }
}
