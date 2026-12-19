import { closest, isClearTypo, compileSchema, at, get, isObject, isString, type CompiledSchema, type Document, type Fix, type PointerSegment, type Rule, type SchemaError } from "@apiward/engine";
import oas30 from "../schemas/oas-3.0.json" with { type: "json" };
import oas31dialect from "../schemas/oas-3.1-dialect.json" with { type: "json" };
import oas31 from "../schemas/oas-3.1.json" with { type: "json" };
import oas31meta from "../schemas/oas-3.1-meta.json" with { type: "json" };
import oas32dialect from "../schemas/oas-3.2-dialect.json" with { type: "json" };
import oas32 from "../schemas/oas-3.2.json" with { type: "json" };
import oas32meta from "../schemas/oas-3.2-meta.json" with { type: "json" };
import js2020applicator from "../schemas/json-schema-2020-12/meta-applicator.json" with { type: "json" };
import js2020content from "../schemas/json-schema-2020-12/meta-content.json" with { type: "json" };
import js2020core from "../schemas/json-schema-2020-12/meta-core.json" with { type: "json" };
import js2020format from "../schemas/json-schema-2020-12/meta-format-annotation.json" with { type: "json" };
import js2020metadata from "../schemas/json-schema-2020-12/meta-meta-data.json" with { type: "json" };
import js2020unevaluated from "../schemas/json-schema-2020-12/meta-unevaluated.json" with { type: "json" };
import js2020validation from "../schemas/json-schema-2020-12/meta-validation.json" with { type: "json" };
import js2020 from "../schemas/json-schema-2020-12/schema.json" with { type: "json" };
import { isOperationKey, type Family } from "../types.ts";
import { complianceMeta } from "./meta.ts";

/** Every bundled schema document, by `$id`, for `$ref` retrieval. */
const BUNDLED = new Map<string, unknown>(
  [oas31, oas31dialect, oas31meta, oas32, oas32dialect, oas32meta, js2020, js2020core, js2020applicator, js2020unevaluated, js2020validation, js2020metadata, js2020format, js2020content].map(
    (s) => [(s as { $id: string }).$id, s],
  ),
);
BUNDLED.set(oas30.id, oas30);

/** Whether Apiward validates Schema Objects in this dialect strictly (others are only checked loosely). */
export function supportsDialect(family: Family, uri: string): boolean {
  return uri === js2020.$id || uri.startsWith(`https://spec.openapis.org/oas/${family}/dialect/`);
}

/** Definition names, the same in the 3.1 and 3.2 schemas. */
const MODERN_DEFS = {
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
};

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
  "3.1": MODERN_DEFS,
  "3.2": MODERN_DEFS,
};

const compiled = new Map<string, CompiledSchema>();

