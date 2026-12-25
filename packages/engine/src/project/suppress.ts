import { resolveUri } from "../host.ts";
import { closest } from "../fix.ts";
import type { Issue, Suppression } from "../issue.ts";
import { encodePointer, get, isArray, isObject, positionAt, toValue, type Document, type Node, type PointerSegment, type Position } from "../model.ts";
import { parseJson } from "../syntax/json.ts";
import { parseYaml } from "../syntax/yaml/index.ts";

// ---------------------------------------------------------------------------
// Baselines (FR-BL-1..3)

export interface BaselineEntry {
  readonly rule: string;
  readonly pointer: string;
  readonly fingerprint: string;
  /** For humans reading the diff of the baseline file; not used for matching. */
  readonly message: string;
}

export interface Baseline {
  readonly api: string;
  readonly entries: readonly BaselineEntry[];
}

/** Baseline file text: stable order and formatting so diffs stay small. */
export function createBaseline(api: string, issues: readonly Issue[]): string {
  const entries = issues
    .filter((i) => i.api === api && i.suppressed?.kind !== "waiver")
    .map((i) => ({ rule: i.ruleId, pointer: i.location.pointer, fingerprint: i.fingerprint, message: i.message }))
    .sort((a, b) => cmp(a.rule, b.rule) || cmp(a.pointer, b.pointer) || cmp(a.fingerprint, b.fingerprint));
  const body = entries.map((e) => `    ${JSON.stringify(e)}`).join(",\n");
  return `{\n  "apiward": "baseline/v1",\n  "api": ${JSON.stringify(api)},\n  "issues": [\n${body}${body ? "\n" : ""}  ]\n}\n`;
}

export function parseBaseline(text: string, uri: string): { baseline?: Baseline; error?: string } {
  const { doc, diagnostics } = parseJson(text, uri);
  if (doc === undefined || diagnostics.length > 0) return { error: diagnostics[0]?.message ?? "not valid JSON" };
  const raw = toValue(doc.root) as { apiward?: unknown; api?: unknown; issues?: unknown };
  if (raw.apiward !== "baseline/v1" || typeof raw.api !== "string" || !Array.isArray(raw.issues)) {
    return { error: 'not an Apiward baseline (expected "apiward": "baseline/v1", "api" and "issues")' };
  }
  const entries: BaselineEntry[] = [];
  for (const e of raw.issues as Record<string, unknown>[]) {
    if (typeof e?.["rule"] !== "string" || typeof e["fingerprint"] !== "string") return { error: "every baseline entry needs rule and fingerprint" };
    entries.push({ rule: e["rule"], pointer: String(e["pointer"] ?? ""), fingerprint: e["fingerprint"], message: String(e["message"] ?? "") });
  }
  return { baseline: { api: raw.api, entries } };
}

/** The same name for a rule in each version of a format: a description that moves to a newer one keeps what was accepted. */
export function versionless(namespaces: readonly string[] = []): (rule: string) => string {
  return (rule) => {
    const slash = rule.indexOf("/");
    return namespaces.includes(rule.slice(0, slash)) ? rule.slice(slash) : rule;
  };
}

/**
 * Mark issues present in the baseline (matched by fingerprint, as a multiset; then, for a rule whose name has
 * another version, by what the fingerprint is made of). Entries no longer found are "fixed" (FR-BL-2).
 */
export function applyBaseline(issues: readonly Issue[], baseline: Baseline, nameOf: (rule: string) => string = (r) => r): { issues: Issue[]; fixed: BaselineEntry[] } {
  const remaining = new Map<string, BaselineEntry[]>();
  for (const e of baseline.entries) {
    const list = remaining.get(e.fingerprint);
    if (list === undefined) remaining.set(e.fingerprint, [e]);
    else list.push(e);
  }
  const known = new Set<Issue>();
  const take = (i: Issue, list: BaselineEntry[] | undefined) => {
    if (list?.pop() !== undefined) known.add(i);
  };
  const mine = issues.filter((i) => i.api === baseline.api);
  for (const i of mine) take(i, remaining.get(i.fingerprint));
  const left = [...remaining.values()].flat().filter((e) => nameOf(e.rule) !== e.rule);
  if (left.length > 0) {
    const keyOf = (rule: string, pointer: string, message: string) => JSON.stringify([nameOf(rule), pointer, message]);
    const renamed = new Map<string, BaselineEntry[]>();
    for (const e of left) renamed.set(keyOf(e.rule, e.pointer, e.message), [...(renamed.get(keyOf(e.rule, e.pointer, e.message)) ?? []), e]);
    for (const i of mine) {
      if (known.has(i)) continue;
      const found = renamed.get(keyOf(i.ruleId, i.location.pointer, i.message));
      const e = found?.findIndex((x) => x.rule !== i.ruleId) ?? -1;
      if (e < 0) continue;
      const [entry] = (found as BaselineEntry[]).splice(e, 1) as [BaselineEntry];
      const list = remaining.get(entry.fingerprint) as BaselineEntry[];
      list.splice(list.indexOf(entry), 1);
      known.add(i);
    }
  }
  const out = issues.map((i) => {
    if (!known.has(i)) return i;
    // A waived issue still accounts for its baseline entry (it isn't fixed); the waiver wins for display.
    return i.suppressed !== undefined ? i : { ...i, suppressed: { kind: "baseline" } satisfies Suppression };
  });
  return { issues: out, fixed: [...remaining.values()].flat() };
}

