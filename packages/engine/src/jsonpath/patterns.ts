import type { FunctionArg, JsonPathQuery, LogicalExpr } from "./ast.ts";
import { translate } from "./iregexp.ts";

/** What is wrong with a pattern in a query. With `invalid`, it can never match anything. */
export interface PatternProblem {
  readonly invalid: boolean;
  readonly message: string;
}

/**
 * The patterns of `match()` and `search()` that can't do what was meant. RFC 9535 says that an invalid one just doesn't
 * match, and `^` and `$` are ordinary characters in I-Regexp (RFC 9485): a query with them selects nothing, silently.
 */
export function patternProblems(query: JsonPathQuery): PatternProblem[] {
  const out: PatternProblem[] = [];
  const left: (LogicalExpr | FunctionArg)[] = [query];
  for (let next = left.pop(); next !== undefined; next = left.pop()) {
    switch (next.kind) {
      case "query":
        for (const s of next.segments) for (const x of s.selectors) if (x.kind === "filter") left.push(x.expr);
        break;
      case "or":
      case "and":
        left.push(...next.items);
        break;
      case "not":
        left.push(next.expr);
        break;
      case "test":
        left.push(next.target);
        break;
      case "compare":
        left.push(next.left, next.right);
        break;
      case "call": {
        left.push(...next.args);
        const pattern = next.args[1];
        if ((next.name !== "match" && next.name !== "search") || pattern?.kind !== "literal" || typeof pattern.value !== "string") break;
        const problem = problemOf(next.name, pattern.value);
        if (problem !== undefined) out.push(problem);
      }
    }
  }
  return out.reverse();
}

function problemOf(name: "match" | "search", pattern: string): PatternProblem | undefined {
  if (translate(pattern) === undefined) {
    return { invalid: true, message: `${name}() can never match with the pattern '${pattern}': it isn't a valid I-Regexp (RFC 9485), which has no \\d, \\w, \\s, \\b, lazy quantifiers or groups that start with (?. Write [0-9] for \\d and [A-Za-z0-9_] for \\w` };
  }
  const anchors = anchorsIn(pattern);
  if (anchors.length === 0) return undefined;
  return { invalid: false, message: `${anchors.map((c) => `"${c}"`).join(" and ")} in the pattern '${pattern}' ${anchors.length > 1 ? "are ordinary characters" : "is an ordinary character"} here, not the start or end of the text. match() compares the whole text, such as match(key(@), 'am.*'), and search() any part of it. If you mean the character, write ${anchors.map((c) => (c === "^" ? "\\^" : "[$]")).join(" and ")}` };
}

/** `^` where a branch starts and `$` where one ends, which is where other dialects have their anchors. */
function anchorsIn(pattern: string): string[] {
  const found = new Set<string>();
  let inClass = false;
  let starts = true;
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i] as string;
    const next = pattern[i + 1];
    if (c === "\\") {
      i++;
      starts = false;
    } else if (inClass) inClass = c !== "]";
    else {
      if (c === "^" && starts) found.add(c);
      if (c === "$" && (next === undefined || next === "|" || next === ")")) found.add(c);
      inClass = c === "[";
      starts = c === "(" || c === "|";
    }
  }
  return [...found].sort().reverse();
}
