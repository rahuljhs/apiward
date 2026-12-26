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

  addFile(uri: string): void {
    if (!uri.startsWith("file:")) return;
    const path = fileURLToPath(uri);
    if (!this.files.has(path)) this.files.set(path, signature(path));
  }

  /** New and removed files count in this folder and those inside it: an API's `files:` pattern can match them. */
  addFolder(path: string): void {
    if (this.folders.has(path)) return;
    const entries = list(path);
    this.folders.set(path, entries.join("\n"));
    for (const e of entries) if (e.endsWith(sep)) this.addFolder(join(path, e));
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
    for (const [k, v] of other.folders) if (!this.folders.has(k)) this.folders.set(k, v);
  }

  /** The same files and folders as they are now. */
  now(): Inputs {
    const out = new Inputs();
    for (const path of this.files.keys()) out.files.set(path, signature(path));
    for (const path of this.folders.keys()) out.folders.set(path, list(path).join("\n"));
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
    return [...this.files.values()].filter((s) => s.includes(":")).length;
  }
}

function signature(path: string): string {
  try {
    const s = statSync(path, { throwIfNoEntry: false });
    return s === undefined ? "" : `${s.mtimeMs}:${s.size}:${s.ino}`;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code ?? "unreadable"; // such as a network drive that is away: it can come back
  }
}

/** Folders end with a separator. */
function list(path: string): string[] {
  try {
    return readdirSync(path, { withFileTypes: true })
      .filter((e) => !IGNORED_DIRS.has(e.name) && !/^\.|~$/.test(e.name)) // editors keep swap and backup files next to the original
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
