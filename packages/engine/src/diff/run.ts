import type { ToolsChange } from "../tools.ts";
import type { ApiGraph, Diagnostic, FormatPack } from "../format.ts";
import { encodePointer, positionAt, type Document, type Position } from "../model.ts";
import { Tracer, type Trace } from "../trace.ts";
import { MOST_DETAILS, sizeOfDetails, type ChangeDetails } from "./details.ts";
import { unknownUse, type ApiUsage, type Observed } from "./observed.ts";
import { markOf } from "./place.ts";
import { classify, type ChangeClass, type ChangeDirection, type ChangedText, type ChangeKind, type ChangeSide, type RawChange } from "./types.ts";

/**
 * How the two revisions relate (FR-BC-3):
 * - `same-version`: the same API version changed (e.g. a PR against main);
 *   breaking changes fail.
 * - `successor`: the new revision is the API's successor (`supersedes`);
 *   breaking changes are reported but allowed.
 */
export type Lineage = "same-version" | "successor";

/** An intentional break, acknowledged with a reason (FR-BC-4). */
export interface Acknowledgement {
  readonly kind: string;
  /** Exact subject of the change, or a prefix ending in "*" (e.g. "GET /orders/{} *"). */
  readonly subject: string;
  readonly reason: string;
  /** ISO date (YYYY-MM-DD); the acknowledgement stops applying after this day. */
  readonly expires?: string;
  readonly owner?: string;
}

export interface DiffOptions {
  readonly lineage?: Lineage;
  readonly acknowledgements?: readonly Acknowledgement[];
  /** Today as an ISO date, supplied by the host (the engine never reads the clock). */
  readonly today?: string;
  /** Project root URI: locations are reported relative to it. */
  readonly root?: string;
  /** Also report changed summaries and descriptions, and the size as tools, which matter to AI agents. */
  readonly descriptions?: boolean;
  /** Also say how each change is reached: from which operations, and through which references. */
  readonly trace?: boolean;
  /** What recorded traffic uses of the base revision. Each change then says whether it was seen. */
  readonly usage?: ApiUsage;
}

export interface ChangeLocation {
  /** URI, relative to `root` when it is inside it. */
  readonly uri: string;
  readonly pointer: string;
  readonly start: Position;
}

export interface Change {
  readonly kind: string;
  readonly class: ChangeClass;
  readonly direction: ChangeDirection;
  readonly message: string;
  readonly subject: string;
  readonly group?: string;
  readonly why: string;
  /** How to reach the same goal without breaking clients; not on safe changes. */
  readonly instead?: string;
  readonly before?: ChangeLocation;
  readonly after?: ChangeLocation;
  readonly acknowledged?: { readonly reason: string; readonly owner?: string; readonly expires?: string };
  /** For an edit to a shared element that was found in several places: those places. */
  readonly usedBy?: readonly string[];
  /** The whole texts, when a text changed. The message has a part of them. */
  readonly text?: ChangedText;
  /** The old and the new value, for programs. Only some kinds have them, and only for values that aren't too large. */
  readonly details?: ChangeDetails;
  /** Which operations lead to `after`, or to `before` if that is missing, and through which references. Only if it was asked for. */
  readonly trace?: Trace;
  /** Whether recorded traffic uses what changed. It never changes `class` or `fails`. Only if there was a recording. */
  readonly observed?: Observed;
  /** True when this change fails the run: breaking, same-version lineage, not acknowledged. */
  readonly fails: boolean;
}

export interface DiffSummary {
  readonly breaking: number;
  readonly risky: number;
  readonly safe: number;
  readonly acknowledged: number;
  readonly failing: number;
}

export interface DiffResult {
  readonly format?: string;
  readonly beforeVersion?: string;
  readonly afterVersion?: string;
  readonly lineage: Lineage;
  readonly changes: readonly Change[];
  readonly summary: DiffSummary;
  /** With `descriptions`: how large the API is as tools of an AI agent. */
  readonly tools?: ToolsChange;
  /** Input problems (missing pack support, unreadable revision): exit code 3. */
  readonly toolErrors: readonly string[];
}

const CLASS_ORDER: Record<ChangeClass, number> = { breaking: 0, risky: 1, safe: 2 };

const UNKNOWN_KIND: ChangeKind = {
  id: "unknown",
  description: "A change the format pack's catalog doesn't describe",
  classify: "breaking",
  why: "Unknown change kinds are treated as breaking until the catalog describes them.",
};

/** Thrown by a pack that can't compare everything: no result is better than one that misses something. */
export class DiffProblem extends Error {}

