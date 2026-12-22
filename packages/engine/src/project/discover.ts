import type { FormatPack } from "../format.ts";
import type { Host } from "../host.ts";

/** Finding the APIs in a set of files (FR-IN-10): for `apiward init`, and for files dropped into the playground. */

export interface DiscoveredApi {
  readonly id: string;
  readonly format: string;
  readonly version?: string;
  /** Path of the entry file, relative with "/" separators… */
  readonly entry?: string;
  /** …or the files together, for formats whose APIs are a set of files. */
  readonly files?: readonly string[];
}

export interface LeftOut {
  readonly reason: "older version" | "test file" | "template";
  readonly paths: readonly string[];
}

export interface Discovery {
  readonly apis: readonly DiscoveredApi[];
  readonly leftOut: readonly LeftOut[];
}

export interface DiscoverOptions {
  readonly packs: readonly FormatPack[];
  readonly host: Host;
  readonly uriOf: (path: string) => string;
  /** Name of the project: for an API whose path says nothing about it, such as `docs/openapi.json`. */
  readonly project?: string;
  /** Keep older versions, test files and templates. */
  readonly keepAll?: boolean;
}

const MAX_TEXT = 64 * 1024 * 1024;

interface Candidate {
  readonly path: string;
  readonly uri: string;
  readonly pack: FormatPack;
  readonly text: string;
}

export async function discoverApis(paths: readonly string[], options: DiscoverOptions): Promise<Discovery> {
  const { packs, host, uriOf } = options;
  const candidates: Candidate[] = [];
  const sets = new Map<FormatPack, Candidate[]>();
  for (const path of [...paths].sort()) {
    const uri = uriOf(path);
    let text: string;
    try {
      text = await host.readText(uri);
    } catch {
      continue;
    }
    if (text.length > MAX_TEXT) continue;
    const pack = packs.find((p) => p.detect(uri, text) > 0.5);
    if (pack === undefined) continue;
    const c = { path, uri, pack, text };
    if (pack.assembleFiles === undefined) candidates.push(c);
    else if (pack.fileRole?.(text) !== "other") sets.set(pack, [...(sets.get(pack) ?? []), c]);
  }

  // Files that another description refers to are parts of it
  const referenced = new Set<string>();
  const versions = new Map<string, string | undefined>();
  for (const c of candidates) {
    const graph = await c.pack.assemble(c.uri, host);
    versions.set(c.uri, c.pack.version(graph));
    for (const uri of graph.documents.keys()) if (uri !== c.uri) referenced.add(uri);
  }
  let roots = candidates.filter((c) => !referenced.has(c.uri));
  const leftOut: LeftOut[] = [];
  const leaveOut = (reason: LeftOut["reason"], drop: ReadonlySet<string>) => {
    const total = roots.length + [...sets.values()].reduce((n, s) => n + s.length, 0);
    // Nothing else here: then these are what the user wants to check
    if (drop.size === 0 || drop.size === total) return;
    roots = roots.filter((c) => !drop.has(c.path));
    for (const [pack, files] of sets) sets.set(pack, files.filter((c) => !drop.has(c.path)));
    leftOut.push({ reason, paths: [...drop].sort() });
  };
  if (options.keepAll !== true) {
    const all = [...roots, ...[...sets.values()].flat()];
    leaveOut("test file", new Set(all.filter((c) => isTestFile(c.path)).map((c) => c.path)));
    leaveOut("template", new Set(roots.filter((c) => isTemplate(c)).map((c) => c.path)));
    leaveOut("older version", olderVersions(roots.map((c) => c.path)));
  }

  const apis: DiscoveredApi[] = [];
  const ids = new Set<string>();
  const unique = (base: string): string => {
    let id = base;
    for (let n = 2; ids.has(id); n++) id = `${base}-${n}`;
    ids.add(id);
    return id;
  };
  for (const c of roots) {
    const version = versions.get(c.uri);
    apis.push({ id: unique(apiIdFor(c.path, options.project)), entry: c.path, format: c.pack.id, ...(version !== undefined ? { version } : {}) });
  }
  for (const [pack, files] of sets) {
    for (const group of fileSets(files)) {
      const only = group.length === 1 ? group[0] : undefined;
      const id = only !== undefined ? apiIdFor(only, options.project) : apiIdFor(`${commonDir(group)}${pack.id}`, options.project);
      apis.push({ id: unique(id), files: group, format: pack.id });
    }
  }
  return { apis, leftOut };
}

/**
 * Which files form an API together. A file that defines the entry point (GraphQL: the query type) starts an
 * API; with several of them, the files in and below its folder belong to it.
 */
function fileSets(files: readonly Candidate[]): string[][] {
  if (files.length === 0) return [];
  const roots = files.filter((c) => c.pack.fileRole?.(c.text) === "root");
  if (roots.length < 2) return [files.map((c) => c.path)];
  const groups = new Map<string, string[]>(roots.map((c) => [c.path, [c.path]]));
  const shared = new Set(roots.map((c) => dirOf(c.path)).filter((d, i, all) => all.indexOf(d) !== i));
  for (const c of files) {
    if (roots.includes(c)) continue;
    const owner = roots
      .filter((r) => c.path.startsWith(dirOf(r.path)) && !shared.has(dirOf(r.path)))
      .sort((x, y) => dirOf(y.path).length - dirOf(x.path).length)[0];
    groups.get(owner?.path ?? "")?.push(c.path);
  }
  return [...groups.values()].map((g) => g.sort());
}

