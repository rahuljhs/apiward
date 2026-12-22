/**
 * The rules of the service at one moment, as plain data. Workers get this copy and never
 * read the folder, so a file that is broken later can't affect them.
 */
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Host, ProjectConfig } from "@apiward/engine";
import type { PackSet } from "../packs.ts";
import { LOCK_FILE } from "../packs.ts";
import { prepareProject, readConfig } from "../project.ts";
import { host, loadPacks, packs, packsOf } from "../runner.ts";
import type { Inputs } from "../watch.ts";

export interface Snapshot {
  /** Changes when a rule, waiver or baseline does. The same files give the same one on every machine. */
  readonly revision: string;
  readonly loadedAt: string;
  readonly timeoutMs: number;
  readonly context: string;
  readonly config?: ProjectConfig;
  /** The project's own rules first, then each rule set. */
  readonly views: readonly { readonly config: ProjectConfig; readonly packSet: PackSet }[];
  /** Waivers and baselines, by URI. */
  readonly files: ReadonlyMap<string, string>;
  /** Copies of the TypeScript and JavaScript rules, by the URI of the original. */
  readonly modules: ReadonlyMap<string, string>;
}

/** Throws ConfigProblem if the rules have a mistake. `inputs` gets every file that was used. */
export async function takeSnapshot(options: { readonly config?: string; readonly context?: string; readonly timeoutMs: number; readonly temp: string }, inputs: Inputs): Promise<Snapshot> {
  const { timeoutMs } = options;
  const hash = createHash("sha256");
  const finish = () => ({ revision: hash.digest("hex").slice(0, 12), loadedAt: new Date().toISOString(), timeoutMs });
  if (options.config === undefined) return { ...finish(), context: options.context ?? "dev", views: [], files: new Map(), modules: new Map() };

  inputs.addFile(pathToFileURL(options.config).href);
  const read = await readConfig(options.config, { settingsOnly: true });
  // The service checks what it is sent, not the project's own APIs. Their rules, baselines and waivers count.
  const config: ProjectConfig = { ...read, apis: read.apis.map(({ entry: _entry, files: _files, kong: _kong, ...api }) => api) };
  for (const uri of [config.waivers, `${config.root}${LOCK_FILE}`, ...config.apis.map((a) => a.baseline)]) inputs.addFile(uri);
  const views = await loadPacks(config, { readOnly: true });
  const layers = [...new Map(views.flatMap((v) => v.packSet.layers).map((l) => [l.uri, l])).values()];
  for (const p of packsOf(views).packs) if (p.source === "local") inputs.addFolder(p.dir); // its rule files are found with a pattern
  for (const l of layers) inputs.addFile(l.uri);
  const more = new Map<string, string>();
  for (const uri of views.flatMap((v) => v.packSet.files)) {
    inputs.addFile(uri);
    if (!more.has(uri)) more.set(uri, await host.readText(uri));
  }

  const files = new Map<string, string>();
  const recording: Host = {
    async readText(uri) {
      const text = await host.readText(uri);
      files.set(uri, text);
      return text;
    },
  };
  const sources = new Map<string, string>();
  for (const view of views) {
    const run = await prepareProject(view.config, recording, [], packs.map((p) => p.id), view.packSet);
    for (const { module } of run.modules) {
      inputs.addFile(module);
      if (!sources.has(module)) sources.set(module, await host.readText(module));
    }
  }

  const context = options.context ?? config.context;
  const used = [[config.uri, config.doc.text], ...layers.map((l) => [l.uri, l.doc.text]), ...files, ...more, ...sources] as [string, string][];
  hash.update(context);
  for (const [uri, text] of used.map(([u, t]) => [u.startsWith(config.root) ? u.slice(config.root.length) : u.replace(/^.*\/node_modules\//, ""), t]).sort()) hash.update(`\0${uri}\0${text}`);
  const done = finish();
  const modules = new Map<string, string>();
  for (const [uri, text] of sources) {
    const path = join(options.temp, done.revision, `${modules.size}-${basename(fileURLToPath(uri))}`);
    mkdirSync(join(options.temp, done.revision), { recursive: true });
    writeFileSync(path, text);
    modules.set(uri, pathToFileURL(path).href);
  }
  return { ...done, context, config, views, files, modules };
}