/**
 * 3.0: the official schema. 3.1 and later, strict: like OAI's schema-base, Schema Objects are
 * validated against the OAS dialect (via `$dynamicRef: "#meta"`); loose: as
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
    const [schema, dialect] = family === "3.1" ? [oas31, oas31dialect] : [oas32, oas32dialect];
    const baseUri = `apiward:oas-${family}-base`;
    // A Schema Object in another file is checked against the dialect itself: `$defs/schema` is only the loose version
    const target = def === undefined ? schema.$id : strict && def === "schema" ? dialect.$id : `${schema.$id}#/$defs/${def}`;
    const wrapper: Record<string, unknown> = { $schema: js2020.$id, $id: baseUri, $ref: target };
    if (strict) wrapper["$defs"] = { schema: { $dynamicAnchor: "meta", $ref: dialect.$id } };
    c = compileSchema(wrapper, { dialect: "2020-12", baseUri, retrieve: (uri) => BUNDLED.get(uri) });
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
      const dialect = family !== "3.0" && entry ? get(entry.root, "jsonSchemaDialect") : undefined;
      const strict = family === "3.0" || !isString(dialect) || supportsDialect(family, dialect.value);
      const checked = new Set<string>();
      const report = (doc: Document, base: readonly PointerSegment[], errors: SchemaError[], fragment: string | undefined) => {
        for (const err of errors) {
          const path = [...base, ...err.instancePointer];
          if (coveredElsewhere(err, family, fragment === undefined ? err.instancePointer : [fragment, ...err.instancePointer])) continue;
          const message = describe(path, plainMessage(err) ?? err.message);
          const last = path.at(-1);
          const owner = isUnknownField(err) && typeof last === "string" ? at(doc.root, path.slice(0, -1)) : undefined;
          // A field that doesn't belong here is marked itself, not its value, which can start on the next line
          if (owner !== undefined) ctx.reportAt(doc, path.slice(0, -1), owner, message, last as string, () => spellingFixes(err, doc, path));
          else ctx.reportAt(doc, path, err.instance, message, undefined, () => spellingFixes(err, doc, path));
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

const isUnknownField = (err: SchemaError) => err.keyword === "additionalProperties" || err.keyword === "unevaluatedProperties";

/** A field or value that is a typo away from one the schema knows. */
function spellingFixes(err: SchemaError, doc: Document, path: readonly PointerSegment[]): Fix[] {
  const last = path[path.length - 1];
  if (isUnknownField(err) && typeof last === "string") {
    const owner = at(doc.root, path.slice(0, -1));
    const taken = new Set(isObject(owner) ? owner.entries.map((e) => e.key) : []);
    const known = new Set<string>();
    const [uri, pointer] = splitOnce(err.schemaPointer);
    const root = uri === "" ? oas30 : BUNDLED.get(uri); // the 3.0 schema's own errors have no address
    if (root !== undefined) collectFields(root, root, pointer.split("/").slice(1, -1).map((s) => s.replaceAll("~1", "/").replaceAll("~0", "~")), known);
    return closest(last, [...known].filter((k) => !taken.has(k))).map((k, _, all) => ({ title: `Rename to "${k}"`, doc, change: { rename: k, at: path }, safe: all.length === 1 && isClearTypo(last, k, everyField()) }));
  }
  if (err.keyword === "enum" && isString(err.instance)) {
    const word = err.instance.value;
    const listed = /^must be one of: (.+)$/.exec(err.message)?.[1];
    try {
      const values = (JSON.parse(`[${listed}]`) as unknown[]).filter((v) => typeof v === "string");
      return closest(word, values).map((v, _, all) => ({ title: `Change to "${v}"`, doc, change: { set: v, at: path }, safe: all.length === 1 && isClearTypo(word, v) }));
    } catch {
      return []; // a long list is shortened in the message
    }
  }
  return [];
}

let fields: Set<string> | undefined;
/** Every field of every OpenAPI version: `examples` in a 3.0 schema is misplaced, not a typo of `example`. */
export function everyField(): Set<string> {
  if (fields !== undefined) return fields;
  const out = new Set<string>();
  const visit = (s: unknown): void => {
    if (typeof s !== "object" || s === null) return;
    for (const [k, v] of Object.entries(s)) {
      if (k === "properties" && typeof v === "object" && v !== null) for (const name of Object.keys(v)) out.add(name);
      visit(v);
    }
  };
  for (const s of BUNDLED.values()) visit(s);
  // Swagger 2.0's, for documents that were converted by hand
  for (const k of ["swagger", "host", "basePath", "schemes", "consumes", "produces", "definitions", "securityDefinitions", "collectionFormat"]) out.add(k);
  return (fields = out);
}

/** The words with a meaning in a Schema Object of OpenAPI 3.1 and later. */
export const SCHEMA_KEYWORDS: ReadonlySet<string> = new Set(
  [js2020core, js2020applicator, js2020unevaluated, js2020validation, js2020metadata, js2020format, js2020content, oas31meta, oas32meta].flatMap((s) => Object.keys((s as { properties?: object }).properties ?? {})),
);

