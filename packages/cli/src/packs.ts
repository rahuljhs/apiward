import { createHash } from "node:crypto";
import { existsSync, glob, readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { loadPackManifest, PACK_FILE, parseNpmRef, parseYaml, satisfies, toValue, viewPointer, type ConfigError, type Document, type PackManifest, type ProjectConfig } from "@apiward/engine";
import { hasApiwardRules, namespaceOf, openapiPack, RulesetError, useRuleset, type RulesetInUse } from "@apiward/format-openapi";
import { readFile, rulesetFiles } from "./spectral.ts";

const globAsync = promisify(glob) as (pattern: string | string[], options: { cwd: string }) => Promise<string[]>;

/** One layer of rule definitions (a pack's map, a pack rule file, or the project config). */
export interface RuleLayer {
  readonly defs: Readonly<Record<string, unknown>>;
  readonly doc: Document;
  readonly uri: string;
  /** Where `defs` sits in `doc`, for error positions. */
  readonly pointer: readonly string[];
  /** Base for relative paths in rules (fixtures). */
  readonly baseUri: string;
}

export interface ResolvedPack {
  readonly ref: string;
  readonly manifest: PackManifest;
  readonly dir: string;
  readonly source: "local" | "npm";
  /** sha256 over the pack's files: what apiward.lock pins (D5). */
  readonly integrity: string;
  /** The files that `integrity` is of: the manifest and the rule files it names. */
  readonly hashed: readonly string[];
}

export interface PackSet {
  readonly recommended: boolean;
  /** Built-in packs that only some need: "kong" for apiward:kong. */
  readonly optional: string[];
  /** The built-in packs, "recommended" too, that the project itself extends, and not a pack from npm. */
  readonly own: string[];
  /** Dependency order: a pack's own `extends` come before it. */
  readonly packs: ResolvedPack[];
  /** Rule maps in layer order (packs first, in dependency order). */
  readonly layers: RuleLayer[];
  /** Tier 3 module files from packs (`rules: rules/*.ts`). */
  readonly modules: string[];
  /** What of a Spectral ruleset could not be used. */
  readonly notes: string[];
  /** Other files that were read: rulesets that a Spectral ruleset extends. */
  readonly files: string[];
  readonly errors: ConfigError[];
}

/** Where packs are read from: the disk, or the files of a request to the service. */
export interface PackFiles {
  readonly read: (path: string) => string | undefined;
  readonly glob: (patterns: readonly string[], dir: string) => Promise<string[]>;
  /** The folder of an installed npm package. Without it, there are none here. */
  readonly installed?: (name: string, from: string) => string | undefined;
}

const DISK: PackFiles = {
  read: readFile,
  glob: (patterns, dir) => globAsync([...patterns], { cwd: dir }),
  installed: findNodeModule,
};

/** The built-in packs besides apiward:recommended. */
export const OPTIONAL_PACKS: readonly string[] = Object.keys(openapiPack.optional ?? {});

export const LOCK_FILE = "apiward.lock";

/** Resolve `extends` (FR-RU-8, D5): apiward:recommended, local folders, npm packages. */
export async function resolvePacks(config: ProjectConfig, engineVersion: string, files: PackFiles = DISK): Promise<PackSet> {
  const set: { recommended: boolean; optional: string[]; own: string[]; packs: ResolvedPack[]; layers: RuleLayer[]; modules: string[]; notes: string[]; files: string[]; errors: ConfigError[] } = {
    recommended: false,
    optional: [],
    own: [],
    packs: [],
    layers: [],
    modules: [],
    notes: [],
    files: [],
    errors: [],
  };
  const done = new Set<string>();
  const visiting: string[] = [];
  /** Manifests from npm, and of the folders that those extend. */
  const foreign = new Set<string>();
  const configDir = fileURLToPath(config.root);

  const visit = async (ref: string, fromDir: string, citedBy: { uri: string; pointer: string }): Promise<void> => {
    const fail = (message: string) => set.errors.push({ uri: citedBy.uri, pointer: citedBy.pointer, message });
    const own = (name: string) => void (!foreign.has(citedBy.uri) && !set.own.includes(name) && set.own.push(name));
    if (ref === "apiward:recommended") {
      own("recommended");
      set.recommended = true;
      return;
    }
    if (ref.startsWith("apiward:")) {
      const name = ref.slice("apiward:".length);
      if (!OPTIONAL_PACKS.includes(name)) return void fail(`unknown built-in pack "${ref}" (available: ${["recommended", ...OPTIONAL_PACKS].map((n) => `apiward:${n}`).join(", ")})`);
      own(name);
      if (!set.optional.includes(name)) set.optional.push(name);
      return;
    }
    if (/^(github:|gitlab:|git\+|https?:)/.test(ref)) return void fail(`"${ref}": git and URL packs come after v1.0 (D5); use npm:<package>@<range> or a local path`);

    const file = /^(\.{1,2}[\\/]|\/)/.test(ref) && /\.(?:ya?ml|json)$/i.test(ref) ? resolve(fromDir, ref) : undefined;
    if (file !== undefined && basename(file) !== PACK_FILE) return spectral(file, fail);

    let dir: string;
    let source: ResolvedPack["source"];
    const npm = parseNpmRef(ref);
    if (npm !== undefined) {
      if (files.installed === undefined) return void fail(`"${ref}": packs from npm can't be tried here; start a second service with the new rules for that`);
      const found = files.installed(npm.name, fromDir);
      if (found === undefined) return void fail(`pack ${npm.name} is not installed; run: npm install --save-dev ${npm.name}`);
      const installed = (JSON.parse(files.read(join(found, "package.json")) ?? "{}") as { version?: string }).version ?? "0.0.0";
      if (!satisfies(installed, npm.range)) return void fail(`${npm.name}@${installed} is installed, but the config asks for ${npm.range}`);
      dir = found;
      source = "npm";
    } else if (/^(\.{1,2}[\\/]|\/)/.test(ref)) {
      dir = file === undefined ? resolve(fromDir, ref) : dirname(file);
      source = "local";
    } else {
      return void fail(`"${ref}" is not a pack reference; use apiward:recommended, npm:<package>@<range> or a path starting with ./`);
    }

    if (done.has(dir)) return;
    if (visiting.includes(dir)) return void fail(`packs extend each other in a cycle: ${[...visiting, dir].map((d) => relative(configDir, d) || ".").join(" → ")}`);
    const manifestPath = join(dir, PACK_FILE);
    const manifestText = files.read(manifestPath);
    if (manifestText === undefined) return void fail(`${ref}: no ${PACK_FILE} in ${relative(configDir, dir) || dir}`);
    const uri = pathToFileURL(manifestPath).href;
    const { manifest, errors } = loadPackManifest(manifestText, uri);
    if (manifest === undefined) {
      set.errors.push(...errors);
      return;
    }
    if (manifest.engine !== undefined && !satisfies(engineVersion, manifest.engine)) {
      return void fail(`${manifest.name}@${manifest.version} needs Apiward ${manifest.engine}; this is Apiward ${engineVersion}`);
    }

    if (source === "npm" || foreign.has(citedBy.uri)) foreign.add(uri);
    visiting.push(dir);
    for (let i = 0; i < manifest.extends.length; i++) {
      await visit(manifest.extends[i] as string, dir, { uri, pointer: `/extends/${i}` });
    }
    visiting.pop();

    const hashed: string[] = [manifestPath];
    if (Object.keys(manifest.rules).length > 0) {
      set.layers.push({ defs: manifest.rules, doc: manifest.doc, uri, pointer: ["rules"], baseUri: uri });
    }
    for (const rel of (await files.glob(manifest.ruleFiles, dir)).sort()) {
      const file = resolve(dir, rel);
      hashed.push(file);
      if (/\.(ya?ml|json)$/i.test(file)) {
        const fileUri = pathToFileURL(file).href;
        const parsed = parseYaml(files.read(file) ?? "", fileUri);
        const value = parsed.doc ? toValue(parsed.doc.root) : undefined;
        const defs = isRecord(value) && isRecord(value["rules"]) ? value["rules"] : isRecord(value) ? value : undefined;
        if (parsed.doc === undefined || defs === undefined) {
          set.errors.push({ uri: fileUri, pointer: "", message: parsed.diagnostics[0]?.message ?? "a rule file must be a map of rule IDs (optionally under rules:)" });
          continue;
        }
        set.layers.push({ defs, doc: parsed.doc, uri: fileUri, pointer: isRecord(value) && isRecord(value["rules"]) ? ["rules"] : [], baseUri: fileUri });
      } else if (/\.(m?[jt]s)$/i.test(file)) {
        set.modules.push(pathToFileURL(file).href);
      }
    }
    done.add(dir);
    set.packs.push({ ref, manifest, dir, source, integrity: integrity(dir, hashed, files), hashed });
  };

  /** A Spectral ruleset, used as it is. */
  const namespaces = new Map<string, string>();
  const spectral = (file: string, fail: (message: string) => void): void => {
    if (done.has(file)) return;
    done.add(file);
    const name = relative(configDir, file).split(sep).join("/");
    const namespace = namespaceOf(file);
    const other = namespaces.get(namespace);
    if (other !== undefined) return fail(`the rules of ${other} and ${name} would both be called "${namespace}/…"; rename one of the files`);
    namespaces.set(namespace, name);
    const uri = pathToFileURL(file).href;
    const from = rulesetFiles(files.read, (path) => relative(configDir, path).split(sep).join("/"));
    if (hasApiwardRules(parseYaml(from.read(uri) ?? "", uri).doc)) return fail(`${name} has Apiward rules; put it in a folder with an ${PACK_FILE}, and extend the folder`);
    let found: RulesetInUse;
    try {
      const recommendedRules = (openapiPack.recommended?.("3.1.0") ?? []).map((r) => r.meta.id);
      found = useRuleset(uri, from, { namespace, recommendedRules, recommended: config.extends.includes("apiward:recommended") });
    } catch (err) {
      if (!(err instanceof RulesetError)) throw err;
      return fail(err.message);
    }
    set.layers.push({ defs: found.defs, doc: found.doc, uri, pointer: ["rules"], baseUri: uri });
    if (found.recommended) set.recommended = true;
    set.files.push(...found.files.filter((f) => f !== uri));
    set.notes.push(...found.notes);
  };

  for (let i = 0; i < config.extends.length; i++) {
    await visit(config.extends[i] as string, configDir, { uri: config.uri, pointer: [...viewPointer(config), "extends", i].map((s) => `/${s}`).join("") });
  }
  return set;
}

/** Find node_modules/<name> from `dir` upwards, like Node's resolution. */
function findNodeModule(name: string, dir: string): string | undefined {
  let cur = dir;
  for (;;) {
    const p = join(cur, "node_modules", ...name.split("/"));
    if (existsSync(join(p, "package.json"))) return p;
    const up = dirname(cur);
    if (up === cur) return undefined;
    cur = up;
  }
}

function integrity(dir: string, files: readonly string[], from: PackFiles): string {
  const h = createHash("sha256");
  for (const f of [...files].sort()) {
    h.update(relative(dir, f).split(sep).join("/"));
    h.update("\0");
    h.update(from.read(f) ?? "");
    h.update("\0");
  }
  return `sha256-${h.digest("base64")}`;
}

// ---------------------------------------------------------------------------
// apiward.lock (D5): npm packs pinned by version and content hash

interface LockFile {
  readonly lockfileVersion: 1;
  readonly packs: Record<string, { readonly name: string; readonly version: string; readonly integrity: string }>;
}

/**
 * Check npm packs against apiward.lock. Missing lock → written (like npm).
 * A pack whose version or content changed fails until `apiward lock` is run.
 */
export async function checkLock(config: ProjectConfig, set: Pick<PackSet, "packs">, update: boolean, readOnly = false): Promise<{ errors: ConfigError[]; wrote: boolean }> {
  const npmPacks = set.packs.filter((p) => p.source === "npm");
  const path = join(fileURLToPath(config.root), LOCK_FILE);
  const uri = pathToFileURL(path).href;
  const fresh: LockFile = {
    lockfileVersion: 1,
    packs: Object.fromEntries(npmPacks.map((p) => [p.ref, { name: p.manifest.name, version: p.manifest.version, integrity: p.integrity }])),
  };
  const write = async () => writeFile(path, `${JSON.stringify(fresh, null, 2)}\n`);
  if (npmPacks.length === 0 && !existsSync(path)) return { errors: [], wrote: false };
  if (readOnly && !existsSync(path)) return { errors: [], wrote: false };
  if (update || !existsSync(path)) {
    await write();
    return { errors: [], wrote: true };
  }
  let lock: LockFile;
  try {
    lock = JSON.parse(readFileSync(path, "utf8")) as LockFile;
  } catch {
    return { errors: [{ uri, pointer: "", message: `${LOCK_FILE} is not valid JSON; run "apiward lock" to recreate it` }], wrote: false };
  }
  const errors: ConfigError[] = [];
  for (const p of npmPacks) {
    const pinned = lock.packs?.[p.ref];
    if (pinned === undefined) errors.push({ uri, pointer: "", message: `${p.ref} is not in ${LOCK_FILE}; run "apiward lock" to add it` });
    else if (pinned.version !== p.manifest.version || pinned.integrity !== p.integrity) {
      errors.push({
        uri,
        pointer: "",
        message: `${p.manifest.name} changed since ${LOCK_FILE} was written (locked ${pinned.version}, installed ${p.manifest.version}${pinned.version === p.manifest.version ? " with different content" : ""}); review it, then run "apiward lock"`,
      });
    }
  }
  return { errors, wrote: false };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
