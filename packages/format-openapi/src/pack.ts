import { get, getEntry, isString, withoutQuery, parseJson, parseYaml, type ApiGraph, type FormatPack, type ParseResult, type Target } from "@apiward/engine";
import { assemble } from "./assemble.ts";
import { openapiChangeCatalog } from "./diff/catalog.ts";
import { kongRules } from "./kong/index.ts";
import { recommendedRules } from "./recommended/index.ts";
import { complianceRules } from "./rules/index.ts";
import { familyOf, typesFor } from "./types.ts";

const OPENAPI_3 = /"openapi"\s*:\s*"3\.|^openapi\s*:\s*["']?3\./m;
/** The whole version for one without its last number. */
const PATCHES = new Map([["3.0", "3.0.4"], ["3.1", "3.1.1"], ["3.2", "3.2.0"]]);
const SWAGGER_2 = /"swagger"\s*:\s*"2\.0"|^swagger\s*:\s*["']?2\.0/m;

function isYaml(uri: string): boolean {
  const path = withoutQuery(uri).toLowerCase();
  return path.endsWith(".yaml") || path.endsWith(".yml");
}

/** JSON or YAML, chosen by file extension (`.yaml`/`.yml` → YAML). */
function parse(text: string, uri: string): ParseResult {
  return isYaml(uri) ? parseYaml(text, uri) : parseJson(text, uri);
}

/**
 * A component by name: "Pet" (a schema) or "<section>/<name>", e.g. "responses/NotFound",
 * "parameters/limit" (ADR 0009 item 4). Looks in the entry document's components.
 */
function resolveName(graph: ApiGraph, name: string): Target | undefined {
  const doc = graph.entry;
  if (doc === undefined) return undefined;
  const slash = name.indexOf("/");
  const section = slash === -1 ? "schemas" : name.slice(0, slash);
  const key = slash === -1 ? name : name.slice(slash + 1);
  if (get(doc.root, "swagger") !== undefined) {
    // Swagger 2.0 has them at the top; both versions' names work, so that rules can be written for both
    const top = { schemas: "definitions", securitySchemes: "securityDefinitions" }[section] ?? section;
    const found = getEntry(get(doc.root, top), key);
    return found === undefined ? undefined : { doc, node: found.value, pointer: [top, key] };
  }
  const entry = getEntry(get(get(doc.root, "components"), section), key);
  return entry === undefined ? undefined : { doc, node: entry.value, pointer: ["components", section, key] };
}

function family(version: string) {
  const f = familyOf(version);
  if (f === undefined) throw new Error(`Unsupported OpenAPI version ${version}`);
  return f;
}

export const openapiPack: FormatPack = {
  id: "openapi",
  versionNamespaces: ["swagger2", "oas3.0", "oas3.1", "oas3.2"],
  detect(_uri, text) {
    if (OPENAPI_3.test(text)) return 1;
    if (SWAGGER_2.test(text)) return 1;
    return 0;
  },
  parse,
  assemble: (entryUri, host) => assemble(entryUri, host, parse),
  version(graph) {
    const root = graph.entry?.root;
    const openapi = get(root, "openapi");
    if (isString(openapi)) return openapi.value;
    // YAML takes 3.0 without quotes for a number, and that is 3
    const number = openapi?.kind === "scalar" && typeof openapi.value === "number" ? graph.entry?.text.slice(openapi.range.start, openapi.range.end) : undefined;
    if (number !== undefined && /^3\.\d+$/.test(number)) return number;
    const swagger = get(root, "swagger");
    if (isString(swagger)) return swagger.value;
    if (swagger?.kind === "scalar" && swagger.value === 2) return "2.0"; // no quotes in YAML: required-fields says so
    return undefined;
  },
  supports: (version) => familyOf(version) !== undefined,
  misspelledVersion(graph, version) {
    const doc = graph.entry;
    const node = get(doc?.root, "openapi");
    const full = PATCHES.get(version);
    if (doc === undefined || node === undefined || full === undefined) return undefined;
    return {
      message: `The version must have three numbers, such as ${full}, not ${version}`,
      why: `The specification asks for the whole version, and tools can refuse ${version}. The last number changes nothing for an API.`,
      howToFix: `Write ${full}.`,
      docs: `https://spec.openapis.org/oas/v${full}#openapi-object`,
      node,
      fixes: () => [{ title: `Change to ${full}`, doc, change: { set: full, at: ["openapi"] }, safe: true }],
    };
  },
  types: (version) => typesFor(family(version)),
  refOf(node) {
    if (node.kind !== "object") return undefined;
    const ref = get(node, "$ref");
    return isString(ref) ? ref.value : undefined;
  },
  compliance: (version) => complianceRules(family(version)),
  recommended: (version) => recommendedRules(family(version)),
  optional: { kong: (version) => kongRules(family(version)) },
  diff: openapiChangeCatalog,
  resolveName,
};