/** Compare two assembled revisions of one API (FR-BC-1/2/3/4). */
export function diffApis(before: ApiGraph, after: ApiGraph, pack: FormatPack, options: DiffOptions = {}): DiffResult {
  const lineage = options.lineage ?? "same-version";
  const empty: DiffSummary = { breaking: 0, risky: 0, safe: 0, acknowledged: 0, failing: 0 };
  const base = { format: pack.id, lineage };
  if (pack.diff === undefined) {
    return { ...base, changes: [], summary: empty, toolErrors: [`${pack.id} does not support breaking-change detection yet`] };
  }
  const toolErrors: string[] = [];
  if (before.entry === undefined && before.roots === undefined) toolErrors.push(`the base revision could not be read${reason(before, options.root)}`);
  if (after.entry === undefined && after.roots === undefined) toolErrors.push(`the new revision could not be read${reason(after, options.root)}`);
  // A referenced file that can't be read looks like a schema that allows anything
  const brokenBefore = new Set(unreadable(before).map((d) => fileName(d.uri)));
  for (const d of toolErrors.length === 0 ? unreadable(after) : []) {
    if (!brokenBefore.has(fileName(d.uri))) toolErrors.push(`a file of the new revision could not be read: ${fileName(d.uri)}: ${d.message}`);
  }
  const beforeVersion = pack.version(before);
  const afterVersion = pack.version(after);
  if (toolErrors.length === 0 && (beforeVersion === undefined || afterVersion === undefined)) {
    const [which, graph] = beforeVersion === undefined ? ["base", before] : ["new", after];
    const why = reason(graph, options.root);
    toolErrors.push(why === "" ? `could not determine the ${pack.id} version of the ${which} revision` : `the ${which} revision could not be read${why}`);
  }
  for (const [which, graph, version] of [["base", before, beforeVersion], ["new", after, afterVersion]] as const) {
    if (toolErrors.length === 0 && version !== undefined && !pack.supports(version) && pack.misspelledVersion?.(graph, version) === undefined) {
      toolErrors.push(`the ${which} revision is ${pack.id} ${version}, which is not supported yet`);
    }
  }
  if (toolErrors.length > 0 || beforeVersion === undefined || afterVersion === undefined) {
    return { ...base, beforeVersion, afterVersion, changes: [], summary: empty, toolErrors };
  }

  const kinds = new Map(pack.diff.kinds.map((k) => [k.id, k]));
  let raw: readonly RawChange[];
  try {
    raw = pack.diff.diff({ before, after, beforeVersion, afterVersion, ...(options.descriptions === true ? { descriptions: true } : {}) });
  } catch (err) {
    if (!(err instanceof DiffProblem)) throw err;
    return { ...base, beforeVersion, afterVersion, changes: [], summary: empty, toolErrors: [err.message] };
  }
  const rawOf = new Map<Change, RawChange>();
  const found = mergeShared(raw, options).map(({ usedBy, ...r }) => {
    const change: Change = { ...toChange(r, kinds.get(r.kind) ?? UNKNOWN_KIND, lineage, options), ...(usedBy !== undefined ? { usedBy } : {}) };
    rawOf.set(change, r);
    return change;
  });
  found.sort(compareChanges);
  if (options.usage !== undefined) {
    for (const [i, change] of found.entries()) {
      const observed = options.usage.observed(rawOf.get(change) as RawChange, change.usedBy ?? (change.group !== undefined ? [change.group] : []));
      if (observed === undefined) continue;
      found[i] = { ...change, observed };
      rawOf.set(found[i], rawOf.get(change) as RawChange);
    }
  }
  if (options.trace === true && found.length > 0) {
    const uriOf = (doc: Document) => relativeUri(doc, options.root);
    const tracers = { before: Tracer.for(before, pack, beforeVersion, uriOf), after: Tracer.for(after, pack, afterVersion, uriOf) };
    for (const [i, change] of found.entries()) {
      const trace = traceOf(change, rawOf.get(change) as RawChange, tracers);
      if (trace !== undefined) found[i] = { ...change, trace };
    }
  }
  const changes = limitDetails(found);
  const sizeOf = (graph: ApiGraph, version: string) => {
    const s = pack.tools?.(graph, version);
    return s && { operations: s.tools.length, characters: s.characters };
  };
  const measured = options.descriptions === true && pack.tools !== undefined;
  const [was, is] = measured ? [sizeOf(before, beforeVersion), sizeOf(after, afterVersion)] : [];
  return { ...base, beforeVersion, afterVersion, changes, summary: summarize(changes), ...(measured ? { tools: { ...(was && { before: was }), ...(is && { after: is }) } } : {}), toolErrors: [] };
}

/**
 * Report an edit to a shared element once, with the places it was found in,
 * instead of once per place. A place that has its own acknowledgement stays
 * separate: acknowledging one operation must not cover the others. To cover
 * them all, acknowledge the shared subject.
 */
