import { execFile, execFileSync, spawnSync } from "node:child_process";
import { matchesGlob, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
  describeUses,
  diffApis,
  HostError,
  junitXml,
  loadConfig,
  observedText,
  removedApi,
  renderChangelog,
  toolsChangeText,
  usageText,
  type ApiConfig,
  type ApiGraph,
  type ApiUsage,
  type ChangeWaiver,
  type DiffResult,
  type FormatPack,
  type Host,
  type Lineage,
  type Observed,
  type ProjectConfig,
  type UsageSummary,
} from "@apiward/engine";
import { GitFiles } from "./git-files.ts";
import { ConfigProblem, expandGlobs, skipsFor } from "./project.ts";

const execFileAsync = promisify(execFile);

/**
 * Reads files as they were at a git revision (`git show <rev>:<path>`), so
 * `--base origin/main` needs no checkout. URIs are the working-tree URIs.
 */
export class GitRevisionHost implements Host {
  readonly rev: string;
  readonly repoRoot: string;
  private readonly files: GitFiles;
  constructor(rev: string, cwd: string) {
    this.rev = rev;
    try {
      // Git resolves symbolic links. Keep the path as the caller knows it, so that its URIs are found in here.
      const [top = "", prefix = ""] = execFileSync("git", ["rev-parse", "--show-toplevel", "--show-prefix"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).split("\n");
      const here = `${cwd.split(sep).join("/")}/`;
      this.repoRoot = here.endsWith(`/${prefix}`) ? here.slice(0, here.length - prefix.length - 1).split("/").join(sep) || sep : top;
      execFileSync("git", ["rev-parse", "--verify", "--quiet", `${rev}^{commit}`], { cwd, stdio: "ignore" });
    } catch {
      throw new Error(`"${rev}" is not a git revision here (is this a git repository, and has the ref been fetched?)`);
    }
    this.files = new GitFiles(this.repoRoot);
  }

  close(): void {
    this.files.close();
  }

  async readText(uri: string): Promise<string> {
    const rel = this.relPath(uri);
    if (rel === undefined) throw new HostError("denied", uri, `outside the git repository: ${uri}`);
    try {
      const text = await this.files.read(`${this.rev}:${rel}`);
      if (text === undefined) throw new HostError("not-found", uri);
      return text;
    } catch (err) {
      if (err instanceof HostError) throw err;
    }
    try {
      return (await execFileAsync("git", ["show", `${this.rev}:${rel}`], { cwd: this.repoRoot, encoding: "utf8", maxBuffer: 512 * 1024 * 1024 })).stdout;
    } catch {
      throw new HostError("not-found", uri);
    }
  }

  /** Files at the revision matching globs relative to `rootUri`. The files of rule packs are found in `every` folder. */
  listFiles(rootUri: string, patterns: readonly string[], every = false): string[] {
    const root = fileURLToPath(rootUri);
    const all = execFileSync("git", ["ls-tree", "-r", "-z", "--name-only", this.rev], { cwd: this.repoRoot, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 })
      .split("\0")
      .filter(Boolean);
    // `./schema/*.graphql` and absolute patterns, as paths from the root
    const wanted = patterns.map((pattern) => ({ pattern: relative(root, resolve(root, pattern)).split(sep).join("/"), skips: every ? () => false : skipsFor(root, pattern) }));
    const out: string[] = [];
    for (const f of all) {
      const abs = `${this.repoRoot}${sep}${f.split("/").join(sep)}`;
      const rel = relative(root, abs).split(sep).join("/");
      // The same folders are skipped as on the disk, or their files would look removed
      if (wanted.some(({ pattern, skips }) => matchesGlob(rel, pattern) && !skips(abs))) out.push(pathToFileURL(abs).href);
    }
    return out.sort();
  }

  /** Whether git ignores one of these files, so that no revision has it. */
  ignoresAny(uris: readonly string[]): boolean {
    const paths = uris.flatMap((uri) => this.relPath(uri) ?? []);
    // Exit code 0: at least one. Files that are committed all the same don't count
    return paths.length > 0 && spawnSync("git", ["check-ignore", "-z", "--stdin"], { cwd: this.repoRoot, input: paths.join("\0"), stdio: ["pipe", "ignore", "ignore"] }).status === 0;
  }

  private relPath(uri: string): string | undefined {
    if (!uri.startsWith("file:")) return undefined;
    const rel = relative(this.repoRoot, fileURLToPath(uri));
    return rel.startsWith("..") ? undefined : rel.split(sep).join("/");
  }
}

export interface ApiDiff {
  readonly api: string;
  /** Set when the API is compared with the API it supersedes. */
  readonly against?: string;
  readonly result?: DiffResult;
  /** Why there is nothing to compare (e.g. a new API). */
  readonly note?: string;
  /** Set when the API couldn't be read: exit code 3, with the reason in `note`. */
  readonly failed?: true;
  /** With a recording: how much of it was for the API as it was. */
  readonly traffic?: UsageSummary;
}

/** An API as it was, which recorded traffic is compared with. */
export interface BaseApi {
  readonly id: string;
  /** Where a GraphQL API is called. */
  readonly endpoint?: string;
  readonly retired?: true;
  readonly pack: FormatPack;
  readonly graph: ApiGraph;
}

/** What the traffic uses of each of these APIs. */
export type Observe = (apis: readonly BaseApi[]) => Promise<ReadonlyMap<BaseApi, ApiUsage>>;

export interface DiffChoices {
  readonly today: string;
  readonly trace?: boolean;
  readonly observe?: Observe | undefined;
}

export async function loadGraph(pack: FormatPack, host: Host, entry: string | undefined, files: readonly string[] | undefined): Promise<ApiGraph> {
  if (files !== undefined && pack.assembleFiles !== undefined) return pack.assembleFiles(files, host);
  return pack.assemble(entry ?? "", host);
}

async function exists(host: Host, uri: string | undefined): Promise<boolean> {
  if (uri === undefined) return false;
  try {
    await host.readText(uri);
    return true;
  } catch {
    return false;
  }
}

/**
 * Diff every selected API against the base revision (FR-BC-1, FR-BC-3).
 * An API that is new at HEAD but `supersedes` one that existed is compared
 * with its predecessor, and its breaking changes are allowed.
 *
 * APIs are matched with the base revision's own config, so a spec that moved is
 * still compared with its old self, and an API that is gone is reported.
 */
export async function diffProject(
  config: ProjectConfig,
  packs: readonly FormatPack[],
  head: Host,
  base: GitRevisionHost,
  only: readonly string[],
  acknowledgements: readonly ChangeWaiver[],
  descriptions: (api: string) => boolean,
  { today, trace = false, observe }: DiffChoices,
): Promise<ApiDiff[]> {
  const out: ApiDiff[] = [];
  const selected = (a: ApiConfig) => only.length === 0 || only.includes(a.id);
  const baseApis = await apisAtBase(config, base);
  // A misspelled name must not look like an API without changes. One that is gone is still known at the base
  const unknown = only.filter((id) => ![...config.apis, ...baseApis].some((a) => a.id === id));
  if (unknown.length > 0) throw new ConfigProblem(unknown.map((id) => ({ uri: config.uri, pointer: "/apis", message: `no API named "${id}" in ${config.uri}` })));

  const work: (ApiDiff | Pair)[] = [];
  for (const api of config.apis.filter(selected)) {
    const headFiles = api.files !== undefined ? await expandGlobs(config.root, api.files) : undefined;
    const pack = await pickPack(packs, head, api.format, api.entry ?? headFiles?.[0]);
    if (pack === undefined) {
      work.push({ api: api.id, note: await unreadable(head, api), failed: true });
      continue;
    }

    const previous = await findPrevious(config, baseApis, api, base);
    if (previous === undefined && headFiles !== undefined && baseApis.some((b) => b.id === api.id) && base.ignoresAny(headFiles)) {
      // Not new: "no breaking changes" would be wrong
      work.push({ api: api.id, note: `git ignores its files, so ${base.rev} has no version to compare with; commit them, or compare two files with apiward diff <old> <new>`, failed: true });
    } else if (previous === undefined) work.push({ api: api.id, note: `new API (not in ${base.rev})` });
    else work.push({ now: api, pack, headFiles, previous });
  }

  // Which request is for which API can only be told with all of them, also those that aren't compared. Without a recording, one after the other is loaded and forgotten
  const observed = new Map<string, BaseApi>();
  if (observe !== undefined) {
    const add = async (source: ApiConfig, files: readonly string[] | undefined, pack: FormatPack | undefined) => {
      if (pack === undefined || observed.has(sourceKey(source))) return;
      observed.set(sourceKey(source), { id: source.id, pack, graph: await loadGraph(pack, base, source.entry, files), ...(source.endpoint !== undefined ? { endpoint: source.endpoint } : {}), ...(source.status === "retired" ? { retired: true as const } : {}) });
    };
    for (const w of work) if ("now" in w) await add(w.previous.source, w.previous.files, w.pack);
    for (const b of baseApis) {
      const files = b.files === undefined ? undefined : base.listFiles(config.root, b.files);
      await add(b, files, await pickPack(packs, base, b.format, b.entry ?? files?.[0]));
    }
  }
  const usage = await observe?.([...observed.values()]);

  for (const w of work) {
    if (!("now" in w)) {
      out.push(w);
      continue;
    }
    const { now: api, pack, headFiles, previous: { source, files, lineage } } = w;
    const known = observed.get(sourceKey(source));
    const before = known?.graph ?? (await loadGraph(pack, base, source.entry, files));
    const after = await loadGraph(pack, head, api.entry, headFiles);
    const acks = acknowledgements.filter((a) => a.api === undefined || a.api === api.id);
    const seen = known && usage?.get(known);
    const result = diffApis(before, after, pack, { lineage, today, root: config.root, acknowledgements: acks, descriptions: descriptions(api.id), trace, ...(seen !== undefined ? { usage: seen } : {}) });
    out.push({ api: api.id, ...(lineage === "successor" ? { against: source.id } : {}), result, ...trafficOf(seen) });
  }

  const usageOf = (api: ApiConfig) => {
    const known = observed.get(sourceKey(api));
    return known && usage?.get(known);
  };
  out.push(...removedApis(config, baseApis, base, selected, today, acknowledgements, usageOf));
  return out;
}

/** An API with what it is compared with. */
interface Pair {
  readonly now: ApiConfig;
  readonly pack: FormatPack;
  readonly headFiles: readonly string[] | undefined;
  readonly previous: NonNullable<Awaited<ReturnType<typeof findPrevious>>>;
}

/** Two versions can be compared with the same one. */
const sourceKey = (source: ApiConfig) => JSON.stringify([source.id, source.entry, source.files]);

const trafficOf = (usage: ApiUsage | undefined): Pick<ApiDiff, "traffic"> => {
  const traffic = usage?.summary();
  return traffic === undefined ? {} : { traffic };
};

/** Whether some API still describes the same files, possibly under another ID. */
function claimed(apis: readonly ApiConfig[], b: ApiConfig, except?: ApiConfig): boolean {
  return apis.some((a) => a !== except && sameSource(a, b));
}

/** What an API is compared with: itself at the base revision, or the API it supersedes. Undefined for a new API. */
export async function findPrevious(
  config: Pick<ProjectConfig, "apis" | "root">,
  baseApis: readonly ApiConfig[],
  api: ApiConfig,
  base: GitRevisionHost,
): Promise<{ source: ApiConfig; files?: string[]; lineage: Lineage } | undefined> {
  const at = async (source: ApiConfig, lineage: Lineage) => {
    if (source.files === undefined) return (await exists(base, source.entry)) ? { source, lineage } : undefined;
    const usual = base.listFiles(config.root, source.files);
    // The old pattern can have named a folder that is skipped, which is why it was corrected
    const files = usual.length > 0 ? usual : base.listFiles(config.root, source.files, true);
    return files.length > 0 ? { source, files, lineage } : undefined;
  };
  const sameId = baseApis.find((b) => b.id === api.id);
  const moved = sameId !== undefined && !claimed(config.apis, sameId, api);
  const prev = config.apis.find((a) => a.id === api.supersedes);
  return (await at(moved ? { ...api, entry: sameId.entry, files: sameId.files } : api, "same-version")) ?? (prev && (await at(prev, "successor")));
}

/** APIs that the base revision has and the project doesn't any more. */
export function removedApis(
  config: Pick<ProjectConfig, "apis" | "root" | "uri">,
  baseApis: readonly ApiConfig[],
  base: GitRevisionHost,
  selected: (a: ApiConfig) => boolean,
  today: string,
  acknowledgements: readonly ChangeWaiver[],
  usageOf: (api: ApiConfig) => ApiUsage | undefined = () => undefined,
): ApiDiff[] {
  const out: ApiDiff[] = [];
  for (const b of baseApis.filter(selected)) {
    if (config.apis.some((a) => a.id === b.id) || claimed(config.apis, b)) continue;
    const uri = b.entry ?? base.listFiles(config.root, b.files ?? [])[0];
    const relative = uri?.startsWith(config.root) ? uri.slice(config.root.length) : (uri ?? config.uri);
    const acks = acknowledgements.filter((a) => a.api === undefined || a.api === b.id);
    const usage = usageOf(b);
    out.push({ api: b.id, result: removedApi(b.id, relative, b.status === "retired", { today, acknowledgements: acks, ...(usage !== undefined ? { usage } : {}) }), ...trafficOf(usage) });
  }
  return out;
}

/** The APIs in the config as it was at the base revision; none if there was no valid config. */
export async function apisAtBase(config: Pick<ProjectConfig, "uri">, base: GitRevisionHost): Promise<readonly ApiConfig[]> {
  try {
    return loadConfig(await base.readText(config.uri), config.uri).config?.apis ?? [];
  } catch {
    return [];
  }
}

function sameSource(a: ApiConfig, b: ApiConfig): boolean {
  if (a.entry !== undefined || b.entry !== undefined) return a.entry === b.entry;
  return JSON.stringify(a.files) === JSON.stringify(b.files);
}

async function unreadable(host: Host, api: ApiConfig): Promise<string> {
  if (api.entry === undefined) return "no files match its `files` patterns, or they are not a recognized API description";
  return (await exists(host, api.entry)) ? "not a recognized API description" : "its entry file can't be read; if the API is gone, remove it from the config";
}

export async function diffFiles(packs: readonly FormatPack[], host: Host, a: string, b: string, lineage: Lineage, root: string, descriptions: boolean, { today, trace = false, observe }: DiffChoices): Promise<ApiDiff> {
  const pack = await pickPack(packs, host, undefined, b);
  if (pack === undefined) return { api: b, note: "not a recognized API description", failed: true };
  const name = (uri: string) => relative(fileURLToPath(root), fileURLToPath(uri)).split(sep).join("/") || uri;
  const base: BaseApi = { id: name(a), pack, graph: await pack.assemble(a, host) };
  const usage = (await observe?.([base]))?.get(base);
  const result = diffApis(base.graph, await pack.assemble(b, host), pack, { lineage, today, root, descriptions, trace, ...(usage !== undefined ? { usage } : {}) });
  return { api: name(b), result, ...trafficOf(usage) };
}

export async function pickPack(packs: readonly FormatPack[], host: Host, format: string | undefined, uri: string | undefined): Promise<FormatPack | undefined> {
  if (format !== undefined) return packs.find((p) => p.id === format);
  if (uri === undefined) return undefined;
  let text: string;
  try {
    text = await host.readText(uri);
  } catch {
    return undefined;
  }
  return packs.find((p) => p.detect(uri, text) > 0.5);
}

// ---------------------------------------------------------------------------
// Output

const MARK = { breaking: "✖", risky: "⚠", safe: "·" } as const;

export function formatDiffText(diffs: readonly ApiDiff[], options: { showSafe: boolean; baseRev?: string }): string {
  const lines: string[] = [];
  let failing = 0;
  let unread = 0;
  const explained = new Set<string>(); // once per kind
  for (const d of diffs) {
    const title = d.against ? `${d.api} (compared with ${d.against}, its predecessor: breaking changes allowed)` : d.api;
    if (d.result === undefined) {
      if (d.failed) unread++;
      lines.push(`${d.failed ? "✖ " : ""}${title}: ${d.note ?? "nothing to compare"}`, "");
      continue;
    }
    const r = d.result;
    if (r.toolErrors.length > 0) {
      unread++;
      lines.push(`✖ ${title}: ${r.toolErrors.join("; ")}`, "");
      continue;
    }
    failing += r.summary.failing;
    lines.push(r.afterVersion === undefined ? title : `${title}  ${r.beforeVersion} → ${r.afterVersion}`);
    // The same change in several media types (JSON, XML, form…) reads identically: show it once.
    const shown = new Map<string, { change: (typeof r.changes)[number]; count: number; observed: Map<string, Observed | undefined> }>();
    for (const c of r.changes) {
      if (c.class === "safe" && !options.showSafe) continue;
      const key = `${c.class}\u0000${c.kind}\u0000${c.message}\u0000${c.fails}`;
      // Several can be about one place, such as an answer that two statuses share. Its requests count once
      const place = `${c.before?.uri}#${c.before?.pointer}`;
      const seen = shown.get(key);
      if (seen) {
        seen.count++;
        seen.observed.set(place, c.observed);
      } else shown.set(key, { change: c, count: 1, observed: new Map([[place, c.observed]]) });
    }
    for (const { change: c, count, observed } of shown.values()) {
      const loc = c.after ?? c.before;
      const atBase = c.after === undefined && options.baseRev !== undefined ? ` (in ${options.baseRev})` : "";
      const where = loc ? `  ${loc.uri}:${loc.start.line}:${loc.start.column}${atBase}` : "";
      const tag = c.acknowledged ? ` (acknowledged: ${c.acknowledged.reason})` : c.class === "breaking" && !c.fails ? " (allowed)" : "";
      const times = (count > 1 ? ` (×${count} media types)` : "") + (c.usedBy ? ` (${describeUses(c.usedBy)})` : "");
      lines.push(`  ${MARK[c.class]} ${c.class.padEnd(8)} ${c.message}${times}${tag}  ${c.kind}${where}`);
      const seen = observedText([...observed.values()]);
      if (seen !== undefined) lines.push(`      recorded:  ${seen}`);
      if (c.fails) {
        if (c.instead !== undefined && !explained.has(c.kind)) lines.push(`      instead:   ${c.instead}`);
        explained.add(c.kind);
        // What to add to the waivers file if the break is intentional (FR-BC-4).
        const subject = count > 1 ? `${c.subject.split(" ").slice(0, 2).join(" ")} *` : c.subject;
        lines.push(`      to accept: - { change: ${c.kind}, api: ${d.api}, subject: ${JSON.stringify(subject)}, reason: "…" }`);
      }
    }
    const tools = r.tools && toolsChangeText(r.tools);
    if (tools !== undefined) lines.push(`  as tools for an AI agent: ${tools}`);
    const s = r.summary;
    lines.push(`  ${s.breaking} breaking, ${s.risky} risky, ${s.safe} safe${options.showSafe || s.safe === 0 ? "" : " (--show-safe to list)"}`);
    if (d.traffic !== undefined) lines.push(`  ${usageText(d.traffic)}`);
    lines.push("");
  }
  if (failing > 0) lines.push(`✖ ${failing} breaking change${failing === 1 ? " fails" : "s fail"} this check`);
  else if (unread === 0) lines.push("✔ No breaking changes that fail this check");
  if (unread > 0) lines.push(`✖ ${unread} API${unread === 1 ? "" : "s"} could not be compared. Fix the errors above and try again`);
  return `${lines.join("\n")}\n`;
}

/** The changes as JUnit XML: those that fail the run, and the other breaking and risky ones as skipped. */
export function formatDiffJunit(diffs: readonly ApiDiff[]): string {
  return junitXml(
    "apiward diff",
    diffs.map((d) => {
      const errors = d.result?.toolErrors ?? (d.failed ? [d.note ?? "can't be read"] : []);
      return {
        name: d.api,
        cases: [
          ...errors.map((message) => ({ name: "can be compared", outcome: "error" as const, type: "input", message })),
          ...(d.result === undefined && !d.failed ? [{ name: "can be compared", outcome: "skipped" as const, message: d.note ?? "nothing to compare" }] : []),
          ...(d.result?.changes ?? [])
            .filter((c) => c.class !== "safe")
            .map((c) => {
              const at = c.after ?? c.before;
              const why = c.acknowledged ? `acknowledged: ${c.acknowledged.reason}` : c.class === "breaking" ? "allowed" : c.class;
              return {
                name: `${c.kind} ${c.subject}`,
                outcome: c.fails ? ("failure" as const) : ("skipped" as const),
                type: c.kind,
                message: c.fails ? c.message : `${c.message} (${why})`,
                details: [at ? `${at.uri}:${at.start.line}:${at.start.column}${c.after === undefined ? " (before the change)" : ""}` : "", c.instead !== undefined ? `Instead: ${c.instead}` : "", c.observed !== undefined ? `Recorded: ${observedText([c.observed])}` : ""].filter(Boolean).join("\n"),
                ...(at ? { file: at.uri, line: at.start.line } : {}),
              };
            }),
        ],
      };
    }),
  );
}

export function formatDiffMarkdown(diffs: readonly ApiDiff[]): string {
  return diffs
    .map((d) => (d.result ? `${renderChangelog(d.result, { title: d.against ? `${d.api} (from ${d.against})` : d.api })}${d.traffic ? `\n${usageText(d.traffic)}\n` : ""}` : `# ${d.api}\n\n${d.note ?? ""}\n`))
    .join("\n");
}
