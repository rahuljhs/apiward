/** Runs this command line in a process of its own: it can be stopped, and nothing it prints gets into the protocol. */
import { spawn } from "node:child_process";
import { ToolProblem } from "./tools.ts";

export interface Run {
  readonly code: number;
  readonly output: string;
  readonly errors: string;
}

const MOST_OUTPUT = 256 * 1024 * 1024;
const MOST_ERRORS = 64 * 1024;

export interface RunnerOptions {
  /** The file that Node runs. */
  readonly main: string;
  readonly folder: string;
  readonly timeoutMs: number;
  /** So many at the same time; the others wait. */
  readonly atOnce: number;
}

export function runner({ main, folder, timeoutMs, atOnce }: RunnerOptions): (args: readonly string[], signal: AbortSignal) => Promise<Run> {
  let running = 0;
  const waiting: (() => void)[] = [];
  return async (args, signal) => {
    if (running >= atOnce) await new Promise<void>((resolve) => waiting.push(resolve));
    else running++;
    try {
      signal.throwIfAborted();
      return await run(args, signal);
    } finally {
      const next = waiting.shift();
      if (next !== undefined) next(); // it takes this place
      else running--;
    }
  };

  function run(args: readonly string[], signal: AbortSignal): Promise<Run> {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [main, ...args], { cwd: folder, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, env: { ...process.env, NO_COLOR: "1", APIWARD_READ_ONLY: "1" } });
      const output: Buffer[] = [];
      const errors: Buffer[] = [];
      let size = 0;
      let errorSize = 0;
      const stop = (why: Error) => {
        child.kill("SIGKILL");
        reject(why);
      };
      const cancel = () => stop(new Error("cancelled"));
      const timer = setTimeout(() => stop(new ToolProblem(`stopped after ${Math.round(timeoutMs / 1000)} seconds; check fewer files or APIs at once`)), timeoutMs);
      signal.addEventListener("abort", cancel, { once: true });
      child.stdout.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MOST_OUTPUT) stop(new ToolProblem("the result is too large; check fewer files or APIs at once"));
        else output.push(chunk);
      });
      child.stderr.on("data", (chunk: Buffer) => {
        if (errorSize < MOST_ERRORS) errors.push(chunk);
        errorSize += chunk.length;
      });
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", cancel);
      };
      child.on("error", (err) => (done(), reject(err)));
      child.on("close", (code) => {
        done();
        resolve({ code: code ?? 3, output: Buffer.concat(output).toString("utf8"), errors: Buffer.concat(errors).toString("utf8") });
      });
    });
  }
}
