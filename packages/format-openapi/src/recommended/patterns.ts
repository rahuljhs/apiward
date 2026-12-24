import { patternProblem, type Rule } from "@apiward/engine";
import { patternVisitor, unportable } from "../rules/patterns.ts";
import type { Family } from "../types.ts";
import { recommendedMeta } from "./meta.ts";

export const patternPortable = (family: Family): Rule => ({
  meta: recommendedMeta(
    "pattern-portable",
    "design",
    "warn",
    "Go and Rust have no lookaheads, lookbehinds or back references in regular expressions, so servers, generated clients and tools of AI agents in these languages refuse such a pattern, sometimes with the whole API. JSON Schema advises against them too.",
  ),
  create: (ctx) => ({
    visit: patternVisitor(family, (visit, pattern, at) => {
      const what = unportable(pattern);
      // One that can't be read is for pattern-valid
      if (what !== undefined && patternProblem(pattern) === undefined) ctx.report(visit, { ...at, message: `pattern uses ${what}, which not every language has` });
    }),
  }),
});
