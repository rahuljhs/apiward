import type { Fix, Rule, RuleContext, RuleMeta } from "@apiward/engine";
import { HOW_TO_FIX } from "./advice.ts";
import { schemaModel, type Loc, type SchemaModel } from "../model.ts";

const SPEC = "https://spec.graphql.org/September2025/";

/** Metadata for a locked GraphQL type-system validation rule (anchors checked against the published spec). */
export function meta(name: string, anchor: string, why: string): RuleMeta {
  return {
    id: `graphql/${name}`,
    category: "compliance",
    severity: "error",
    locked: true,
    formats: ["graphql"],
    why,
    howToFix: HOW_TO_FIX[name] as string,
    docs: `${SPEC}#${anchor}`,
  };
}

export type Report = (loc: Loc, message: string, fixes?: () => readonly Fix[]) => void;

/**
 * GraphQL validation is schema-wide (names resolve across files), so these
 * rules check the merged model once, after the walk.
 */
export function schemaRule(m: RuleMeta, check: (model: SchemaModel, report: Report) => void): Rule {
  return {
    meta: m,
    create: (ctx: RuleContext) => ({
      visit: {},
      end: () => {
        const report: Report = (loc, message, fixes) =>
          loc.key !== undefined && loc.parent !== undefined
            ? ctx.reportAt(loc.doc, loc.pointer.slice(0, -1), loc.parent, message, loc.key, fixes)
            : ctx.reportAt(loc.doc, loc.pointer, loc.node, message, undefined, fixes);
        check(schemaModel(ctx.graph), report);
      },
    }),
  };
}
