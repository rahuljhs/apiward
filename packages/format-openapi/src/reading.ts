/** What it takes to read an API, without the rules: the documentation for web pages loads only this. */
import { get, withoutQuery, parseJson, parseYaml, type FormatPack, type ParseResult } from "@apiward/engine";
import { assemble } from "./assemble.ts";
import { docsOpenApi } from "./docs/index.ts";
import { mockOpenApi } from "./mock/index.ts";
import { familyOf, type Family } from "./types.ts";
import { wholeVersion, writtenVersion } from "./version.ts";

const OPENAPI_3 = /"openapi"\s*:\s*"?3\.|^openapi\s*:\s*["']?3\./m;
const SWAGGER_2 = /"swagger"\s*:\s*"2\.0"|^swagger\s*:\s*["']?2\.0/m;

function isYaml(uri: string): boolean {
  const path = withoutQuery(uri).toLowerCase();
  return path.endsWith(".yaml") || path.endsWith(".yml");
}

/** JSON or YAML, chosen by file extension (`.yaml`/`.yml` → YAML). An address without one, such as `/v3/api-docs`, can have either. */
function parse(text: string, uri: string): ParseResult {
  return isYaml(uri) || (/^https?:/.test(uri) && !/\.json$/i.test(withoutQuery(uri)) && !/^[\s\uFEFF]*[{[]/.test(text)) ? parseYaml(text, uri) : parseJson(text, uri);
}

export type Reading = Pick<FormatPack, "id" | "detect" | "parse" | "assemble" | "version" | "supports" | "misspelledVersion" | "mock" | "docs">;

export const reading = {
  id: "openapi",
  detect(_uri, text) {
    if (OPENAPI_3.test(text)) return 1;
    if (SWAGGER_2.test(text)) return 1;
    return 0;
  },
  parse,
  assemble: (entryUri, host) => assemble(entryUri, host, parse),
  version: (graph) => writtenVersion(graph.entry),
  mock: (graph, version, options) => mockOpenApi(graph, familyOf(version) as Family, options),
  docs: (graph, version) => docsOpenApi(graph, familyOf(version) as Family, version),
  supports: (version) => familyOf(version) !== undefined,
  misspelledVersion(graph, version) {
    const doc = graph.entry;
    const node = get(doc?.root, "openapi");
    const full = wholeVersion(version);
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
} satisfies Reading;
