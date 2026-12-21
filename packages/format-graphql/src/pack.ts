import type { FormatPack } from "@apiward/engine";
import { assembleFiles } from "./assemble.ts";
import { graphqlConcepts, graphqlResolveName } from "./concepts.ts";
import { graphqlDiff } from "./diff/index.ts";
import { complianceRules } from "./rules/index.ts";
import { parseGraphql } from "./syntax/parser.ts";
import { graphqlTypes } from "./types.ts";

/** The spec edition Apiward validates against; SDL files carry no version. */
export const GRAPHQL_EDITION = "2025";

const EXTENSIONS = /\.(?:graphql|graphqls|gql)$/i;
const DEFINITION = /(?:extend\s+)?(?:(?:type|interface|input|enum|union|scalar)\s+[_A-Za-z]|schema\s*[{@]|directive\s*@)/y;

/**
 * Whether the text starts like SDL: descriptions and comments, then a definition.
 * A scan, not one regular expression: that one took exponential time on text such as `""""""…`.
 */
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
    if (EXTENSIONS.test(uri.replace(/[?#].*$/, ""))) return 1;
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
    const code = text.replace(/"""[\s\S]*?"""|"(?:[^"\\\n]|\\.)*"|#[^\n]*/g, "");
    if (/^\s*(?:type\s+Query\b|schema\s*[{@])/m.test(code)) return "root";
    return /^\s*(?:\{|(?:query|mutation|subscription|fragment)\b)/.test(code) ? "other" : "part";
  },
  compliance: () => complianceRules,
  diff: graphqlDiff,
  concepts: graphqlConcepts,
  resolveName: graphqlResolveName,
};
