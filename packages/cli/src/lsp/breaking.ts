import { at, decodePointer, diffApis, get, getEntry, isString, positionAt, type ApiConfig, type ApiGraph, type Change, type ChangeWaiver, type Document, type FormatPack, type Node, type Position } from "@apiward/engine";
import { apisAtBase, findPrevious, GitRevisionHost, loadGraph, removedApis, type ApiDiff } from "../diff.ts";
import type { Base } from "../base.ts";

/** Breaking changes in the editor (FR-BC): each API against the base revision, marked where the edit is. */

export interface Place {
  readonly uri: string;
  readonly start: Position;
  readonly end: Position;
}

interface Before {
  readonly graph: ApiGraph;
  readonly lineage: "same-version" | "successor";
}

interface Config {
  readonly uri: string;
  readonly root: string;
  readonly apis: readonly ApiConfig[];
}

/** The project as it was at the base. Each API is read once. */
export class Baseline {
  readonly base: Base;
  private readonly config: Config;
  private readonly host: GitRevisionHost;
  private before: Promise<readonly ApiConfig[]> | undefined;
  private readonly graphs = new Map<string, Promise<Before | undefined>>();

  constructor(base: Base, config: Config, cwd: string) {
    this.base = base;
    this.config = config;
    this.host = new GitRevisionHost(base.sha, cwd);
  }

  private get apis(): Promise<readonly ApiConfig[]> {
    return (this.before ??= apisAtBase(this.config, this.host));
  }

  private async load(api: ApiConfig, pack: FormatPack): Promise<Before | undefined> {
    const previous = await findPrevious(this.config, await this.apis, api, this.host);
    if (previous === undefined) return undefined;
    return { graph: await loadGraph(pack, this.host, previous.source.entry, previous.files), lineage: previous.lineage };
  }

  /** Changes that fail, and risky ones, with the place in the current files to show them at. */
  async changes(apiId: string, after: ApiGraph, pack: FormatPack, today: string, waivers: readonly ChangeWaiver[]): Promise<{ change: Change; place: Place }[]> {
    const api = this.config.apis.find((a) => a.id === apiId);
    if (api === undefined || pack.diff === undefined) return [];
    let loading = this.graphs.get(apiId);
    if (loading === undefined) this.graphs.set(apiId, (loading = this.load(api, pack)));
    const before = await loading;
    if (before === undefined) return [];
    // In a file that is being typed in, everything after a syntax error can look removed
    const errors = (g: ApiGraph) => g.diagnostics.filter((d) => (d.severity ?? "error") === "error").map((d) => `${d.ruleId} ${d.uri} ${d.message}`);
    const known = new Set(errors(before.graph));
    if (errors(after).some((e) => !known.has(e))) return [];
    const acknowledgements = waivers.filter((w) => w.api === undefined || w.api === apiId);
    const { changes } = diffApis(before.graph, after, pack, { lineage: before.lineage, today, acknowledgements });
    const out: { change: Change; place: Place }[] = [];
    for (const change of changes) {
      if (!change.fails && !(change.class === "risky" && change.acknowledged === undefined && before.lineage === "same-version")) continue;
      const place = placeOf(change, before.graph, after);
      if (place !== undefined) out.push({ change, place });
    }
    return out;
  }

  async removed(today: string, waivers: readonly ChangeWaiver[]): Promise<ApiDiff[]> {
    return removedApis(this.config, await this.apis, this.host, () => true, today, waivers);
  }
}

/** Where a change is in the current files. Something that was removed is shown at the closest thing around it that is still there. */
export function placeOf(change: Change, before: ApiGraph, after: ApiGraph): Place | undefined {
  if (change.after !== undefined) {
    const doc = after.documents.get(change.after.uri);
    if (doc !== undefined) return mark(doc, decodePointer(change.after.pointer) ?? []);
  }
  const old = change.before && before.documents.get(change.before.uri);
  const doc = old && after.documents.get(old.uri);
  if (change.before !== undefined && old !== undefined && doc !== undefined) return mark(doc, surviving(old.root, doc.root, decodePointer(change.before.pointer) ?? []));
  const entry = after.entry ?? after.roots?.[0];
  return entry && mark(entry, []);
}

/** As much of `pointer` as still leads to the same thing. */
function surviving(before: Node, after: Node, pointer: readonly string[]): string[] {
  const out: string[] = [];
  let old: Node | undefined = before;
  let now: Node | undefined = after;
  for (const [i, segment] of pointer.entries()) {
    old = old && at(old, [segment]);
    if (now.kind === "array") {
      // Positions shift when an item is removed, so look for the item itself
      const id = old && identity(old);
      const index: number = id === undefined ? (i === pointer.length - 1 ? -1 : Number(segment)) : now.items.findIndex((item) => identity(item) === id);
      const item: Node | undefined = now.items[index];
      if (item === undefined) break;
      out.push(String(index));
      now = item;
    } else {
      const next: Node | undefined = at(now, [segment]);
      if (next === undefined) break;
      out.push(segment);
      now = next;
    }
  }
  return out;
}

/** What tells items of a list apart: a parameter's name and place, or what a reference points to. */
function identity(node: Node): string | undefined {
  if (node.kind === "scalar") return JSON.stringify(node.value);
  if (node.kind === "array") return undefined;
  const text = (key: string) => {
    const v = get(node, key);
    return v !== undefined && isString(v) ? v.value : undefined;
  };
  const id = text("$ref") ?? text("name");
  return id === undefined ? undefined : `${id} ${text("in") ?? ""}`;
}

/** The key of what's there, or its first line. */
function mark(doc: Document, pointer: readonly string[]): Place {
  const parent = pointer.length > 0 ? at(doc.root, pointer.slice(0, -1)) : undefined;
  const key = parent && getEntry(parent, pointer.at(-1) as string)?.keyRange;
  const range = (key && key.end > key.start ? key : undefined) ?? at(doc.root, pointer)?.range ?? doc.root.range;
  const start = positionAt(doc, range.start);
  const end = positionAt(doc, range.end);
  return { uri: doc.uri, start, end: end.line === start.line ? end : { line: start.line, column: Number.MAX_SAFE_INTEGER } };
}