// ---------------------------------------------------------------------------
// Waivers (FR-WV-1..3)

export interface Waiver {
  readonly rule: string;
  /** API the waiver applies to; all APIs when omitted. */
  readonly api?: string;
  /** JSON pointer; issues at this node or below are waived. */
  readonly pointer: string;
  /** Path of the file it is for, from the project's folder. Needed for files that are deployed with the API, such as Kong's plugins. */
  readonly file?: string;
  readonly reason: string;
  readonly owner?: string;
  /** YYYY-MM-DD; the waiver stops applying after this day. */
  readonly expires?: string;
  /** Where the waiver is declared, for reports. */
  readonly source: string;
}

export interface WaiverProblem {
  readonly source: string;
  readonly message: string;
  /** For a waiver in a description: where it is. */
  readonly at?: { readonly uri: string; readonly start: Position };
}

/** An acknowledged breaking change (FR-BC-4): a waivers-file entry with `change` instead of `rule`. */
export interface ChangeWaiver {
  /** Change kind (e.g. "operation-removed"), or "*". */
  readonly kind: string;
  /** Exact change subject, or a prefix ending in "*". */
  readonly subject: string;
  readonly api?: string;
  readonly reason: string;
  readonly owner?: string;
  readonly expires?: string;
  readonly source: string;
}

const WAIVER_FIELDS = ["rule", "api", "pointer", "file", "reason", "owner", "expires"];
const CHANGE_FIELDS = ["change", "api", "subject", "reason", "owner", "expires"];
const INLINE_FIELDS = ["rule", "reason", "owner", "expires"];

/** Names in a description can be as long as it is, and one waiver can be in thousands of places. */
const LONGEST_NAME = 60;
const MOST_PROBLEMS = 20;

/** A name from a description on one line, without codes that a terminal or a build log would act on. */
const quoted = (name: string) => `"${escaped(name.length > LONGEST_NAME ? `${name.slice(0, LONGEST_NAME)}…` : name)}"`;
const escaped = (text: string) => text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

/** The value of an entry. An API can be called 2024.10, which is a number in YAML: its name is what is written. */
function entryOf(item: Node, text: string): Record<string, unknown> {
  const value = toValue(item);
  // `- ` alone is null
  if (typeof value !== "object" || value === null) return {};
  const entry = value as Record<string, unknown>;
  for (const key of ["api", "owner"]) {
    if (typeof entry[key] !== "number") continue;
    const { start, end } = (get(item, key) as Node).range;
    entry[key] = text.slice(start, end);
  }
  return entry;
}

/** What is wrong with the fields of an entry. One that does nothing would accept more than its author meant, or for longer. */
function fieldProblem(entry: Readonly<Record<string, unknown>>, known: readonly string[]): string | undefined {
  for (const key of Object.keys(entry)) {
    if (known.includes(key)) continue;
    if (known === INLINE_FIELDS && WAIVER_FIELDS.includes(key)) return `"${key}" is only for the waivers file: a waiver in a description is for the place that it is in`;
    const near = closest(key, known);
    return `unknown field ${quoted(key)}; ${near.length > 0 ? `did you mean ${near.map((n) => `"${n}"`).join(" or ")}?` : `it takes ${known.join(", ")}`}`;
  }
  const { api, owner } = entry;
  if (api === null || api === "") return "api is empty; leave it out if this is for every API";
  if (api !== undefined && typeof api !== "string") return "api must be the name of one API";
  if (owner !== undefined && owner !== null && typeof owner !== "string") return "owner must be text";
  return undefined;
}

