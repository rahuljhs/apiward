import { get, isObject, isString, patternProblem, type Node, type PointerSegment, type Rule, type Visit, type VisitFn } from "@apiward/engine";
import type { Family } from "../types.ts";
import { complianceMeta } from "./meta.ts";

/** Calls `found` for each regular expression of an API: `pattern`, and the names in `patternProperties`. */
export function patternVisitor(family: Family, found: (visit: Visit, pattern: string, at: { readonly node: Node; readonly path: readonly PointerSegment[] }) => void): Readonly<Record<string, VisitFn>> {
  const pattern = (owner: Node, visit: Visit) => {
    const p = get(owner, "pattern");
    if (isString(p)) found(visit, p.value, { node: p, path: ["pattern"] });
  };
  if (family === "2.0") return { Schema: pattern, Parameter: pattern, Items: pattern, Header: pattern };
  if (family === "3.0") return { Schema: pattern };
  return {
    Schema: (schema: Node, visit: Visit) => {
      pattern(schema, visit);
      const names = get(schema, "patternProperties");
      if (isObject(names)) for (const { key, value } of names.entries) found(visit, key, { node: value, path: ["patternProperties", key] });
    },
  };
}

/** The specifications say that a pattern SHOULD be a valid ECMA-262 regular expression, so this is a warning. */
export function patternValid(family: Family): Rule {
  return {
    meta: complianceMeta(
      family,
      "pattern-valid",
      "schema-object",
      "A pattern that isn't a regular expression can't be checked: servers, generated clients and mocks fail on it, or let every value through.",
      { severity: "warn" },
    ),
    create: (ctx) => ({
      visit: patternVisitor(family, (visit, pattern, at) => {
        const problem = patternProblem(pattern);
        if (problem !== undefined) ctx.report(visit, { ...at, message: `pattern isn't a valid regular expression: ${problem}` });
      }),
    }),
  };
}

/** What a pattern has that engines without backtracking lack, such as RE2 (Go) and Rust's `regex`. */
export function unportable(pattern: string): string | undefined {
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "\\") {
      const next = pattern[++i] ?? "";
      if (!inClass && (/[1-9]/.test(next) || (next === "k" && pattern[i + 1] === "<"))) return "a back reference";
    } else if (inClass) inClass = c !== "]";
    else if (c === "[") inClass = true;
    else if (c === "(" && pattern[i + 1] === "?") {
      if (/[=!]/.test(pattern[i + 2] ?? "")) return "a lookahead";
      if (pattern[i + 2] === "<" && /[=!]/.test(pattern[i + 3] ?? "")) return "a lookbehind";
    }
  }
  return undefined;
}
