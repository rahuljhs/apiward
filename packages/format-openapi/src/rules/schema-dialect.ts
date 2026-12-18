import { get, isObject, isString, type Rule } from "@apiward/engine";
import { complianceMeta } from "./meta.ts";
import type { Family } from "../types.ts";
import { supportsDialect } from "./schema-valid.ts";

/**
 * OpenAPI 3.1 and later: `jsonSchemaDialect` and Schema Object `$schema` may name any dialect.
 * Apiward validates the OAS dialect and JSON Schema 2020-12; for others it says
 * what it couldn't check instead of guessing.
 */
export function schemaDialectSupported(family: Family): Rule {
  return {
    meta: complianceMeta(
      family,
      "schema-dialect-supported",
      "specifying-schema-dialects",
      "Schemas written in another JSON Schema dialect can't be validated with the OpenAPI dialect's rules; Apiward checks them only loosely, so mistakes in them may go unnoticed.",
      { severity: "info" },
    ),
    create: (ctx) => ({
      visit: {
        Root: (root, visit) => {
          const d = get(root, "jsonSchemaDialect");
          if (isString(d) && !supportsDialect(family, d.value)) {
            ctx.report(visit, { node: d, path: ["jsonSchemaDialect"], message: `Schemas use dialect "${d.value}"; Apiward checks them only loosely (it validates the OpenAPI ${family} dialect and JSON Schema 2020-12)` });
          }
        },
        Schema: (schema, visit) => {
          if (!isObject(schema)) return;
          const s = get(schema, "$schema");
          if (isString(s) && !supportsDialect(family, s.value.replace(/#$/, ""))) {
            ctx.report(visit, { node: s, path: ["$schema"], message: `This schema declares dialect "${s.value}"; Apiward checks it with OpenAPI ${family} rules, which may not match that dialect` });
          }
        },
      },
    }),
  };
}