function mergeShared(raw: readonly RawChange[], options: DiffOptions): (RawChange & { usedBy?: readonly string[] })[] {
  const out: RawChange[] = [];
  const edits = new Map<string, RawChange[]>();
  for (const r of raw) {
    if (r.shared === undefined || (r.subject !== r.shared.subject && findAck(r, options) !== undefined)) {
      out.push(r);
      continue;
    }
    // Locations too: two files can have the same name
    const at = (s: ChangeSide | undefined) => (s === undefined ? "" : `${s.doc.uri}#${encodePointer(s.pointer)}`);
    const key = JSON.stringify([r.kind, r.direction, r.shared.subject, r.shared.message, at(r.before), at(r.after)]);
    const list = edits.get(key);
    if (list === undefined) edits.set(key, [r]);
    else list.push(r);
  }
  const merged = [...edits.values()].map((places) => {
    const [first] = places as [RawChange];
    const { shared } = first;
    if (places.length === 1 || shared === undefined) {
      // Found in one place: name that place, unless the shared subject is what was acknowledged
      const ack = shared !== undefined && findAck({ kind: first.kind, subject: shared.subject }, options) !== undefined;
      return ack ? { ...first, ...shared } : first;
    }
    const direct = new Set(places.flatMap((p) => (p.subject !== shared.subject && p.group !== undefined ? [p.group] : [])));
    const nested = places.some((p) => p.subject === shared.subject);
    const usedBy = [...[...direct].sort(cmp), ...(nested ? ["other schemas"] : [])];
    const { details, ...rest } = first;
    // The values of one place must not stand for others
    const same = details !== undefined && places.every((p) => p.details === details || JSON.stringify(p.details) === JSON.stringify(details));
    return { ...rest, ...shared, ...(same ? { details } : {}), ...(direct.size > 0 ? { usedBy } : {}) };
  });
  return [...out, ...merged];
}

