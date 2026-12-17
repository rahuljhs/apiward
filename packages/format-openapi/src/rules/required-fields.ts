import { get, isObject, isString, type Rule } from "@apiward/engine";
import type { Family } from "../types.ts";
import { complianceMeta } from "./meta.ts";

export function requiredFields(family: Family): Rule {
  return {
    meta: complianceMeta(
      family,
      "required-fields",
      "openapi-object",
      "Tools rely on these fields to know which spec version applies and what the API is; without them, generators and validators can't process the contract.",
    ),
    create: (ctx) => ({
      visit: {
        Root: (root, visit) => {
          if (!isObject(root)) {
            ctx.report(visit, { message: "An OpenAPI document must be an object" });
            return;
          }
          const openapi = get(root, "openapi");
          if (openapi === undefined) ctx.report(visit, { message: 'Missing required field "openapi"' });
          else if (!isString(openapi)) ctx.report(visit, { node: openapi, path: ["openapi"], message: '"openapi" must be a string' });

          const info = get(root, "info");
          if (info === undefined) ctx.report(visit, { message: 'Missing required field "info"' });
          else if (!isObject(info)) ctx.report(visit, { node: info, path: ["info"], message: '"info" must be an object' });
          else {
            for (const key of ["title", "version"]) {
              const value = get(info, key);
              if (value === undefined) ctx.report(visit, { node: info, path: ["info"], message: `Missing required field "info.${key}"` });
              else if (!isString(value)) ctx.report(visit, { node: value, path: ["info", key], message: `"info.${key}" must be a string` });
            }
          }

          if (family === "3.0") {
            if (get(root, "paths") === undefined) ctx.report(visit, { message: 'Missing required field "paths"' });
          } else if (["paths", "components", "webhooks"].every((k) => get(root, k) === undefined)) {
            ctx.report(visit, { message: 'The document must contain at least one of "paths", "components" or "webhooks"' });
          }
        },
      },
    }),
  };
}