function dirOf(path: string): string {
  return path.slice(0, path.lastIndexOf("/") + 1);
}

function commonDir(paths: readonly string[]): string {
  let dir = dirOf(paths[0] ?? "");
  while (dir !== "" && !paths.every((p) => p.startsWith(dir))) dir = dirOf(dir.slice(0, -1));
  return dir;
}

function isTestFile(path: string): boolean {
  return path.split("/").slice(0, -1).some((dir) => /^(?:tests?|testdata|testing|test[-_]data|__tests__|fixtures?|__fixtures__|__mocks__|e2e|specs?[-_]fixtures)$/i.test(dir));
}

/** A description that a template engine still has to fill in. */
function isTemplate(c: { readonly path: string; readonly text: string }): boolean {
  return /\.(?:ytt|tmpl|tpl|template|j2)\.(?:ya?ml|json)$/i.test(c.path) || /^#@ /.test(c.text);
}

const FULL_VERSION = /^v?(\d+)\.(\d+)(?:\.(\d+))?(?:[-.](?:rc|alpha|beta|x).*)?$/i;
const CURRENT = /^(?:main|master|latest|current|next|dev|edge|nightly|unreleased)$/i;

/**
 * Copies kept of each release, such as `docs/v1.24.yaml … docs/v1.51.yaml`: only the current one is still
 * worked on. Major versions (`v1`, `v2`) often all are, so the newest of each stays unless one is called "latest".
 */
function olderVersions(paths: readonly string[]): Set<string> {
  interface Copy {
    readonly path: string;
    readonly numbers?: readonly number[];
  }
  const groups = new Map<string, Copy[]>();
  for (const path of paths) {
    const segments = path.split("/");
    const name = segments.pop() ?? "";
    const stem = name.replace(/\.(?:json|ya?ml)$/i, "");
    segments.push(stem);
    for (let i = segments.length - 1; i >= 0; i--) {
      const m = FULL_VERSION.exec(segments[i] ?? "");
      if (m === null && !CURRENT.test(segments[i] ?? "")) continue;
      const key = [...segments.slice(0, i), "*", ...segments.slice(i + 1), name.slice(stem.length)].join("/");
      groups.set(key, [...(groups.get(key) ?? []), { path, ...(m !== null ? { numbers: [1, 2, 3].map((n) => Number(m[n] ?? 0)) } : {}) }]);
      break;
    }
  }
  const older = new Set<string>();
  for (const copies of groups.values()) {
    const numbered = copies.flatMap((c) => (c.numbers === undefined ? [] : [{ path: c.path, numbers: c.numbers }]));
    if (numbered.length < 3) continue;
    if (numbered.length < copies.length) {
      for (const c of numbered) older.add(c.path);
      continue;
    }
    for (const major of new Set(numbered.map((c) => c.numbers[0]))) {
      const same = numbered.filter((c) => c.numbers[0] === major).sort((x, y) => (y.numbers[1] ?? 0) - (x.numbers[1] ?? 0) || (y.numbers[2] ?? 0) - (x.numbers[2] ?? 0));
      if (same.length >= 3) for (const c of same.slice(1)) older.add(c.path);
    }
  }
  return older;
}

/** Words that say "this is an API description" or where files are kept, but not which API. */
const GENERIC = "open-?api|swagger|apis?|specs?|specifications?|schemas?|graphql|index|main|docs?|references?|api-?references?|redoc|contracts?|src|resources?|assets|public|static|web|www|apps?|packages?|contrib|generated|gen|bundled?|full|resolved|master|latest|current|json|ya?ml|repo|workspace|project";
const ONLY_GENERIC = new RegExp(`^(?:${GENERIC})(?:[-_.](?:${GENERIC}))*$`, "i");
const GENERIC_START = new RegExp(`^(?:open-?api|swagger)[-_.]`, "i");
const GENERIC_END = new RegExp(`[-_.](?:open-?api|swagger|specs?|api|full|bundled?|resolved)$`, "i");
const VERSION = /^v\d+/i;

/** A name for an API from its path: specs/orders/v2/openapi.yaml → orders-v2; api/petstore.json → petstore. */
export function apiIdFor(path: string, project?: string): string {
  const dirs = path.split(/[\\/]/);
  const file = (dirs.pop() ?? "api").replace(/\.(?:json|ya?ml|graphqls?|gql)$/i, "");
  let name = file;
  for (let before = ""; before !== name; ) {
    before = name;
    if (!ONLY_GENERIC.test(name)) name = name.replace(GENERIC_START, "").replace(GENERIC_END, "");
  }
  const says = (word: string) => word !== "" && !ONLY_GENERIC.test(word) && !VERSION.test(word);
  const version = [name, ...[...dirs].reverse()].find((d) => VERSION.test(d));
  const folder = dirs.filter(says).at(-1);
  const words = says(name) ? [...(folder !== undefined && folder !== name && says(dirs.at(-1) ?? "") ? [folder] : []), name] : [folder ?? (project !== undefined && says(project) ? project : undefined) ?? (version === undefined ? file : undefined)];
  if (version !== undefined) words.push(version);
  const id = words
    .filter((w) => w !== undefined)
    .join("-")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-");
  let [from, to] = [0, id.length];
  while (from < to && (id[from] === "-" || id[from] === ".")) from++;
  while (to > from && (id[to - 1] === "-" || id[to - 1] === ".")) to--;
  return id.slice(from, to) || "api";
}
