import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { CONFIG_FILES, type Host, type ProjectConfig } from "@apiward/engine";
import { loadGraph, pickPack, type GitRevisionHost } from "./diff.ts";
import { LOCK_FILE } from "./packs.ts";
import { host, packs, type View } from "./runner.ts";

/**
 * `check --base`: the APIs that can have another result than at a revision. An API is left out only when
 * everything it is checked with is the same there: its files, its baseline, the config, waivers and rules.
 * Whatever can't be compared, such as a file that git doesn't know, counts as changed.
 */
export async function affectedApis(views: readonly View[], config: ProjectConfig, base: GitRevisionHost): Promise<Set<string>> {
  const known = new Map<string, Promise<boolean>>(); // APIs can share files
  const same = (uri: string): Promise<boolean> => {
    let answer = known.get(uri);
    if (answer === undefined) known.set(uri, (answer = Promise.all([textOf(host, uri), textOf(base, uri)]).then(([now, then]) => now === then)));
    return answer;
  };
  const allSame = async (uris: Iterable<string>) => (await Promise.all([...uris].map(same))).every(Boolean);

  const everything = new Set(views.flatMap((v) => v.run.apis.map((a) => a.id)));
  const all = views.flatMap((v) => v.packs);
  const uris = (files: readonly string[]) => files.map((f) => pathToFileURL(f).href);
  // The lock file has the checksum of these, which was compared with node_modules already
  const pinned = new Set(all.flatMap((p) => (p.source === "npm" ? uris(p.hashed) : [])));
  const rules = new Set([...all.flatMap((p) => uris(p.hashed)), ...views.flatMap((v) => [...v.run.packFiles, ...v.run.modules.map((m) => m.module)])]);
  // A rule file that is gone can have turned a rule off
  const removed = all.some((p) => p.source === "local" && p.manifest.ruleFiles.length > 0 && base.listFiles(`${pathToFileURL(p.dir).href}/`, p.manifest.ruleFiles, true).some((uri) => !rules.has(uri)));
  if (removed || !(await allSame([...configsBefore(config), config.waivers, `${config.root}${LOCK_FILE}`, ...[...rules].filter((uri) => !pinned.has(uri))]))) return everything;

  const affected = new Set<string>();
  for (const spec of views.flatMap((v) => v.run.apis)) {
    const api = config.apis.find((a) => a.id === spec.id);
    const uses = new Set(api !== undefined ? [api.baseline] : []);
    let missing = false;
    const noting: Host = {
      readText: async (uri) => {
        uses.add(uri);
        try {
          return await host.readText(uri);
        } catch (err) {
          missing = true; // the check says what is wrong
          throw err;
        }
      },
    };
    const unchanged = async () => {
      if (spec.entry === undefined && !spec.files?.length) return false;
      for (const uri of spec.companions ?? []) await noting.readText(uri);
      if (api?.files !== undefined && JSON.stringify(base.listFiles(config.root, api.files)) !== JSON.stringify([...(spec.files ?? [])].sort())) return false;
      const pack = await pickPack(packs, noting, spec.format, spec.entry ?? spec.files?.[0]);
      if (pack === undefined) return false;
      await loadGraph(pack, noting, spec.entry, spec.files);
      return !missing && (await allSame(uses));
    };
    if (!(await unchanged().catch(() => false))) affected.add(spec.id);
  }
  return affected;
}

/** The config in use, and those that would be used instead if they existed: one of them may have, at the base. */
function configsBefore(config: ProjectConfig): string[] {
  const out: string[] = [];
  for (let dir = process.cwd(); ; dir = dirname(dir)) {
    for (const name of CONFIG_FILES) {
      const uri = pathToFileURL(join(dir, name)).href;
      out.push(uri);
      if (uri === config.uri) return out;
    }
    if (dirname(dir) === dir) return [config.uri]; // named with --config
  }
}

/** Undefined when there is no such file. Git can write line ends in another way than it stores them, and they mean the same. */
async function textOf(from: Host, uri: string): Promise<string | undefined> {
  try {
    return (await from.readText(uri)).replace(/^\uFEFF/, "").replaceAll("\r\n", "\n");
  } catch {
    return undefined;
  }
}
