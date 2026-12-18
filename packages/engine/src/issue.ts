import type { Position } from "./model.ts";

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
  /** Spec section or rule documentation URL. */
  readonly docs: string;
  readonly api: string;
  readonly format: string;
  readonly location: Location;
  readonly fingerprint: string;
  /** Set when a baseline or waiver accepts this issue: reported, but never fails the run. */
  readonly suppressed?: Suppression;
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
 * Stable fingerprint (architecture §3.7): rule + API + pointer + message.
 * Never includes line numbers, so unrelated edits don't change it.
 * FNV-1a, 64-bit, hex: deterministic and dependency-free.
 */
export function fingerprint(parts: readonly string[]): string {
  let h = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (const part of parts) {
    for (let i = 0; i < part.length; i++) {
      h ^= BigInt(part.charCodeAt(i));
      h = (h * prime) & mask;
    }
    h ^= 0x1fn; // separator
    h = (h * prime) & mask;
  }
  return h.toString(16).padStart(16, "0");
}
