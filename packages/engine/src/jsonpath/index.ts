/**
 * RFC 9535 JSONPath over the shared node tree.
 *
 * Phase 2 evaluates queries directly. Phase 3 adds a compiler that turns a
 * query into matchers the single-pass walker runs during its one walk
 * (ADR 0005); `SelectorPlan` reserves that shape.
 */
import type { Node, PointerSegment } from "../model.ts";
import type { JsonPathQuery } from "./ast.ts";
import { evaluate } from "./evaluate.ts";
import type { Match } from "./evaluate.ts";
import { parseJsonPath, type JsonPathSyntaxError } from "./parser.ts";

export * from "./ast.ts";
export { parseJsonPath, type JsonPathSyntaxError, type ParseJsonPathResult } from "./parser.ts";
export { evaluateAcross, type FollowRef, type Match, type PlacedMatch } from "./evaluate.ts";
export { patternProblems, type PatternProblem } from "./patterns.ts";
export { translate as translateIRegexp } from "./iregexp.ts";

export class JsonPathError extends Error {
  readonly offset: number;
  constructor(error: JsonPathSyntaxError) {
    super(error.message);
    this.name = "JsonPathError";
    this.offset = error.offset;
  }
}

/** Run a query (parsed or as text) against a tree. Throws JsonPathError on invalid syntax. */
export function queryJsonPath(query: JsonPathQuery | string, root: Node): Match[] {
  let ast: JsonPathQuery;
  if (typeof query === "string") {
    const parsed = parseJsonPath(query);
    if ("error" in parsed) throw new JsonPathError(parsed.error);
    ast = parsed.ast;
  } else {
    ast = query;
  }
  return evaluate(ast, root);
}

/** RFC 9535 §2.7 normalized path, e.g. `$['paths']['/pets'][0]`. */
export function normalizedPath(path: readonly PointerSegment[]): string {
  let out = "$";
  for (const seg of path) {
    if (typeof seg === "number") {
      out += `[${seg}]`;
      continue;
    }
    let name = "";
    for (const ch of seg) {
      const c = ch.codePointAt(0)!;
      if (c === 0x27) name += "\\'";
      else if (c === 0x5c) name += "\\\\";
      else if (c === 0x08) name += "\\b";
      else if (c === 0x0c) name += "\\f";
      else if (c === 0x0a) name += "\\n";
      else if (c === 0x0d) name += "\\r";
      else if (c === 0x09) name += "\\t";
      else if (c < 0x20) name += `\\u${c.toString(16).padStart(4, "0")}`;
      else name += ch;
    }
    out += `['${name}']`;
  }
  return out;
}

/**
 * Phase 3 (not implemented yet): a query compiled into matchers that fire
 * during the engine's single typed walk instead of a separate traversal.
 */
export interface SelectorPlan {
  readonly query: JsonPathQuery;
}
