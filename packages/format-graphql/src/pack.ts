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
const SDL_START = /^\s*(?:"""[\s\S]*?"""\s*|"[^"\n]*"\s*|#[^\n]*\n\s*)*(?:extend\s+)?(?:(?:type|interface|input|enum|union|scalar)\s+[_A-Za-z]|schema\s*[{@]|directive\s*@)/;

export const graphqlPack: FormatPack = {
  id: "graphql",
  detect(uri, text) {
    if (EXTENSIONS.test(uri.replace(/[?#].*$/, ""))) return 1;
    if (/^\s*[{[]/.test(text) && /^\s*\{\s*"/.test(text)) return 0; // JSON
    return SDL_START.test(text.slice(0, 4096)) ? 0.7 : 0;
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
