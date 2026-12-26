import { fork, type ChildProcess } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Tier3Job, Tier3Module, Tier3RunResult, Tier3Runner } from "@apiward/engine";
import { validateTier3Definition } from "@apiward/engine";

// Source checkouts run child.ts (type stripping); the published package ships child.js.
const CHILD = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "./child.ts" : "./child.js", import.meta.url));

export interface SandboxOptions {
  /** Rule module files (file:// URIs or paths). Only these (and the sandbox script) are readable. */
  readonly modules: readonly string[];
  /** Per-request time limit; the process is killed and every pending rule reported as crashed. Default 30 s. */
  readonly timeoutMs?: number;
  /** Heap limit for the sandbox process. Default 512 MB. */
  readonly maxMemoryMb?: number;
}

/**
 * Tier 3 runner for Node (architecture §7). Rule modules run in a separate
 * process under Node's permission model: read access to the rule files only,
 * no writes, network, child processes, workers, WASI or native addons.
 *
 * A child process, not a worker thread: the permission model is process-wide,
 * so a worker would share the CLI's own (unrestricted) permissions.
 */
/**
 * Why this Node can't isolate rule code, or undefined if it can. The permission
 * model only covers the network from Node 25 (--allow-net), and odd releases are short-lived, so we ask for Node 26; on Node 24 a rule
 * could make network requests, so Tier 3 rules refuse to run there.
 */
export function sandboxUnsupported(): string | undefined {
  const flags = process.allowedNodeEnvironmentFlags;
  if (!flags.has("--permission")) return `Node ${process.versions.node} has no permission model`;
  if (!flags.has("--allow-net")) return `Node ${process.versions.node} can't block network access from rule code (needs Node 26 or later)`;
  return undefined;
}

let listener: (pid: number, runs: boolean) => void = () => {};

/** Tells about each process that starts or ends. In a worker thread, another one has to end them if the worker is stopped. */
export function onProcess(tell: (pid: number, runs: boolean) => void): void {
  listener = tell;
}

export function createSandbox(options: SandboxOptions): Tier3Runner {
  const unsupported = sandboxUnsupported();
  if (unsupported !== undefined) throw new Error(`TypeScript/JavaScript rules can't run safely: ${unsupported}`);
  const files = options.modules.map((m) => (m.startsWith("file:") ? fileURLToPath(m) : m));
  const uris = files.map((f) => pathToFileURL(f).href);
  const timeoutMs = options.timeoutMs ?? 30_000;
  let child: ChildProcess | undefined;
  let ready: Promise<void> | undefined;
  let nextId = 1;
  const waiting = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  const start = (): Promise<void> => {
    if (ready) return ready;
    const execArgv = [
      "--permission",
      `--allow-fs-read=${CHILD}`,
      ...files.map((f) => `--allow-fs-read=${f}`),
      `--max-old-space-size=${options.maxMemoryMb ?? 512}`,
      "--disable-warning=ExperimentalWarning",
    ];
    const proc = fork(CHILD, [], { execArgv, stdio: ["ignore", "inherit", "inherit", "ipc"], serialization: "advanced" });
    child = proc;
    const { pid } = proc;
    if (pid !== undefined) {
      listener(pid, true);
      proc.on("exit", () => listener(pid, false));
    }
    ready = new Promise<void>((resolve, reject) => {
      const onExit = (code: number | null, signal: string | null) => {
        const err = new Error(`the rule sandbox stopped (${signal ?? `exit code ${code}`})`);
        reject(err);
        for (const w of waiting.values()) w.reject(err);
        waiting.clear();
        child = undefined;
        ready = undefined;
      };
      proc.on("exit", onExit);
      proc.on("error", (e) => onExit(null, e.message));
      proc.on("message", (msg: { ready?: boolean; id?: number; ok?: boolean; result?: unknown; error?: string }) => {
        if (msg.ready) return resolve();
        const w = msg.id === undefined ? undefined : waiting.get(msg.id);
        if (w === undefined) return;
        waiting.delete(msg.id!);
        if (msg.ok) w.resolve(msg.result);
        else w.reject(new Error(msg.error ?? "sandbox error"));
      });
    });
    return ready;
  };

  const request = async <T,>(op: string, payload: Record<string, unknown>): Promise<T> => {
    await start();
    const id = nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        waiting.delete(id);
        child?.kill("SIGKILL");
        reject(new Error(`timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      waiting.set(id, {
        resolve: (v) => (clearTimeout(timer), resolve(v as T)),
        reject: (e) => (clearTimeout(timer), reject(e)),
      });
      child!.send({ id, op, ...payload });
    });
  };

  return {
    async describe(modules) {
      const wanted = modules.length > 0 ? modules.map((m) => (m.startsWith("file:") ? m : pathToFileURL(m).href)) : uris;
      const unknown = wanted.filter((m) => !uris.includes(m));
      const res = await request<{ modules: Tier3Module[]; errors: { module: string; message: string }[] }>("describe", {
        modules: wanted.filter((m) => uris.includes(m)),
      });
      const errors = [...res.errors, ...unknown.map((module) => ({ module, message: "not one of the sandbox's rule modules" }))];
      const valid: Tier3Module[] = [];
      for (const m of res.modules) {
        const problem = validateTier3Definition(m.definition);
        if (problem === undefined) valid.push(m);
        else errors.push({ module: m.module, message: problem });
      }
      return { modules: valid, errors };
    },
    async run(job: Tier3Job): Promise<Tier3RunResult> {
      try {
        return await request<Tier3RunResult>("run", { job });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const rules = [...new Set(job.targets.map((t) => t.rule))];
        return { findings: [], crashes: rules.map((rule) => ({ rule, message })) };
      }
    },
    async close() {
      const c = child;
      child = undefined;
      ready = undefined;
      if (c && c.exitCode === null) {
        c.disconnect?.();
        c.kill();
      }
    },
  };
}
