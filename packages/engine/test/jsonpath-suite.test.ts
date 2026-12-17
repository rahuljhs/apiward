import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { fromValue, toValue } from "../src/model.ts";
import { normalizedPath, parseJsonPath, queryJsonPath } from "../src/jsonpath/index.ts";

/** RFC 9535 JSONPath Compliance Test Suite (vendor/jsonpath-compliance-test-suite). */
interface Case {
  name: string;
  selector: string;
  document?: unknown;
  result?: unknown[];
  result_paths?: string[];
  results?: unknown[][];
  results_paths?: string[][];
  invalid_selector?: boolean;
}

const cts = JSON.parse(
  readFileSync(new URL("../../../vendor/jsonpath-compliance-test-suite/cts.json", import.meta.url), "utf8"),
) as { tests: Case[] };

/** Cases we deliberately don't pass, with the reason. Keep empty unless justified. */
const EXCLUSIONS: Record<string, string> = {};

describe("JSONPath Compliance Test Suite", () => {
  for (const c of cts.tests) {
    const reason = EXCLUSIONS[c.name];
    it(c.name, { skip: reason }, () => {
      const parsed = parseJsonPath(c.selector);
      if (c.invalid_selector) {
        assert.ok("error" in parsed, `expected ${JSON.stringify(c.selector)} to be rejected`);
        return;
      }
      if ("error" in parsed) assert.fail(`rejected valid selector ${JSON.stringify(c.selector)}: ${parsed.error.message}`);
      const matches = queryJsonPath(parsed.ast, fromValue(c.document));
      const values = matches.map((m) => toValue(m.node));
      const paths = matches.map((m) => normalizedPath(m.path));
      if (c.result !== undefined) {
        assert.deepStrictEqual(values, c.result);
        if (c.result_paths !== undefined) assert.deepStrictEqual(paths, c.result_paths);
      } else if (c.results !== undefined) {
        const i = c.results.findIndex((r) => {
          try {
            assert.deepStrictEqual(values, r);
            return true;
          } catch {
            return false;
          }
        });
        assert.ok(i >= 0, `result ${JSON.stringify(values)} matches none of the allowed orderings`);
        if (c.results_paths !== undefined) assert.deepStrictEqual(paths, c.results_paths[i]);
      }
    });
  }
});
