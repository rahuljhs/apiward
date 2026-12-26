import { secretRules, withoutQuery, type FormatPack } from "@apiward/engine";
import { assembleFiles } from "./assemble.ts";
import { graphqlConcepts, graphqlResolveName } from "./concepts.ts";
import { graphqlDiff } from "./diff/index.ts";
import { complianceRules } from "./rules/index.ts";
import { agentRules, recommendedRules } from "./rules/sets.ts";
import { parseGraphql } from "./syntax/parser.ts";
import { trafficGraphql } from "./traffic/index.ts";
import { graphqlTypes } from "./types.ts";

/** The spec edition Apiward validates against; SDL files carry no version. */
export const GRAPHQL_EDITION = "2025";

const EXTENSIONS = /\.(?:graphql|graphqls|gql)$/i;
const DEFINITION = /(?:extend\s+)?(?:(?:type|interface|input|enum|union|scalar)\s+[_A-Za-z]|schema\s*[{@]|directive\s*@)/y;

/**
 * Whether the text starts like SDL: descriptions and comments, then a definition.
 * A scan, not one regular expression: that one took exponential time on text such as `""""""…`.
 */
/** The text without block strings, strings and comments, read once from start to end. */
function withoutStringsAndComments(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (text.startsWith('"""', i)) {
      const end = text.indexOf('"""', i + 3);
      if (end !== -1) {
        i = end + 3;
        continue;
      }
    }
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"' && text[j] !== "\n") j += text[j] === "\\" && text[j + 1] !== "\n" ? 2 : 1;
      if (text[j] === '"') i = j + 1;
      else {
        // Not closed on its line: code, and the scan goes on after it (not from every quote in it)
        out += text.slice(i, j);
        i = j;
      }
      continue;
    } else if (c === "#") {
      const line = text.indexOf("\n", i);
      i = line === -1 ? text.length : line;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

export function startsLikeSdl(text: string): boolean {
  let i = 0;
  for (;;) {
    while (i < text.length && /\s/.test(text[i] as string)) i++;
    if (text.startsWith('"""', i)) {
      const end = text.indexOf('"""', i + 3);
      if (end !== -1) {
        i = end + 3;
        continue;
      }
    }
    if (text[i] === '"') {
      const end = text.indexOf('"', i + 1);
      const line = text.indexOf("\n", i + 1);
      if (end === -1 || (line !== -1 && line < end)) return false;
      i = end + 1;
    } else if (text[i] === "#") {
      const line = text.indexOf("\n", i);
      if (line === -1) return false;
      i = line + 1;
    } else break;
  }
  DEFINITION.lastIndex = i;
  return DEFINITION.test(text);
}

export const graphqlPack: FormatPack = {
  id: "graphql",
  detect(uri, text) {
    if (EXTENSIONS.test(withoutQuery(uri))) return 1;
    if (/^\s*[{[]/.test(text) && /^\s*\{\s*"/.test(text)) return 0; // JSON
    return startsLikeSdl(text.slice(0, 4096)) ? 0.7 : 0;
  },
  parse: parseGraphql,
  assemble: (entryUri, host) => assembleFiles([entryUri], host),
  assembleFiles,
  version: (graph) => (graph.entry === undefined ? undefined : GRAPHQL_EDITION),
  supports: (version) => version === GRAPHQL_EDITION,
  types: () => graphqlTypes,
  refOf: () => undefined,
  fileRole(text) {
    const code = withoutStringsAndComments(text);
    if (/^\s*(?:type\s+Query\b|schema\s*[{@])/m.test(code)) return "root";
    return /^\s*(?:\{|(?:query|mutation|subscription|fragment)\b)/.test(code) ? "other" : "part";
  },
  compliance: () => complianceRules,
  recommended: () => recommendedRules,
  optional: { agents: () => agentRules, secrets: secretRules },
  diff: graphqlDiff,
  traffic: (graph, _version, options) => trafficGraphql(graph, options),
  // It has no headers, and its status says little
  trafficRules: ["operation-documented", "media-type-documented", "body-valid", "wrong-request-refused", "not-covered"],
  concepts: graphqlConcepts,
  resolveName: graphqlResolveName,
};
