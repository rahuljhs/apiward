/** Runs this command line in a process of its own: it can be stopped, and nothing it prints gets into the protocol. */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { ToolProblem } from "./tools.ts";

export interface Run {
  readonly code: number;
  readonly output: string;
  readonly errors: string;
}

/** Loaded before the command: it writes no files. */
const READ_ONLY = new URL(import.meta.url.endsWith(".ts") ? "./read-only.ts" : "./read-only.js", import.meta.url).href;

/**
 * Stops a command with the processes it started. A rule in the sandbox can be in a loop that never ends:
 * alone, it would go on for ever, and keep the pipes open.
 */
function stopTree(child: ChildProcess): void {
  if (child.pid === undefined) return;
  try {
    if (process.platform === "win32") {
      // It finds the others through this one, so this one can't be stopped first
      if (spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).status !== 0) child.kill("SIGKILL");
    } else process.kill(-child.pid, "SIGKILL"); // its process group
  } catch {
    // All of them ended already
  }
}

/** What still runs when this process ends, also when a signal ends it: a group of its own doesn't get Ctrl+C. */
const live = new Set<ChildProcess>();
let watching = false;
function watchEnd(): void {
  if (watching) return;
  watching = true;
  process.on("exit", () => live.forEach(stopTree));
  for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]] as const) process.once(signal, () => process.exit(code));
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
      watchEnd();
      // On Windows, `detached` would open a console, and taskkill doesn't need it
      const child = spawn(process.execPath, ["--import", READ_ONLY, main, ...args], { cwd: folder, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32", windowsHide: true, env: { ...process.env, NO_COLOR: "1" } });
      live.add(child);
      const output: Buffer[] = [];
      const errors: Buffer[] = [];
      let size = 0;
      let errorSize = 0;
      const stop = (why: Error) => {
        done();
        stopTree(child);
        reject(why);
      };
      const cancel = () => stop(new Error("cancelled"));
      const said = () => Buffer.concat(errors).toString("utf8").trim();
      const timer = setTimeout(() => stop(new ToolProblem([`stopped after ${Math.round(timeoutMs / 1000)} seconds; check fewer files or APIs at once`, said()].filter(Boolean).join("\n"))), timeoutMs);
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
        live.delete(child);
      };
      child.on("error", (err) => (done(), reject(err)));
      child.on("close", (code) => {
        done();
        resolve({ code: code ?? 3, output: Buffer.concat(output).toString("utf8"), errors: Buffer.concat(errors).toString("utf8") });
      });
    });
  }
}