function splitOnce(schemaPointer: string): [string, string] {
  const i = schemaPointer.indexOf("#");
  return i === -1 ? [schemaPointer, ""] : [schemaPointer.slice(0, i), schemaPointer.slice(i + 1)];
}

/** The field names a schema defines, through its references and conditions. */
function collectFields(document: unknown, start: unknown, path: readonly string[], out: Set<string>, seen = new Set<unknown>()): void {
  let schema = start as Record<string, any> | undefined;
  for (const seg of path) schema = schema?.[seg];
  if (typeof schema !== "object" || schema === null || seen.has(schema)) return;
  seen.add(schema);
  for (const k of Object.keys(schema["properties"] ?? {})) out.add(k);
  const inner = [...(schema["allOf"] ?? []), ...(schema["anyOf"] ?? []), ...(schema["oneOf"] ?? []), schema["then"], schema["else"], ...Object.values(schema["dependentSchemas"] ?? {})];
  for (const s of inner) collectFields(document, s, [], out, seen);
  const ref: unknown = schema["$ref"];
  if (typeof ref === "string" && ref.startsWith("#/")) collectFields(document, document, ref.slice(2).split("/"), out, seen);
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
    // response-codes-valid: no valid code at all
    if (/^\/\$defs\/responses\/then\/required$/.test(at)) return true;
    // querystring-parameter-valid (3.2)
    if (/^\/\$defs\/parameters\/(not|contains|maxContains)$/.test(at)) return true;
    if (/^\/\$defs\/parameter\/allOf\/\d+\/then\/required$/.test(at)) return true;
    // server-variables-valid, component-names-valid
    if (/^\/\$defs\/server-variable\/properties\/enum\/minItems$/.test(at)) return true;
    if (/^\/\$defs\/components\/patternProperties\//.test(at) && err.keyword === "pattern") return true;
  }
  // required-fields: openapi, info, info.title, info.version, paths/components/webhooks
  if (err.keyword === "required" && (p.length === 0 || (p.length === 1 && p[0] === "info"))) return true;
  if (err.keyword === "anyOf" && p.length === 0) return true;
  // response-codes-valid: invalid keys in a Responses object
  if (isResponsesKey(p, family) && (err.keyword === "additionalProperties" || err.keyword === "unevaluatedProperties")) return true;
  if (isResponses(p, family) && err.keyword === "minProperties") return true;
  if (err.keyword === "required") {
    const missing = /missing required property "([^"]+)"/.exec(err.message)?.[1];
    const last = p[p.length - 1];
    // path-params-declared: path parameters must be required
    if (missing === "required" && typeof last === "number" && p[p.length - 2] === "parameters") return true;
    // response-codes-valid: 3.0 operations must have responses
    if (missing === "responses" && isOperationKey(p, family)) return true;
  }
  return false;
}

function isResponses(p: readonly PointerSegment[], family: Family): boolean {
  const n = p.length;
  return n >= 2 && p[n - 1] === "responses" && isOperationKey(p.slice(0, -1), family);
}

function isResponsesKey(p: readonly PointerSegment[], family: Family): boolean {
  return isResponses(p.slice(0, -1), family);
}

/** Clearer words for constraints that the 3.2 schema writes as `not` or `false`. */
function plainMessage(err: SchemaError): string | undefined {
  const at = err.schemaPointer.slice(err.schemaPointer.indexOf("#") + 1);
  if (/^\/\$defs\/example\/allOf\/\d+\/not$/.test(at)) return 'use "value" on its own, or "dataValue" with either "serializedValue" or "externalValue"';
  if (/^\/\$defs\/path-item\/properties\/additionalOperations\/propertyNames\/not$/.test(at)) return "methods with a field of their own, such as get or query, don't belong in additionalOperations";
  if (/\/dependentSchemas\/encoding\/properties\/(prefix|item)Encoding$/.test(at)) return 'can\'t be combined with "encoding"';
  if (/\/xml\/dependentSchemas\/nodeType\/properties\//.test(at)) return 'can\'t be combined with "nodeType", which replaces it';
  return undefined;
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
