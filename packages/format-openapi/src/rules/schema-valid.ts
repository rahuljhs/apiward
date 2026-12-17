import { compileSchema, type CompiledSchema, type PointerSegment, type Rule, type SchemaError } from "@apiward/engine";
import oas30 from "../schemas/oas-3.0.json" with { type: "json" };
import oas31 from "../schemas/oas-3.1.json" with { type: "json" };
import type { Family } from "../types.ts";
import { complianceMeta } from "./meta.ts";

const compiled = new Map<Family, CompiledSchema>();

function metaSchema(family: Family): CompiledSchema {
  let c = compiled.get(family);
  if (c === undefined) {
    c =
      family === "3.0"
        ? compileSchema(oas30, { dialect: "draft-04", baseUri: oas30.id })
        : compileSchema(oas31, { dialect: "2020-12", baseUri: oas31.$id });
    compiled.set(family, c);
  }
  return c;
}

/**
 * FR-SC-1: the entry document must match the official OpenAPI schema for its version.
 * Fragment files are checked through the rules that reach them; validating them
 * against the right sub-schema is a follow-up.
 */
export function schemaValid(family: Family): Rule {
  return {
    meta: complianceMeta(
      family,
      "schema-valid",
      "openapi-object",
      "The document must match the official OpenAPI schema; misspelled or misplaced fields are silently ignored by most tools, so parts of the contract disappear.",
    ),
    create: (ctx) => ({
      visit: {
        Root: (root, visit) => {
          for (const err of metaSchema(family).validate(root)) {
            if (coveredElsewhere(err)) continue;
            ctx.report(visit, { message: describe(err), node: err.instance, path: err.instancePointer });
          }
        },
      },
    }),
  };
}

/** Errors that a more specific rule already reports with a better message. */
function coveredElsewhere(err: SchemaError): boolean {
  const p = err.instancePointer;
  // required-fields: openapi, info, info.title, info.version, paths/components/webhooks
  if (err.keyword === "required" && (p.length === 0 || (p.length === 1 && p[0] === "info"))) return true;
  if (err.keyword === "anyOf" && p.length === 0) return true;
  // response-codes-valid: invalid keys in a Responses object
  if (isResponsesKey(p) && (err.keyword === "additionalProperties" || err.keyword === "unevaluatedProperties")) return true;
  if (isResponses(p) && err.keyword === "minProperties") return true;
  if (err.keyword === "required") {
    const missing = /missing required property "([^"]+)"/.exec(err.message)?.[1];
    const last = p[p.length - 1];
    // path-params-declared: path parameters must be required
    if (missing === "required" && typeof last === "number" && p[p.length - 2] === "parameters") return true;
    // response-codes-valid: 3.0 operations must have responses
    if (missing === "responses" && METHODS.has(String(last))) return true;
  }
  return false;
}

const METHODS = new Set(["get", "put", "post", "delete", "options", "head", "patch", "trace"]);

function isResponses(p: readonly PointerSegment[]): boolean {
  const n = p.length;
  return n >= 2 && p[n - 1] === "responses" && METHODS.has(String(p[n - 2]));
}

function isResponsesKey(p: readonly PointerSegment[]): boolean {
  return isResponses(p.slice(0, -1));
}

function describe(err: SchemaError): string {
  return err.instancePointer.length === 0 ? err.message : `${readablePath(err.instancePointer)}: ${err.message}`;
}

/** `paths["/orders"].get.parameters[0]`: easier to read than a JSON pointer. */
export function readablePath(path: readonly PointerSegment[]): string {
  let out = "";
  for (const seg of path) {
    if (typeof seg === "number") out += `[${seg}]`;
    else if (/^[A-Za-z_$][\w$-]*$/.test(seg)) out += out === "" ? seg : `.${seg}`;
    else out += `[${JSON.stringify(seg)}]`;
  }
  return out;
}
