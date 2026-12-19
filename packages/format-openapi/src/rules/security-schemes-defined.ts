import { closest, get, getEntry, isObject, type Rule } from "@apiward/engine";
import { isUnchecked, splitRef } from "../assemble.ts";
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
      const root = ctx.graph.entry?.root;
      const schemes = family === "2.0" ? get(root, "securityDefinitions") : get(get(root, "components"), "securitySchemes");
      const place = family === "2.0" ? "securityDefinitions" : "components.securitySchemes";
      return {
        visit: {
          SecurityRequirement: (req, visit) => {
            if (!isObject(req)) return;
            for (const { key } of req.entries) {
              if (getEntry(schemes, key) !== undefined) continue;
              // 3.2: a name that isn't a component may be the URI of a scheme
              if (family === "3.2" && /[/#]/.test(key)) {
                if (ctx.graph.resolve(visit.doc, key) !== undefined) continue;
                if (isUnchecked(ctx.graph, visit.doc, splitRef(key).uriPart)) continue;
                ctx.report(visit, { message: `Security scheme "${key}" is not defined in components.securitySchemes, and can't be resolved as a URI`, onKey: key });
                continue;
              }
              ctx.report(visit, { message: `Security scheme "${key}" is not defined in ${place}`, onKey: key, fixes: () => {
                const names = isObject(schemes) ? schemes.entries.map((e) => e.key).filter((k) => getEntry(req, k) === undefined) : [];
                return closest(key, names).map((k) => ({ title: `Rename to "${k}"`, doc: visit.doc, change: { rename: k, at: [...visit.pointer, key] } }));
              } });
            }
          },
        },
      };
    },
  };
}
