import { PACK_FILE, type Host, type ProjectConfig } from "@apiward/engine";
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
  // The lock file has a checksum of each npm pack, which was compared with node_modules already
  const pinned = (view: View, uri: string) => view.packs.some((p) => p.npm && uri.startsWith(p.folder));
  const rules = views.flatMap((v) => [...v.packs.map((p) => `${p.folder}${PACK_FILE}`), ...v.run.packFiles, ...v.run.modules.map((m) => m.module)].filter((uri) => !pinned(v, uri)));
  if (!(await allSame([config.uri, config.waivers, `${config.root}${LOCK_FILE}`, ...rules]))) return everything;

  const affected = new Set<string>();
  for (const spec of views.flatMap((v) => v.run.apis)) {
    const api = config.apis.find((a) => a.id === spec.id);
    const uses = new Set([...(api !== undefined ? [api.baseline] : []), ...(spec.companions ?? [])]);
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

/** Undefined when there is no such file. */
async function textOf(from: Host, uri: string): Promise<string | undefined> {
  try {
    return await from.readText(uri);
  } catch {
    return undefined;
  }
}
