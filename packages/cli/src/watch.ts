import { readdirSync, statSync } from "node:fs";
import { join, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { Host } from "@apiward/engine";
import { IGNORED_DIRS } from "./project.ts";

/**
 * `check --watch`: run again when a file that the last run used changes.
 *
 * It compares timestamps instead of using `fs.watch`, whose events differ between systems,
 * don't arrive in containers and on network drives, and stop when an editor replaces the file.
 */

const POLL_MS = 250;
/** Saving several files, or one in pieces, should give one run. */
const SETTLE_MS = 60;

/** The files a run depends on, each as it was when the run used it. A file that doesn't exist counts too. */
export class Inputs {
  private readonly files = new Map<string, string>();
  private readonly folders = new Map<string, string>();
  /** What is skipped in each folder. */
  private readonly ignored = new Map<string, ReadonlySet<string>>();

  addFile(uri: string): void {
    if (!uri.startsWith("file:")) return;
    const path = fileURLToPath(uri);
    if (!this.files.has(path)) this.files.set(path, signature(path));
  }

  /** New and removed files count in this folder and those inside it: an API's `files:` pattern can match them. */
  addFolder(path: string, ignored: ReadonlySet<string> = IGNORED_DIRS): void {
    const before = this.ignored.get(path);
    // Another pattern can look into more of the folders
    const both = before === undefined ? ignored : new Set([...before].filter((dir) => ignored.has(dir)));
    if (before !== undefined && both.size === before.size) return;
    this.ignored.set(path, both);
    const entries = list(path, both);
    this.folders.set(path, entries.join("\n"));
    for (const e of entries) if (e.endsWith(sep)) this.addFolder(join(path, e), both);
  }

  /** The host, noting every file it is asked for. */
  noting(host: Host): Host {
    return {
      readText: (uri) => {
        this.addFile(uri); // before it is read, so that a later change is never missed
        return host.readText(uri);
      },
    };
  }

  /** Also watch what another run used. */
  include(other: Inputs): void {
    for (const [k, v] of other.files) if (!this.files.has(k)) this.files.set(k, v);
    for (const [k, v] of other.folders) {
      if (this.folders.has(k)) continue;
      this.folders.set(k, v);
      this.ignored.set(k, other.ignored.get(k) ?? IGNORED_DIRS);
    }
  }

  /** The same files and folders as they are now. */
  now(): Inputs {
    const out = new Inputs();
    for (const path of this.files.keys()) out.files.set(path, signature(path));
    for (const path of this.folders.keys()) {
      const ignored = this.ignored.get(path) ?? IGNORED_DIRS;
      out.ignored.set(path, ignored);
      out.folders.set(path, list(path, ignored).join("\n"));
    }
    return out;
  }

  /** Paths that differ from `other`. */
  changed(other: Inputs): string[] {
    return [
      ...[...this.files].filter(([k, v]) => other.files.get(k) !== v).map(([k]) => k),
      ...[...this.folders].filter(([k, v]) => other.folders.get(k) !== v).map(([k]) => k),
    ].sort();
  }

  get size(): number {
    return [...this.files.values()].filter((s) => s !== "").length;
  }
}

function signature(path: string): string {
  const s = statSync(path, { throwIfNoEntry: false });
  return s === undefined ? "" : `${s.mtimeMs}:${s.size}:${s.ino}`;
}

/** Folders end with a separator. */
function list(path: string, ignored: ReadonlySet<string>): string[] {
  try {
    return readdirSync(path, { withFileTypes: true })
      .filter((e) => !ignored.has(e.name) && !/^\.|~$/.test(e.name)) // editors keep swap and backup files next to the original
      .map((e) => (e.isDirectory() ? e.name + sep : e.name))
      .sort();
  } catch {
    return [];
  }
}

/** Wait for a change; gives the paths that changed. */
export async function nextChange(inputs: Inputs, signal?: AbortSignal): Promise<string[]> {
  for (;;) {
    const start = performance.now();
    let current = inputs.now();
    const took = performance.now() - start;
    if (inputs.changed(current).length > 0) {
      for (;;) {
        await sleep(SETTLE_MS, undefined, { signal });
        const later = current.now();
        if (current.changed(later).length === 0) break;
        current = later;
      }
      const changed = inputs.changed(current);
      if (changed.length > 0) return changed;
    }
    // Thousands of files: look less often rather than keep a processor busy
    await sleep(Math.max(POLL_MS, took * 20), undefined, { signal });
  }
}
