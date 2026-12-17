import { get, isString, parseJson, type FormatPack, type ParseResult } from "@apiward/engine";
import { assemble } from "./assemble.ts";
import { complianceRules } from "./rules/index.ts";
import { familyOf, typesFor } from "./types.ts";

const OPENAPI_3 = /"openapi"\s*:\s*"3\.|^openapi\s*:\s*["']?3\./m;
const SWAGGER_2 = /"swagger"\s*:\s*"2\.0"|^swagger\s*:\s*["']?2\.0/m;

function isYaml(uri: string): boolean {
  const path = uri.replace(/[?#].*$/, "").toLowerCase();
  return path.endsWith(".yaml") || path.endsWith(".yml");
}

function parse(text: string, uri: string): ParseResult {
  if (isYaml(uri)) {
    return {
      diagnostics: [
        {
          ruleId: "yaml/unsupported",
          uri,
          message: "YAML support arrives in the next phase; convert this file to JSON for now",
          why: "Apiward can't read YAML yet, so this file was not checked.",
        },
      ],
    };
  }
  return parseJson(text, uri);
}

function family(version: string) {
  const f = familyOf(version);
  if (f === undefined) throw new Error(`Unsupported OpenAPI version ${version}`);
  return f;
}

export const openapiPack: FormatPack = {
  id: "openapi",
  detect(_uri, text) {
    if (OPENAPI_3.test(text)) return 1;
    if (SWAGGER_2.test(text)) return 0.9; // recognized, so the engine reports "unsupported version"
    return 0;
  },
  parse,
  assemble: (entryUri, host) => assemble(entryUri, host, parse),
  version(graph) {
    const root = graph.entry?.root;
    const openapi = get(root, "openapi");
    if (isString(openapi)) return openapi.value;
    const swagger = get(root, "swagger");
    if (isString(swagger)) return swagger.value;
    return undefined;
  },
  supports: (version) => familyOf(version) !== undefined,
  types: (version) => typesFor(family(version)),
  refOf(node) {
    if (node.kind !== "object") return undefined;
    const ref = get(node, "$ref");
    return isString(ref) ? ref.value : undefined;
  },
  compliance: (version) => complianceRules(family(version)),
};
