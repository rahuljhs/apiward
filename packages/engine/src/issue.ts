import type { Position } from "./model.ts";
import type { Trace } from "./trace.ts";

export type Severity = "error" | "warn" | "info" | "hint";

export type Category =
  | "syntax"
  | "compliance"
  | "security"
  | "design"
  | "naming"
  | "docs"
  | "governance"
  | "lifecycle";

/** Where an issue is, always in the original source file (FR-OUT-2). */
export interface Location {
  readonly uri: string;
  /** JSON pointer (or a format's own path) of the node the issue is about. */
  readonly pointer: string;
  readonly range: { readonly start: Position; readonly end: Position };
}

export interface Issue {
  readonly ruleId: string;
  readonly severity: Severity;
  readonly category: Category;
  readonly message: string;
  /** Why it matters, in plain language. */
  readonly why: string;
  /** What to do about it, in a sentence or two. */
  readonly howToFix?: string;
  /** Spec section or rule documentation URL. */
  readonly docs: string;
  readonly api: string;
  readonly format: string;
  readonly location: Location;
  readonly fingerprint: string;
  /** Set when a baseline or waiver accepts this issue: reported, but never fails the run. */
  readonly suppressed?: Suppression;
  /** Which operations lead to it, and through which references. Only if it was asked for (`CheckOptions.trace`). */
  readonly trace?: Trace;
}

/** Why an issue doesn't count (FR-BL-2, FR-WV-1). */
export interface Suppression {
  readonly kind: "baseline" | "waiver";
  readonly reason?: string;
  readonly owner?: string;
  readonly expires?: string;
  /** Where the waiver is declared. */
  readonly source?: string;
}

export const SEVERITY_ORDER: Record<Severity, number> = { error: 0, warn: 1, info: 2, hint: 3 };

/** Deterministic order (NFR-DET-1): API → file → position → rule → message. */
export function compareIssues(a: Issue, b: Issue): number {
  return (
    cmp(a.api, b.api) ||
    cmp(a.location.uri, b.location.uri) ||
    a.location.range.start.line - b.location.range.start.line ||
    a.location.range.start.column - b.location.range.start.column ||
    cmp(a.ruleId, b.ruleId) ||
    cmp(a.message, b.message)
  );
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Stable fingerprint (architecture §3.7): rule + API + pointer + message, without the detail that a rule adds to it.
 * Never includes line numbers, so unrelated edits don't change it.
 * FNV-1a, 64-bit, hex: deterministic and dependency-free.
 */
export function fingerprint(parts: readonly string[]): string {
  // 64-bit FNV-1a in two 32-bit halves (hi:lo); same output as the BigInt version, no BigInt allocation.
  // prime = 2^40 + 0x1b3, so x * prime mod 2^64 = x * 0x1b3 + ((lo << 8) << 32).
  let hi = 0xcbf29ce4;
  let lo = 0x84222325;
  const step = (byte: number) => {
    lo ^= byte;
    const t = (lo >>> 0) * 0x1b3;
    const carry = Math.floor(t / 4294967296);
    hi = (Math.imul(hi, 0x1b3) + carry + (lo << 8)) >>> 0;
    lo = t >>> 0;
  };
  for (const part of parts) {
    for (let i = 0; i < part.length; i++) step(part.charCodeAt(i));
    step(0x1f); // separator
  }
  return hi.toString(16).padStart(8, "0") + lo.toString(16).padStart(8, "0");
}

export interface Advice {
  readonly why: string;
  readonly howToFix?: string;
}

/** What to say once for each rule. One that is for several formats can have a text for each, on lines of their own. */
export function adviceOf(issues: Iterable<Pick<Issue, "ruleId" | "why" | "howToFix">>): ReadonlyMap<string, Advice> {
  const all = new Map<string, { readonly why: Set<string>; readonly howToFix: Set<string> }>();
  for (const { ruleId, why, howToFix } of issues) {
    let known = all.get(ruleId);
    if (known === undefined) all.set(ruleId, (known = { why: new Set(), howToFix: new Set() }));
    if (why) known.why.add(why);
    if (howToFix !== undefined) known.howToFix.add(howToFix);
  }
  return new Map([...all].map(([id, a]) => [id, { why: [...a.why].join("\n"), ...(a.howToFix.size > 0 ? { howToFix: [...a.howToFix].join("\n") } : {}) }]));
}
