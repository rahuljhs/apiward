import type { Entry, Fix, Node, Rule, RuleContext, RuleMeta } from "@apiward/engine";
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

export type Report = (loc: Loc, message: string, fixes?: () => readonly Fix[], detail?: string) => void;

const entries = new WeakMap<Node, ReadonlyMap<Node, Entry>>();

/** A name can be there twice: keep the one this is about, so that it is the one that gets marked. */
function onlyEntry(parent: Node, value: Node): Node {
  if (parent.kind !== "object") return parent;
  // A type can have thousands of fields, and each can have a finding
  let known = entries.get(parent);
  if (known === undefined) entries.set(parent, (known = new Map(parent.entries.map((e) => [e.value, e]))));
  const entry = known.get(value);
  return { ...parent, entries: entry === undefined ? [] : [entry] };
}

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
        const report: Report = (loc, message, fixes, detail) =>
          loc.key !== undefined && loc.parent !== undefined
            ? ctx.reportAt(loc.doc, loc.pointer.slice(0, -1), onlyEntry(loc.parent, loc.node), message, loc.key, fixes, detail)
            : ctx.reportAt(loc.doc, loc.pointer, loc.node, message, undefined, fixes, detail);
        check(schemaModel(ctx.graph), report);
      },
    }),
  };
}