/** Whether a text is a day that exists, as YYYY-MM-DD. */
function isDate(text: string): boolean {
  const [, y, m, d] = (/^(\d{4})-(\d{2})-(\d{2})$/.exec(text) ?? []).map(Number);
  if (y === undefined || m === undefined || d === undefined) return false;
  const leap = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
  return d >= 1 && d <= ([31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1] ?? 0);
}

/** Parse a waivers file: a list of waivers and of accepted breaking changes (docs/configuration.md). */
export function parseWaivers(text: string, uri: string): { waivers: Waiver[]; changes: ChangeWaiver[]; problems: WaiverProblem[] } {
  const parsed = /\.json$/i.test(uri) ? parseJson(text, uri) : parseYaml(text, uri);
  if (parsed.doc === undefined || parsed.diagnostics.length > 0) {
    return { waivers: [], changes: [], problems: [{ source: uri, message: parsed.diagnostics[0]?.message ?? "could not be read" }] };
  }
  const { root, text: written } = parsed.doc;
  if (!isArray(root)) return { waivers: [], changes: [], problems: [{ source: uri, message: "the waivers file must be a list" }] };

  // Entries with `change:` acknowledge breaking changes; the rest waive rule issues.
  const changes: ChangeWaiver[] = [];
  const problems: WaiverProblem[] = [];
  const ruleItems: Node[] = [];
  const indexOf = new Map<Node, number>();
  root.items.forEach((item, i) => {
    const e = entryOf(item, written);
    if (!("change" in e)) {
      ruleItems.push(item);
      indexOf.set(item, i);
      return;
    }
    const where = `${uri} [${i}]`;
    if (typeof e["change"] !== "string") return void problems.push({ source: where, message: "change must be a change kind, e.g. operation-removed" });
    if (typeof e["subject"] !== "string") return void problems.push({ source: where, message: "an acknowledged change needs the subject printed by apiward diff" });
    if (typeof e["reason"] !== "string" || e["reason"].trim() === "") return void problems.push({ source: where, message: "an acknowledged change needs a reason" });
    const wrong = fieldProblem(e, CHANGE_FIELDS);
    if (wrong !== undefined) return void problems.push({ source: where, message: wrong });
    const expires = e["expires"];
    if (expires !== undefined && !(typeof expires === "string" && isDate(expires))) {
      return void problems.push({ source: where, message: "expires must be a date that exists, like 2027-03-31" });
    }
    changes.push({
      kind: e["change"],
      subject: e["subject"],
      reason: e["reason"],
      source: where,
      ...(typeof e["api"] === "string" ? { api: e["api"] } : {}),
      ...(typeof e["owner"] === "string" ? { owner: e["owner"] } : {}),
      ...(typeof expires === "string" ? { expires } : {}),
    });
  });
  const rules = waiversFrom({ ...root, items: ruleItems }, written, uri, undefined, undefined, (i) => indexOf.get(ruleItems[i] as Node) ?? i);
  return { waivers: rules.waivers, changes, problems: [...problems, ...rules.problems] };
}

/** Inline `x-apiward-waive` entries anywhere in an API's documents (pointer = the node they sit on). */
export function inlineWaivers(docs: Iterable<Document>, api: string): { waivers: Waiver[]; problems: WaiverProblem[] } {
  const waivers: Waiver[] = [];
  const problems: WaiverProblem[] = [];
  let more = 0;
  for (const doc of docs) {
    if (!doc.text.includes("x-apiward-waive")) continue;
    const path: PointerSegment[] = [];
    const scan = (node: Node): void => {
      if (isObject(node)) {
        for (const e of node.entries) {
          if (e.key === "x-apiward-waive") {
            const pointer = encodePointer(path);
            const r = isArray(e.value)
              ? waiversFrom(e.value, doc.text, `${doc.uri}#${pointer}/x-apiward-waive`, pointer, api)
              : { waivers: [], problems: [{ source: `${doc.uri}#${pointer}`, message: "x-apiward-waive must be a list" }] };
            for (const w of r.waivers) waivers.push(w);
            const kept = r.problems.slice(0, MOST_PROBLEMS - problems.length);
            more += r.problems.length - kept.length;
            for (const p of kept) problems.push({ message: p.message, source: escaped(p.source), at: { uri: doc.uri, start: positionAt(doc, e.keyRange.start) } });
            continue;
          }
          path.push(e.key);
          scan(e.value);
          path.pop();
        }
      } else if (isArray(node)) {
        node.items.forEach((item, i) => {
          path.push(i);
          scan(item);
          path.pop();
        });
      }
    };
    scan(doc.root);
  }
  const last = problems.at(-1);
  if (more > 0 && last !== undefined) problems.push({ ...last, message: `and ${more} more like these` });
  return { waivers, problems };
}

