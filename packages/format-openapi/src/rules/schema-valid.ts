import { compileSchema, get, isString, type CompiledSchema, type Document, type PointerSegment, type Rule, type SchemaError } from "@apiward/engine";
import oas30 from "../schemas/oas-3.0.json" with { type: "json" };
import oas31dialect from "../schemas/oas-3.1-dialect.json" with { type: "json" };
import oas31 from "../schemas/oas-3.1.json" with { type: "json" };
import oas31meta from "../schemas/oas-3.1-meta.json" with { type: "json" };
import js2020applicator from "../schemas/json-schema-2020-12/meta-applicator.json" with { type: "json" };
import js2020content from "../schemas/json-schema-2020-12/meta-content.json" with { type: "json" };
import js2020core from "../schemas/json-schema-2020-12/meta-core.json" with { type: "json" };
import js2020format from "../schemas/json-schema-2020-12/meta-format-annotation.json" with { type: "json" };
import js2020metadata from "../schemas/json-schema-2020-12/meta-meta-data.json" with { type: "json" };
import js2020unevaluated from "../schemas/json-schema-2020-12/meta-unevaluated.json" with { type: "json" };
import js2020validation from "../schemas/json-schema-2020-12/meta-validation.json" with { type: "json" };
import js2020 from "../schemas/json-schema-2020-12/schema.json" with { type: "json" };
import type { Family } from "../types.ts";
import { complianceMeta } from "./meta.ts";

/** Every bundled schema document, by `$id`, for `$ref` retrieval. */
const BUNDLED = new Map<string, unknown>(
  [oas31, oas31dialect, oas31meta, js2020, js2020core, js2020applicator, js2020unevaluated, js2020validation, js2020metadata, js2020format, js2020content].map(
    (s) => [(s as { $id: string }).$id, s],
  ),
);
BUNDLED.set(oas30.id, oas30);

/** Dialects whose Schema Objects Apiward validates strictly in 3.1 (others are only checked loosely). */
export const OAS31_DIALECTS = new Set([oas31dialect.$id, "https://spec.openapis.org/oas/3.1/dialect/base", js2020.$id]);

/** Semantic type → definition in the official schema, for files reached through $ref (FR-IN-6). */
const FRAGMENT_DEFS: Record<Family, Readonly<Record<string, string>>> = {
  "3.0": {
    PathItem: "PathItem",
    Operation: "Operation",
    Parameter: "Parameter",
    RequestBody: "RequestBody",
    MediaType: "MediaType",
    Responses: "Responses",
    Response: "Response",
    Header: "Header",
    Example: "Example",
    Link: "Link",
    Callback: "Callback",
    SecurityScheme: "SecurityScheme",
    Schema: "Schema",
  },
  "3.1": {
    PathItem: "path-item",
    Operation: "operation",
    Parameter: "parameter",
    RequestBody: "request-body",
    MediaType: "media-type",
    Responses: "responses",
    Response: "response",
    Header: "header",
    Example: "example",
    Link: "link",
    Callback: "callbacks",
    SecurityScheme: "security-scheme",
    Schema: "schema",
  },
};

const compiled = new Map<string, CompiledSchema>();

/**
 * 3.0: the official schema. 3.1 strict: like OAI's schema-base, Schema Objects are
 * validated against the OAS 3.1 dialect (via `$dynamicRef: "#meta"`); loose: as
 * published, Schema Objects only need to be objects or booleans.
 */
function validatorFor(family: Family, def: string | undefined, strict: boolean): CompiledSchema {
  const key = `${family}|${def ?? ""}|${strict}`;
  let c = compiled.get(key);
  if (c !== undefined) return c;
  if (family === "3.0") {
    c = compileSchema(def === undefined ? oas30 : { $ref: `${oas30.id}#/definitions/${def}` }, {
      dialect: "draft-04",
      baseUri: def === undefined ? oas30.id : "apiward:oas-3.0-fragment",
      retrieve: (uri) => BUNDLED.get(uri),
    });
  } else {
    const target = def === undefined ? oas31.$id : `${oas31.$id}#/$defs/${def}`;
    const wrapper: Record<string, unknown> = { $schema: js2020.$id, $id: "apiward:oas-3.1-base", $ref: target };
    if (strict) wrapper["$defs"] = { schema: { $dynamicAnchor: "meta", $ref: oas31dialect.$id } };
    c = compileSchema(wrapper, { dialect: "2020-12", baseUri: "apiward:oas-3.1-base", retrieve: (uri) => BUNDLED.get(uri) });
  }
  compiled.set(key, c);
  return c;
}

