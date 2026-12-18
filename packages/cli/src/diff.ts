import { execFileSync } from "node:child_process";
import { matchesGlob, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  describeUses,
  diffApis,
  HostError,
  loadConfig,
  removedApi,
  renderChangelog,
  type ApiConfig,
  type ApiGraph,
  type ChangeWaiver,
  type DiffResult,
  type FormatPack,
  type Host,
  type Lineage,
  type ProjectConfig,
} from "@apiward/engine";
import { expandGlobs } from "./project.ts";

/**
 * Reads files as they were at a git revision (`git show <rev>:<path>`), so
 * `--base origin/main` needs no checkout. URIs are the working-tree URIs.
 */
export class GitRevisionHost implements Host {
  readonly rev: string;
  readonly repoRoot: string;
  constructor(rev: string, cwd: string) {
    this.rev = rev;
    try {
      this.repoRoot = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8" }).trim();
      execFileSync("git", ["rev-parse", "--verify", "--quiet", `${rev}^{commit}`], { cwd, stdio: "ignore" });
    } catch {
      throw new Error(`"${rev}" is not a git revision here (is this a git repository, and has the ref been fetched?)`);
    }
  }

  async readText(uri: string): Promise<string> {
    const rel = this.relPath(uri);
    if (rel === undefined) throw new HostError("denied", uri, `outside the git repository: ${uri}`);
    try {
      return execFileSync("git", ["show", `${this.rev}:${rel}`], { cwd: this.repoRoot, encoding: "utf8", maxBuffer: 512 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      throw new HostError("not-found", uri);
    }
  }

  /** Files at the revision matching globs relative to `rootUri`. */
  listFiles(rootUri: string, patterns: readonly string[]): string[] {
    const root = fileURLToPath(rootUri);
    const all = execFileSync("git", ["ls-tree", "-r", "--name-only", this.rev], { cwd: this.repoRoot, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 })
      .split("\n")
      .filter(Boolean);
    const out: string[] = [];
    for (const f of all) {
      const abs = `${this.repoRoot}${sep}${f.split("/").join(sep)}`;
      const rel = relative(root, abs).split(sep).join("/");
      if (patterns.some((p) => matchesGlob(rel, p))) out.push(pathToFileURL(abs).href);
    }
    return out.sort();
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
}

async function load(pack: FormatPack, host: Host, entry: string | undefined, files: readonly string[] | undefined): Promise<ApiGraph> {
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
  today: string,
  acknowledgements: readonly ChangeWaiver[] = [],
): Promise<ApiDiff[]> {
  const out: ApiDiff[] = [];
  const selected = (a: ApiConfig) => only.length === 0 || only.includes(a.id);
  const baseApis = await apisAtBase(config, base);
  /** Whether some API still describes the same files, possibly under another ID. */
  const claimed = (b: ApiConfig, except?: ApiConfig) => config.apis.some((a) => a !== except && sameSource(a, b));

  for (const api of config.apis.filter(selected)) {
    const headFiles = api.files !== undefined ? await expandGlobs(config.root, api.files) : undefined;
    const pack = await pickPack(packs, head, api.format, api.entry ?? headFiles?.[0]);
    if (pack === undefined) {
      out.push({ api: api.id, note: await unreadable(head, api), failed: true });
      continue;
    }

    const sameId = baseApis.find((b) => b.id === api.id);
    const previous = sameId !== undefined && !claimed(sameId, api) ? { ...api, entry: sameId.entry, files: sameId.files } : api;
    let source: Pick<ApiConfig, "id" | "entry" | "files"> = previous;
    let lineage: Lineage = "same-version";
    const baseFilesFor = (a: Pick<ApiConfig, "files">) => (a.files !== undefined ? base.listFiles(config.root, a.files) : undefined);
    let baseFiles = baseFilesFor(source);
    const existedAtBase = source.files !== undefined ? (baseFiles?.length ?? 0) > 0 : await exists(base, source.entry);
    if (!existedAtBase) {
      const prev = config.apis.find((a) => a.id === api.supersedes);
      const prevFiles = prev ? baseFilesFor(prev) : undefined;
      const prevExisted = prev !== undefined && (prev.files !== undefined ? (prevFiles?.length ?? 0) > 0 : await exists(base, prev.entry));
      if (prev === undefined || !prevExisted) {
        out.push({ api: api.id, note: `new API (not in ${base.rev})` });
        continue;
      }
      source = prev;
      baseFiles = prevFiles;
      lineage = "successor";
    }

    const before = await load(pack, base, source.entry, baseFiles);
    const after = await load(pack, head, api.entry, headFiles);
    const acks = acknowledgements.filter((a) => a.api === undefined || a.api === api.id);
    const result = diffApis(before, after, pack, { lineage, today, root: config.root, acknowledgements: acks });
    out.push({ api: api.id, ...(source !== previous ? { against: source.id } : {}), result });
  }

  for (const b of baseApis.filter(selected)) {
    if (config.apis.some((a) => a.id === b.id) || claimed(b)) continue;
    const uri = b.entry ?? base.listFiles(config.root, b.files ?? [])[0];
    const relative = uri?.startsWith(config.root) ? uri.slice(config.root.length) : (uri ?? config.uri);
    const acks = acknowledgements.filter((a) => a.api === undefined || a.api === b.id);
    out.push({ api: b.id, result: removedApi(b.id, relative, b.status === "retired", { today, acknowledgements: acks }) });
  }
  return out;
}

/** The APIs in the config as it was at the base revision; none if there was no valid config. */
async function apisAtBase(config: ProjectConfig, base: GitRevisionHost): Promise<readonly ApiConfig[]> {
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

export async function diffFiles(packs: readonly FormatPack[], host: Host, a: string, b: string, lineage: Lineage, today: string, root: string): Promise<ApiDiff> {
  const pack = await pickPack(packs, host, undefined, b);
  if (pack === undefined) return { api: b, note: "not a recognized API description", failed: true };
  const result = diffApis(await pack.assemble(a, host), await pack.assemble(b, host), pack, { lineage, today, root });
  return { api: relative(fileURLToPath(root), fileURLToPath(b)) || b, result };
}

async function pickPack(packs: readonly FormatPack[], host: Host, format: string | undefined, uri: string | undefined): Promise<FormatPack | undefined> {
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
  for (const d of diffs) {
    const title = d.against ? `${d.api} (compared with ${d.against}, its predecessor: breaking changes allowed)` : d.api;
    if (d.result === undefined) {
      lines.push(`${title}: ${d.note ?? "nothing to compare"}`, "");
      continue;
    }
    const r = d.result;
    if (r.toolErrors.length > 0) {
      lines.push(`✖ ${title}: ${r.toolErrors.join("; ")}`, "");
      continue;
    }
    failing += r.summary.failing;
    lines.push(r.afterVersion === undefined ? title : `${title}  ${r.beforeVersion} → ${r.afterVersion}`);
    // The same change in several media types (JSON, XML, form…) reads identically: show it once.
    const shown = new Map<string, { change: (typeof r.changes)[number]; count: number }>();
    for (const c of r.changes) {
      if (c.class === "safe" && !options.showSafe) continue;
      const key = `${c.class}\u0000${c.kind}\u0000${c.message}\u0000${c.fails}`;
      const seen = shown.get(key);
      if (seen) seen.count++;
      else shown.set(key, { change: c, count: 1 });
    }
    for (const { change: c, count } of shown.values()) {
      const loc = c.after ?? c.before;
      const atBase = c.after === undefined && options.baseRev !== undefined ? ` (in ${options.baseRev})` : "";
      const where = loc ? `  ${loc.uri}:${loc.start.line}:${loc.start.column}${atBase}` : "";
      const tag = c.acknowledged ? ` (acknowledged: ${c.acknowledged.reason})` : c.class === "breaking" && !c.fails ? " (allowed)" : "";
      const times = (count > 1 ? ` (×${count} media types)` : "") + (c.usedBy ? ` (${describeUses(c.usedBy)})` : "");
      lines.push(`  ${MARK[c.class]} ${c.class.padEnd(8)} ${c.message}${times}${tag}  ${c.kind}${where}`);
      if (c.fails) {
        // What to add to the waivers file if the break is intentional (FR-BC-4).
        const subject = count > 1 ? `${c.subject.split(" ").slice(0, 2).join(" ")} *` : c.subject;
        lines.push(`      to accept: - { change: ${c.kind}, api: ${d.api}, subject: ${JSON.stringify(subject)}, reason: "…" }`);
      }
    }
    const s = r.summary;
    lines.push(`  ${s.breaking} breaking, ${s.risky} risky, ${s.safe} safe${options.showSafe || s.safe === 0 ? "" : " (--show-safe to list)"}`, "");
  }
  lines.push(failing > 0 ? `✖ ${failing} breaking change${failing === 1 ? " fails" : "s fail"} this check` : "✔ No breaking changes that fail this check");
  return `${lines.join("\n")}\n`;
}

export function formatDiffMarkdown(diffs: readonly ApiDiff[]): string {
  return diffs
    .map((d) => (d.result ? renderChangelog(d.result, { title: d.against ? `${d.api} (from ${d.against})` : d.api }) : `# ${d.api}\n\n${d.note ?? ""}\n`))
    .join("\n");
}
