import { get, isObject, type Rule } from "@apiward/engine";
import type { Family } from "../types.ts";
import { complianceMeta } from "./meta.ts";

const VALID_CODE_2 = /^(default|[1-5]\d\d)$/; // ranges came with 3.0
const VALID_CODE = /^(default|[1-5]XX|[1-5]\d\d)$/;

export function responseCodesValid(family: Family): Rule {
  return {
    meta: complianceMeta(
      family,
      "response-codes-valid",
      "responses-object",
      "Response keys must be HTTP status codes (100–599), ranges like 2XX, or default; anything else is ignored by tools, so those responses silently disappear.",
    ),
    create: (ctx) => ({
      visit: {
        Operation: (op, visit) => {
          if ((family === "2.0" || family === "3.0") && isObject(op) && get(op, "responses") === undefined) {
            ctx.report(visit, { message: `Operation has no "responses"; ${family === "2.0" ? "Swagger 2.0" : "OpenAPI 3.0"} requires at least one response` });
          }
        },
        Responses: (responses, visit) => {
          if (!isObject(responses)) return;
          const codes = responses.entries.filter((e) => !e.key.startsWith("x-"));
          if (codes.length === 0) {
            ctx.report(visit, { message: "The responses object must contain at least one response code" });
          }
          for (const { key } of codes) {
            if ((family === "2.0" ? VALID_CODE_2 : VALID_CODE).test(key)) continue;
            ctx.report(visit, {
              message: `"${key}" is not a valid response code (use 100–599${family === "2.0" ? "" : ", a range like 2XX,"} or default)`,
              onKey: key,
            });
          }
        },
      },
    }),
  };
}