/**
 * FR-SC-1: the entry document must match the official OpenAPI schema for its version;
 * parts in other files are checked against the definition for what they are.
 */
export function schemaValid(family: Family): Rule {
  return {
    meta: complianceMeta(
      family,
      "schema-valid",
      "openapi-object",
      "The document must match the official OpenAPI schema; misspelled or misplaced fields are silently ignored by most tools, so parts of the contract disappear.",
    ),
    create: (ctx) => {
      const entry = ctx.graph.entry;
      const dialect = family === "3.1" && entry ? get(entry.root, "jsonSchemaDialect") : undefined;
      const strict = family === "3.0" || !isString(dialect) || OAS31_DIALECTS.has(dialect.value);
      const checked = new Set<string>();
      const report = (doc: Document, base: readonly PointerSegment[], errors: SchemaError[], fragment: string | undefined) => {
        for (const err of errors) {
          const path = [...base, ...err.instancePointer];
          if (coveredElsewhere(err, family, fragment === undefined ? err.instancePointer : [fragment, ...err.instancePointer])) continue;
          ctx.reportAt(doc, path, err.instance, describe(path, err.message));
        }
      };
      return {
        visit: {
          Root: (root, visit) => {
            if (visit.doc !== entry) return;
            report(visit.doc, visit.pointer, validatorFor(family, undefined, strict).validate(root), undefined);
          },
        },
        reference: (_node, _ref, visit, target) => {
          // Targets inside the entry document are validated with it; other files are checked here, once per (node, type).
          if (target === undefined || target.doc === entry) return;
          const def = FRAGMENT_DEFS[family][visit.type];
          if (def === undefined) return;
          const key = `${target.doc.uri}#${target.pointer.join("/")}|${visit.type}`;
          if (checked.has(key)) return;
          checked.add(key);
          report(target.doc, target.pointer, validatorFor(family, def, strict).validate(target.node), def);
        },
      };
    },
  };
}

/** Errors that a more specific rule already reports with a better message. */
/**
 * `p` is the path inside the document for the entry file; for a fragment file it
 * starts with the definition name (e.g. ["Response"]) so root-only checks don't match.
 */
function coveredElsewhere(err: SchemaError, family: Family, p: readonly PointerSegment[]): boolean {
  const at = err.schemaPointer.slice(err.schemaPointer.indexOf("#") + 1);
  // parameter-schema-or-content: content has exactly one entry
  if (/^\/(definitions|\$defs)\/(Parameter|Header|parameter|header)\/properties\/content\/(min|max)Properties$/.test(at)) return true;
  if (family === "3.0") {
    // parameter-schema-or-content, example-xor-examples, parameter-style-valid, link-target-valid
    if (/^\/definitions\/(SchemaXORContent|ExampleXORExamples)\//.test(at)) return true;
    // The location-specific branches check `in`, `style` and `required`: parameter-style-valid and path-params-declared report them
    if (/^\/definitions\/(Path|Query|Header|Cookie)Parameter\//.test(at)) return true;
    if (/^\/definitions\/Parameter\/oneOf$/.test(at)) return true;
    if (/^\/definitions\/Link\/not$/.test(at)) return true;
  } else {
    if (/^\/\$defs\/(parameter|header)\/oneOf(\/|$)/.test(at)) return true;
    if (/^\/\$defs\/examples\/not$/.test(at)) return true;
    if (/styles-for-(path|header|query|cookie)\/then\/properties\/style\//.test(at)) return true;
    if (/^\/\$defs\/header\/dependentSchemas\/schema\/properties\/style\//.test(at)) return true;
    if (/^\/\$defs\/link\/oneOf(\/|$)/.test(at)) return true;
    // server-variables-valid, component-names-valid
    if (/^\/\$defs\/server-variable\/properties\/enum\/minItems$/.test(at)) return true;
    if (/^\/\$defs\/components\/patternProperties\//.test(at) && err.keyword === "pattern") return true;
  }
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

function describe(path: readonly PointerSegment[], message: string): string {
  return path.length === 0 ? message : `${readablePath(path)}: ${message}`;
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
