import type { Fix } from "./fix.ts";
import type { ApiGraph, Concept, Target } from "./format.ts";
import type { Category, Severity } from "./issue.ts";
import type { Document, Node, PointerSegment } from "./model.ts";

/** A severity, or one per context (`{ dev: "warn", ci: "error" }`), FR-RU-5. */
export type SeveritySetting = Severity | "off" | Readonly<Record<string, Severity | "off">>;

export interface RuleMeta {
  /** Stable ID, `<namespace>/<name>` (FR-RU-13). */
  readonly id: string;
  readonly category: Category;
  readonly severity: SeveritySetting;
  /** Why the rule exists, in plain language (shown with every issue). */
  readonly why: string;
  /** What to do about it, in a sentence or two. */
  readonly howToFix?: string;
  /** Spec section or rule documentation URL. */
  readonly docs: string;
  /** Formats the rule applies to; omit for all (ADR 0007). */
  readonly formats?: readonly string[];
  /** Versions of the format it applies to, such as "3.1", or "3" for all that start with it; omit for all. */
  readonly versions?: readonly string[];
  /** Compliance rules are locked: they can be waived, never turned off (FR-SC-5). */
  readonly locked?: boolean;
}

/** Where the walker currently is: always a physical location in a source file. */
export interface Visit {
  readonly doc: Document;
  /** The visited node. */
  readonly node: Node;
  readonly pointer: readonly PointerSegment[];
  /** Semantic type of the node, e.g. "Operation". */
  readonly type: string;
  /** Set when the visit is for a shared concept (`concept:<name>` visitors). */
  readonly concept?: Concept;
  /** Semantic types of the ancestors, outermost first (excluding this node). */
  readonly ancestors: readonly Ancestor[];
  /** The last of `ancestors`, without listing them all. */
  readonly parent?: Ancestor | undefined;
}

export interface Ancestor {
  readonly type: string;
  readonly node: Node;
  /** Where the next one down is in `node`. */
  readonly key: PointerSegment;
}

export interface Report {
  readonly message: string;
  /** Node to point at; defaults to the visited node. */
  readonly node?: Node;
  /** Pointer for `node` when it differs from the visited one (relative segments appended). */
  readonly path?: readonly PointerSegment[];
  /** Report on the key of this object entry rather than its value. */
  readonly onKey?: string;
  /** Ways to fix it, best first. Only called when someone asks (an editor's quick fixes). */
  readonly fixes?: () => readonly Fix[];
}

export interface RuleContext {
  /** Severity context of this run (dev, ci, …). */
  readonly context: string;
  readonly api: { readonly id: string; readonly format: string; readonly version: string };
  readonly graph: ApiGraph;
  /** Report an issue at the current visit (or at a node under it). */
  report(visit: Visit, report: Report): void;
  /**
   * Report an issue at a specific document location. `detail` is shown after the message but isn't part of the
   * fingerprint: for what helps to understand the problem and can change while it stays the same one.
   */
  reportAt(doc: Document, pointer: readonly PointerSegment[], node: Node, message: string, keyOf?: string, fixes?: () => readonly Fix[], detail?: string): void;
  /** Resolve a reference node (e.g. `{ $ref }`) to its target, if possible. */
  resolve(doc: Document, node: Node): Target | undefined;
  /** Resolve a named definition (GraphQL type name, OpenAPI component name); undefined if the format has none. */
  resolveName(name: string): Target | undefined;
}

export type VisitFn = (node: Node, visit: Visit) => void;

export interface RuleVisitors {
  /**
   * Called for nodes of the given semantic type ("Operation"), or of a shared concept
   * ("concept:Field", any format that maps it; `visit.concept` is set).
   */
  readonly visit: Readonly<Record<string, VisitFn>>;
  /**
   * Called for every reference node (before it is followed), with its expected type. `key` is where the reference is
   * in a node that has more than that (OpenAPI `$dynamicRef`).
   */
  readonly reference?: (node: Node, ref: string, visit: Visit, target: Target | undefined, key?: string) => void;
  /** Called once after the walk, for rules that aggregate (e.g. uniqueness). */
  readonly end?: () => void;
  /**
   * Called after `end`, awaited before the API's issues are collected. For rules whose
   * work happens elsewhere (Tier 3 rules in a host sandbox); report through the context.
   */
  readonly endAsync?: () => Promise<void>;
}

export interface Rule {
  readonly meta: RuleMeta;
  /** URI of the file that has it, for a rule that isn't built in. */
  readonly source?: string;
  /** Also looks at the files that are deployed with the API (`companions`). Those of a built-in pack: see `readsCompanions`. */
  readonly readsCompanions?: true;
  /** Called once per API per run; keep per-run state in the closure. */
  create(ctx: RuleContext): RuleVisitors;
}

/** Resolve a severity setting for a context; "off" means the rule doesn't run. */
export function severityFor(setting: SeveritySetting, context: string): Severity | "off" {
  if (typeof setting === "string") return setting;
  return setting[context] ?? setting["dev"] ?? "warn";
}
