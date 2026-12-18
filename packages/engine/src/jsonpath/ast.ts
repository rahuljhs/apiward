import type { ScalarValue } from "../model.ts";

/** A JSONPath query (RFC 9535 §2.1): `$…` (root) or `@…` (current node, filters only). */
export interface JsonPathQuery {
  readonly kind: "query";
  readonly root: "$" | "@";
  readonly segments: readonly Segment[];
  /** Offset of the query in the expression (for error messages). */
  readonly offset: number;
}

export interface Segment {
  /** `..` segment: applies its selectors to the node and all its descendants. */
  readonly descendant: boolean;
  readonly selectors: readonly Selector[];
  /** Bracketed selection with whitespace inside `[ ]`: allowed in general, but not in singular queries (§2.3.5.1). */
  readonly spaced?: true;
}

export type Selector = NameSelector | WildcardSelector | IndexSelector | SliceSelector | FilterSelector;

export interface NameSelector {
  readonly kind: "name";
  readonly name: string;
}
export interface WildcardSelector {
  readonly kind: "wildcard";
}
export interface IndexSelector {
  readonly kind: "index";
  readonly index: number;
}
export interface SliceSelector {
  readonly kind: "slice";
  readonly start?: number;
  readonly end?: number;
  readonly step?: number;
}
export interface FilterSelector {
  readonly kind: "filter";
  readonly expr: LogicalExpr;
}

export type LogicalExpr = OrExpr | AndExpr | NotExpr | TestExpr | CompareExpr;

export interface OrExpr {
  readonly kind: "or";
  readonly items: readonly LogicalExpr[];
}
export interface AndExpr {
  readonly kind: "and";
  readonly items: readonly LogicalExpr[];
}
export interface NotExpr {
  readonly kind: "not";
  readonly expr: LogicalExpr;
}
/** Existence test: a query (non-empty result) or a function returning LogicalType/NodesType. */
export interface TestExpr {
  readonly kind: "test";
  readonly target: JsonPathQuery | FunctionCall;
}

export type ComparisonOp = "==" | "!=" | "<" | "<=" | ">" | ">=";

export interface CompareExpr {
  readonly kind: "compare";
  readonly op: ComparisonOp;
  readonly left: Comparable;
  readonly right: Comparable;
}

export interface Literal {
  readonly kind: "literal";
  readonly value: ScalarValue;
}

/** Literal, singular query, or a function returning ValueType. */
export type Comparable = Literal | JsonPathQuery | FunctionCall;

export type FunctionArg = Literal | JsonPathQuery | FunctionCall | LogicalExpr;

/**
 * RFC 9535's five functions, plus two function extensions (§2.4) for API rules:
 * `key(@)`, the member name or array index a node sits under, and `type(@)`, its JSON type.
 */
export type FunctionName = "length" | "count" | "match" | "search" | "value" | "key" | "type";

export interface FunctionCall {
  readonly kind: "call";
  readonly name: FunctionName;
  readonly args: readonly FunctionArg[];
}

/** RFC 9535 §2.4.1 type system. */
export type JsonPathType = "value" | "logical" | "nodes";

export const FUNCTIONS: Readonly<Record<FunctionName, { readonly params: readonly JsonPathType[]; readonly result: JsonPathType }>> = {
  length: { params: ["value"], result: "value" },
  count: { params: ["nodes"], result: "value" },
  match: { params: ["value", "value"], result: "logical" },
  search: { params: ["value", "value"], result: "logical" },
  value: { params: ["nodes"], result: "value" },
  key: { params: ["nodes"], result: "value" },
  type: { params: ["nodes"], result: "value" },
};

/** A singular query selects at most one node: only name and index selectors, no descendants (§2.3.5.1). */
export function isSingular(q: JsonPathQuery): boolean {
  return q.segments.every(
    (s) => !s.descendant && s.spaced === undefined && s.selectors.length === 1 && (s.selectors[0]?.kind === "name" || s.selectors[0]?.kind === "index"),
  );
}
