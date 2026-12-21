import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { Socket } from "node:net";

interface Request {
  readonly resolve: (text: string | undefined) => void;
  readonly reject: (err: Error) => void;
}

const IDLE_MS = 2000;

/**
 * Reads files of a revision through one `git cat-file --batch`. A process per file takes longer than the
 * comparison itself when an API is split into hundreds of files. It doesn't keep Node running, and ends when unused.
 */
export class GitFiles {
  private readonly cwd: string;
  private child: ChildProcessWithoutNullStreams | undefined;
  private waiting: Request[] = [];
  private chunks: Buffer[] = [];
  private length = 0;
  /** Bytes needed before the next answer can be read, or undefined when its first line hasn't been read yet. */
  private need: number | undefined;
  private idle: NodeJS.Timeout | undefined;

  constructor(cwd: string) {
    this.cwd = cwd;
  }

  /** The text of `rev:path`, undefined if it isn't a file there. Rejects if git can't be used like this. */
  read(object: string): Promise<string | undefined> {
    if (/[\r\n]/.test(object)) return Promise.reject(new Error("a line break in the name"));
    return new Promise((resolve, reject) => {
      const child = this.start();
      this.waiting.push({ resolve, reject });
      clearTimeout(this.idle);
      this.keepAlive(child, true);
      child.stdin.write(`${object}\n`);
    });
  }

  /** Ends git now, instead of after a while without reads. Windows can't delete a folder that it still works in. */
  close(): void {
    clearTimeout(this.idle);
    const child = this.child;
    this.child = undefined;
    child?.stdin.end();
  }

  private start(): ChildProcessWithoutNullStreams {
    if (this.child !== undefined) return this.child;
    const child = spawn("git", ["cat-file", "--batch"], { cwd: this.cwd, stdio: "pipe" });
    this.child = child;
    const failed = () => {
      if (this.child !== child) return;
      this.child = undefined;
      const waiting = this.waiting;
      this.waiting = [];
      this.chunks = [];
      this.length = 0;
      this.need = undefined;
      for (const r of waiting) r.reject(new Error("git stopped"));
    };
    child.on("error", failed);
    child.on("close", failed);
    child.stdin.on("error", failed);
    child.stderr.resume();
    child.stdout.on("data", (chunk: Buffer) => {
      if (this.child !== child) return;
      this.chunks.push(chunk);
      this.length += chunk.length;
      this.answer(child);
    });
    return child;
  }

  private answer(child: ChildProcessWithoutNullStreams): void {
    while (this.waiting.length > 0) {
      if (this.need !== undefined && this.length < this.need) return;
      let data = this.chunks.length === 1 ? (this.chunks[0] as Buffer) : Buffer.concat(this.chunks);
      this.chunks = [data];
      const line = data.indexOf(10);
      if (line === -1) return;
      // "<id> <type> <size>", or "<name> missing"
      const m = / (blob|tree|commit|tag) (\d+)$/.exec(data.toString("utf8", 0, line));
      const end = m === null ? line + 1 : line + 1 + Number(m[2]) + 1;
      if (data.length < end) {
        this.need = end;
        return;
      }
      const text = m?.[1] === "blob" ? data.toString("utf8", line + 1, end - 1) : undefined;
      data = data.subarray(end);
      this.chunks = data.length > 0 ? [data] : [];
      this.length = data.length;
      this.need = undefined;
      this.waiting.shift()?.resolve(text);
    }
    this.keepAlive(child, false);
    this.idle = setTimeout(() => {
      if (this.child === child) this.child = undefined;
      child.stdin.end();
    }, IDLE_MS);
    this.idle.unref();
  }

  private keepAlive(child: ChildProcessWithoutNullStreams, on: boolean): void {
    for (const x of [child, child.stdin, child.stdout, child.stderr] as unknown as Socket[]) {
      if (on) x.ref();
      else x.unref();
    }
  }
}
