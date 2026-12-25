import { get, isObject, type Rule, type VisitFn } from "@apiward/engine";
import type { Family } from "../types.ts";
import { complianceMeta } from "./meta.ts";
import { valueChecker } from "./values.ts";

/** A `default` must match the schema that it is in. From 3.1 on this is only recommended, so it is a warning like that for examples. */
export function defaultValid(family: Family): Rule {
  return {
    meta: complianceMeta(
      family,
      "default-valid",
      "schema-object",
      "Clients, agents and documentation copy the default into requests. One that its own schema doesn't allow is refused, or means something else than it says.",
      { severity: "warn" },
    ),
    create: (ctx) => {
      const { check } = valueChecker(ctx, family);
      const own: VisitFn = (owner, visit) => {
        const value = get(owner, "default");
        // `{}` is a way to say that each property has its own default
        if (value === undefined || (isObject(value) && value.entries.length === 0)) return;
        check({ doc: visit.doc, pointer: visit.pointer }, visit.doc, [...visit.pointer, "default"], value, undefined, "Default", 1);
      };
      // In 2.0, parameters and headers are like schemas themselves
      const visit: Readonly<Record<string, VisitFn>> = family === "2.0" ? { Schema: own, Parameter: own, Items: own, Header: own } : { Schema: own };
      return { visit };
    },
  };
}
