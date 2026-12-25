import type { ApiGraph } from "../format.ts";
import type { Document, Node, PointerSegment } from "../model.ts";
import type { ChangeDetails } from "./details.ts";

/**
 * Breaking-change contract (FR-BC, FR-FMT-7, architecture §3.6).
 *
 * A format pack finds *what* changed and says in which direction the changed
 * element flows; the core classifies it from the change kind's rule for that
 * direction, applies lineage policy (FR-BC-3) and acknowledgements (FR-BC-4),
 * and reports it.
 */

/** Which way data flows through the changed element. */
export type ChangeDirection = "input" | "output" | "both" | "none";

/** `breaking` fails CI within one API version; `risky` warns; `safe` is informational. */
export type ChangeClass = "breaking" | "risky" | "safe";

export interface ChangeKind {
  /** Stable ID within the format, e.g. "response-property-removed", "field-removed". */
  readonly id: string;
  /** One-line description for docs and `apiward explain`. */
  readonly description: string;
  /**
   * Classification by direction. A single class applies to every direction.
   * Example: "property-type-narrowed" → { input: "breaking", output: "safe", both: "breaking" }.
   */
  readonly classify: ChangeClass | Readonly<Partial<Record<ChangeDirection, ChangeClass>>>;
  /** Why it is (or isn't) breaking, in plain language. */
  readonly why: string;
  /** How to reach the same goal without breaking clients. For changes that can be breaking or risky. */
  readonly instead?: string;
  /** The fields that its changes can have `details` about. Without the field here, they aren't reported. */
  readonly details?: readonly string[];
}

/** One side of a change: where the element is in that revision. */
export interface ChangeSide {
  readonly doc: Document;
  readonly pointer: readonly PointerSegment[];
  readonly node: Node;
}

export interface ChangedText {
  readonly before?: string;
  readonly after?: string;
}

/** A change as found by a format pack, before classification and policy. */
export interface RawChange {
  readonly kind: string;
  readonly direction: ChangeDirection;
  /** Plain-language message, e.g. `Response property "id" was removed from GET /orders 200`. */
  readonly message: string;
  /** Location in the base revision (missing for additions). */
  readonly before?: ChangeSide;
  /** Location in the new revision (missing for removals). */
  readonly after?: ChangeSide;
  /**
   * Stable identity of the changed element, independent of line numbers, e.g.
   * "GET /orders 200 application/json $.id" or "Query.orders(status)". Used by
   * acknowledgements (FR-BC-4) and changelogs (FR-BC-5).
   */
  readonly subject: string;
  /**
   * What the change belongs to, for grouping in changelogs, e.g. "GET /orders/{id}"
   * or "type Query". Omit for API-wide changes.
   */
  readonly group?: string;
  /**
   * Set when the edit is inside a shared element (e.g. a component schema): how to
   * describe it there. Changes with the same kind, direction and shared subject are
   * one edit seen in several places, and are reported as one.
   */
  readonly shared?: { readonly message: string; readonly subject: string; readonly group: string };
  /** The whole texts, when a text changed. */
  readonly text?: ChangedText;
  /** The old and the new value, where both are clear. From `detailsOf`. */
  readonly details?: ChangeDetails;
}

export interface DiffInput {
  readonly before: ApiGraph;
  readonly after: ApiGraph;
  readonly beforeVersion: string;
  readonly afterVersion: string;
  /** Also find changed summaries and descriptions. */
  readonly descriptions?: boolean;
}

export interface ChangeCatalog {
  readonly kinds: readonly ChangeKind[];
  /** Find all semantic changes between two assembled revisions of one API. */
  diff(input: DiffInput): RawChange[];
}

/**
 * Resolve a kind's class for a direction (ADR 0009 item 7):
 * - a direction the kind lists wins;
 * - "none" (the element carries no request or response data) defaults to "safe":
 *   nothing a client sends or receives changed shape;
 * - "input" / "output" fall back to "both", then to "breaking" (unknown impact on a
 *   payload is treated as breaking until the catalog says otherwise).
 */
export function classify(kind: ChangeKind, direction: ChangeDirection): ChangeClass {
  const c = kind.classify;
  if (typeof c === "string") return c;
  const listed = c[direction];
  if (listed !== undefined) return listed;
  if (direction === "none") return "safe";
  return c.both ?? "breaking";
}
