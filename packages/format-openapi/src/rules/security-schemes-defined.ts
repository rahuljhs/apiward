import { get, getEntry, isObject, type Rule } from "@apiward/engine";
import type { Family } from "../types.ts";
import { complianceMeta } from "./meta.ts";

export function securitySchemesDefined(family: Family): Rule {
  return {
    meta: complianceMeta(
      family,
      "security-schemes-defined",
      "security-requirement-object",
      "A security requirement must name a scheme declared in components.securitySchemes; otherwise clients can't know how to authenticate.",
    ),
    create: (ctx) => {
      const schemes = get(get(ctx.graph.entry?.root, "components"), "securitySchemes");
      return {
        visit: {
          SecurityRequirement: (req, visit) => {
            if (!isObject(req)) return;
            for (const { key } of req.entries) {
              if (getEntry(schemes, key) !== undefined) continue;
              ctx.report(visit, { message: `Security scheme "${key}" is not defined in components.securitySchemes`, onKey: key });
            }
          },
        },
      };
    },
  };
}
