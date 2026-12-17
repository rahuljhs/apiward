import type { ParseResult } from "../format.ts";
import { fromValue } from "../model.ts";

/**
 * TEMPORARY: wraps JSON.parse, so ranges are empty and line numbers are wrong.
 * Replaced by the hand-written position-tracking parser (roadmap Phase 1, step 2).
 * The signature is final.
 */
export function parseJson(text: string, uri: string): ParseResult {
  try {
    const root = fromValue(JSON.parse(text), uri);
    return { doc: { uri, text, root }, diagnostics: [] };
  } catch (err) {
    return {
      diagnostics: [{ ruleId: "json/syntax", uri, message: err instanceof Error ? err.message : String(err) }],
    };
  }
}