/** One trace is enough: of the new revision, where the change can be corrected, unless what changed is only in the old one. */
function traceOf(change: Change, { before, after }: RawChange, tracers: { readonly before: Tracer | undefined; readonly after: Tracer | undefined }): Trace | undefined {
  const side = after ?? before;
  if (side === undefined) return undefined;
  const flow = change.direction === "input" || change.direction === "output" ? change.direction : undefined;
  // What belongs to a callback has the operation first: `POST /orders callback "paid"`
  const names = new Set((change.usedBy ?? (change.group !== undefined ? [change.group] : [])).flatMap((name) => [name, name.replace(/ callback ".*/s, "")]));
  return tracers[after !== undefined ? "after" : "before"]?.trace({ doc: side.doc, pointer: side.pointer, flow, names: [...names] });
}

/** Leaves out the details of the last changes, which matter least, when all together are too large. */
function limitDetails(changes: readonly Change[]): Change[] {
  let size = 0;
  return changes.map((c) => {
    if (c.details === undefined) return c;
    size += sizeOfDetails(c.details);
    if (size <= MOST_DETAILS) return c;
    const { details: _, ...rest } = c;
    return rest;
  });
}

/** "used by GET /a, POST /b and 3 more", for reports. */
export function describeUses(usedBy: readonly string[], limit = 3): string {
  const shown = usedBy.length <= limit + 1 ? usedBy : usedBy.slice(0, limit);
  const rest = usedBy.length - shown.length;
  return `used by ${shown.join(", ")}${rest > 0 ? ` and ${rest} more` : ""}`;
}

/** Exit codes (FR-OUT-5): 2 when a change fails, 3 on tool errors, else 0. */
export function diffExitCode(result: DiffResult): 0 | 2 | 3 {
  if (result.toolErrors.length > 0) return 3;
  return result.summary.failing > 0 ? 2 : 0;
}

/** A whole API that is no longer in the project. Every format has this kind; it isn't in the packs' catalogs. */
export const API_REMOVED: ChangeKind = {
  id: "api-removed",
  description: "An API was removed from the project",
  classify: "breaking",
  why: "Nothing checks or publishes this contract any more, so its clients can lose every operation at once.",
  instead: "Set `status: retired` on the API and merge that first. Remove it later, when nobody uses it any more.",
};

/**
 * The result for an API that the base revision has and the new one doesn't.
 * Allowed when the base already marked it `retired`. `uri` is where the API
 * was in the base revision, relative to the project root.
 */
export function removedApi(api: string, uri: string, retired: boolean, options: DiffOptions = {}): DiffResult {
  const ack = findAck({ kind: API_REMOVED.id, subject: api }, options);
  const summary = options.usage?.summary();
  const requests = summary?.requests ?? 0;
  const observed: Observed | undefined = options.usage === undefined ? undefined : summary === undefined ? unknownUse("nobody can tell which requests were for it") : { status: requests > 0 ? "seen" : "unobserved", in: "requests", count: requests };
  const change: Change = {
    kind: API_REMOVED.id,
    class: "breaking",
    direction: "none",
    message: `API "${api}" was removed from the project`,
    subject: api,
    why: API_REMOVED.why,
    ...(retired ? {} : { instead: API_REMOVED.instead as string }),
    before: { uri, pointer: "", start: { line: 1, column: 1 } },
    ...(observed !== undefined ? { observed } : {}),
    ...(ack ? { acknowledged: acknowledged(ack) } : {}),
    fails: !retired && ack === undefined,
  };
  return { lineage: "same-version", changes: [change], summary: summarize([change]), toolErrors: [] };
}

function acknowledged(ack: Acknowledgement): NonNullable<Change["acknowledged"]> {
  return {
    reason: ack.reason,
    ...(ack.owner !== undefined ? { owner: ack.owner } : {}),
    ...(ack.expires !== undefined ? { expires: ack.expires } : {}),
  };
}

function toChange(r: RawChange, kind: ChangeKind, lineage: Lineage, options: DiffOptions): Change {
  const cls = classify(kind, r.direction);
  const ack = cls === "safe" ? undefined : findAck(r, options);
  const change: Change = {
    kind: r.kind,
    class: cls,
    direction: r.direction,
    message: r.message,
    subject: r.subject,
    ...(r.group !== undefined ? { group: r.group } : {}),
    why: kind.why,
    ...(cls !== "safe" && kind.instead !== undefined ? { instead: kind.instead } : {}),
    ...(r.before ? { before: locate(r.before, options.root) } : {}),
    ...(r.after ? { after: locate(r.after, options.root) } : {}),
    ...(r.text ? { text: r.text } : {}),
    ...(r.details && kind.details?.includes(r.details.field) === true ? { details: r.details } : {}),
    ...(ack ? { acknowledged: acknowledged(ack) } : {}),
    fails: cls === "breaking" && lineage === "same-version" && ack === undefined,
  };
  return change;
}

function findAck(r: Pick<RawChange, "kind" | "subject">, options: DiffOptions): Acknowledgement | undefined {
  for (const a of options.acknowledgements ?? []) {
    if (a.kind !== r.kind && a.kind !== "*") continue;
    const matches = a.subject.endsWith("*") ? r.subject.startsWith(a.subject.slice(0, -1)) : a.subject === r.subject;
    if (!matches) continue;
    if (a.expires !== undefined && options.today !== undefined && options.today > a.expires) continue;
    return a;
  }
  return undefined;
}

const fileName = (uri: string) => uri.split("/").pop() ?? uri;

/** The first error in each file that has no document because it couldn't be parsed. */
function unreadable(graph: ApiGraph): Diagnostic[] {
  const out = new Map<string, Diagnostic>();
  for (const d of graph.diagnostics) if ((d.severity ?? "error") === "error" && !graph.documents.has(d.uri) && !out.has(d.uri)) out.set(d.uri, d);
  return [...out.values()];
}

/** The first error in a revision's files, and where it is. */
function reason(graph: ApiGraph, root: string | undefined): string {
  const d = graph.diagnostics.find((x) => (x.severity ?? "error") === "error");
  if (d === undefined) return "";
  const uri = root !== undefined && d.uri.startsWith(root) ? d.uri.slice(root.length) : fileName(d.uri);
  const doc = graph.documents.get(d.uri);
  const at = doc !== undefined && d.start !== undefined ? positionAt(doc, d.start) : undefined;
  return `: ${uri}${at === undefined ? "" : `:${at.line}:${at.column}`}: ${d.message}`;
}

function relativeUri(doc: Document, root: string | undefined): string {
  return root !== undefined && doc.uri.startsWith(root) ? doc.uri.slice(root.length) : doc.uri;
}

function locate(side: ChangeSide, root: string | undefined): ChangeLocation {
  return { uri: relativeUri(side.doc, root), pointer: encodePointer(side.pointer), start: markOf(side.doc, side.pointer).start };
}

function compareChanges(a: Change, b: Change): number {
  return (
    CLASS_ORDER[a.class] - CLASS_ORDER[b.class] ||
    Number(a.text !== undefined) - Number(b.text !== undefined) || // there can be many, and they aren't about the API itself
    cmp(a.group ?? "", b.group ?? "") ||
    cmp(a.subject, b.subject) ||
    cmp(a.kind, b.kind) ||
    cmp(a.message, b.message)
  );
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function summarize(changes: readonly Change[]): DiffSummary {
  let breaking = 0;
  let risky = 0;
  let safe = 0;
  let acknowledged = 0;
  let failing = 0;
  for (const c of changes) {
    if (c.class === "breaking") breaking++;
    else if (c.class === "risky") risky++;
    else safe++;
    if (c.acknowledged) acknowledged++;
    if (c.fails) failing++;
  }
  return { breaking, risky, safe, acknowledged, failing };
}
