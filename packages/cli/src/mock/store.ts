/** Uploaded descriptions, each in a file of its own. */
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { open, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Loaded } from "./child.ts";

export interface Stored extends Loaded {
  readonly name: string;
  /** When it was uploaded last, such as "2026-12-22T10:00:00.000Z". */
  readonly updated: string;
}

const NAME = /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/;
export const isName = (name: string): boolean => NAME.test(name);

const TEMP = /^\.apiward-[\da-f-]{36}\.tmp$/;
const DAY = 24 * 60 * 60 * 1000;

export class Store {
  private readonly folder: string;
  private readonly days: number;
  private readonly all = new Map<string, Stored>();

  constructor(folder: string, days: number, warn: (text: string) => void) {
    this.folder = folder;
    this.days = days;
    mkdirSync(folder, { recursive: true });
    for (const file of readdirSync(folder)) {
      if (TEMP.test(file)) {
        // An upload that was cut off
        try {
          rmSync(join(folder, file));
        } catch (err) {
          warn(`${file} can't be deleted: ${err instanceof Error ? err.message : String(err)}`);
        }
        continue;
      }
      const name = /^mock-(.+)\.json$/.exec(file)?.[1];
      if (name === undefined || !isName(name)) continue; // not ours
      try {
        const { text, ...stored } = JSON.parse(readFileSync(join(folder, file), "utf8")) as Stored & { text: unknown };
        if (typeof text !== "string" || stored.name !== name || Number.isNaN(Date.parse(stored.updated)) || !Array.isArray(stored.bases)) throw new Error("it isn't an uploaded mock");
        this.all.set(name, stored);
      } catch (err) {
        warn(`${file} is left out: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  get size(): number {
    return this.all.size;
  }

  list(): Stored[] {
    return [...this.all.values()].sort((a, b) => (a.name < b.name ? -1 : 1));
  }

  get(name: string): Stored | undefined {
    return this.all.get(name);
  }

  expires(stored: Stored): Date {
    return new Date(Date.parse(stored.updated) + this.days * DAY);
  }

  expired(): Stored[] {
    const now = Date.now();
    return this.list().filter((s) => this.expires(s).getTime() <= now);
  }

  async text(name: string): Promise<string> {
    return (JSON.parse(await readFile(this.file(name), "utf8")) as { text: string }).text;
  }

  async put(name: string, text: string, loaded: Loaded): Promise<Stored> {
    const stored: Stored = { name, updated: new Date().toISOString(), ...loaded };
    // Complete or not at all, also when the computer stops in between
    const temp = join(this.folder, `.apiward-${randomUUID()}.tmp`);
    try {
      const file = await open(temp, "wx", 0o600);
      try {
        await file.writeFile(JSON.stringify({ ...stored, text }));
        await file.sync(); // or the new name could be on the disk before the text is
      } finally {
        await file.close();
      }
      await rename(temp, this.file(name));
    } catch (err) {
      await rm(temp, { force: true });
      throw err;
    }
    this.all.set(name, stored);
    return stored;
  }

  async remove(name: string): Promise<void> {
    await rm(this.file(name), { force: true });
    this.all.delete(name);
  }

  /** Not only the name: Windows has names that no file can have, such as "con". */
  private file(name: string): string {
    return join(this.folder, `mock-${name}.json`);
  }
}