function waiversFrom(list: Node, text: string, source: string, pointer: string | undefined, api: string | undefined, index: (i: number) => number = (i) => i) {
  const waivers: Waiver[] = [];
  const problems: WaiverProblem[] = [];
  const items = isArray(list) ? list.items : [];
  items.forEach((item, i) => {
    const w = entryOf(item, text);
    const where = `${source} [${index(i)}]`;
    const p = pointer ?? w["pointer"];
    if (typeof w["rule"] !== "string") return problems.push({ source: where, message: "a waiver needs a rule" });
    if (typeof p !== "string") return problems.push({ source: where, message: "a waiver needs a pointer" });
    if (typeof w["reason"] !== "string" || w["reason"].trim() === "") return problems.push({ source: where, message: "a waiver needs a reason" });
    const wrong = fieldProblem(w, pointer === undefined ? WAIVER_FIELDS : INLINE_FIELDS);
    if (wrong !== undefined) return problems.push({ source: where, message: wrong });
    const expires = w["expires"];
    if (expires !== undefined && !(typeof expires === "string" && isDate(expires))) {
      return problems.push({ source: where, message: "expires must be a date that exists, like 2027-03-31" });
    }
    if (w["file"] !== undefined && typeof w["file"] !== "string") return problems.push({ source: where, message: "file must be a path, such as kong/plugins.yaml" });
    waivers.push({
      rule: w["rule"],
      ...(typeof w["file"] === "string" && pointer === undefined ? { file: w["file"] } : {}),
      ...((api ?? w["api"]) !== undefined ? { api: String(api ?? w["api"]) } : {}),
      pointer: p,
      reason: w["reason"],
      ...(typeof w["owner"] === "string" ? { owner: w["owner"] } : {}),
      ...(typeof expires === "string" ? { expires } : {}),
      source: where,
    });
    return undefined;
  });
  return { waivers, problems };
}

/**
 * Suppress waived issues. Expired waivers no longer apply; they're returned so
 * reports can say so (FR-WV-2). `today` is YYYY-MM-DD from the host clock. An issue in one
 * of the `companions` is only waived by name of the file: `/plugins/0` is in each of them,
 * and what the description excuses in itself isn't about them.
 */
export function applyWaivers(
  issues: readonly Issue[],
  waivers: readonly Waiver[],
  today: string,
  nameOf: (rule: string) => string = (r) => r,
  files: { readonly root?: string | undefined; readonly companions?: ReadonlySet<string> } = {},
): { issues: Issue[]; expired: Waiver[]; unused: Waiver[] } {
  const uriOf = new Map(waivers.map((w) => [w, w.file === undefined ? undefined : resolveUri(files.root ?? w.source, w.file)]));
  const used = new Set<Waiver>();
  const expired = new Set<Waiver>();
  const out = issues.map((i) => {
    if (i.suppressed !== undefined) return i;
    for (const w of waivers) {
      if ((w.rule !== i.ruleId && nameOf(w.rule) !== nameOf(i.ruleId)) || (w.api !== undefined && w.api !== i.api)) continue;
      if (w.file === undefined ? files.companions?.has(i.location.uri) : uriOf.get(w) !== i.location.uri) continue;
      const p = i.location.pointer;
      if (!(p === w.pointer || p.startsWith(w.pointer === "" ? "/" : `${w.pointer}/`))) continue;
      if (w.expires !== undefined && w.expires < today) {
        expired.add(w);
        continue;
      }
      used.add(w);
      const s: Suppression = {
        kind: "waiver",
        reason: w.reason,
        source: w.source,
        ...(w.owner !== undefined ? { owner: w.owner } : {}),
        ...(w.expires !== undefined ? { expires: w.expires } : {}),
      };
      return { ...i, suppressed: s };
    }
    return i;
  });
  return { issues: out, expired: [...expired], unused: waivers.filter((w) => !used.has(w) && !expired.has(w)) };
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
