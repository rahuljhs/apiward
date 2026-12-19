import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { toValue } from "../src/model.ts";
import { parseYaml } from "../src/syntax/yaml/index.ts";

/**
 * yaml-test-suite (vendor/yaml-test-suite, see SOURCE.md there).
 *
 * For every case:
 * - `error` present → parsing must fail with a `yaml/syntax` diagnostic and no document
 *   (or, for UNDER_INDENTED, warn).
 * - otherwise → no fatal diagnostic, and when `in.json` exists, toValue(root) must
 *   deep-equal its first JSON value.
 *
 * Multi-document cases: `in.json` is then a stream of JSON values, one per document.
 * The parser keeps only the first document (and reports `yaml/multiple-documents`),
 * so the test compares against the first value of the stream. Later documents are
 * still syntax-checked, so error cases in later documents count.
 *
 * Cases without `in.json` (complex keys, which JSON can't express, and a few others)
 * are checked for acceptance only. Non-fatal diagnostics on valid cases are expected
 * there: yaml/complex-key, yaml/unknown-tag (e.g. !!set, !local), yaml/duplicate-key
 * (2JQS: two empty keys), yaml/multiple-documents.
 */

const root = fileURLToPath(new URL("../../../vendor/yaml-test-suite/tests/", import.meta.url));

/** Cases skipped on purpose, with the reason. Currently none. */
const EXCLUSIONS: Record<string, string> = {};

/** Indentation errors that widely used parsers read anyway (real files have them): read here too, with a warning. */
const UNDER_INDENTED = new Set(["9C9N", "QB6E", "VJP3/00"]);

const NON_FATAL = new Set(["yaml/complex-key", "yaml/unknown-tag", "yaml/duplicate-key", "yaml/multiple-documents"]);

function listCases(): string[] {
  const out: string[] = [];
  for (const id of readdirSync(root).sort()) {
    const dir = root + id;
    if (existsSync(`${dir}/in.yaml`)) out.push(id);
    else {
      for (const sub of readdirSync(dir).sort()) {
        if (statSync(`${dir}/${sub}`).isDirectory()) out.push(`${id}/${sub}`);
      }
    }
  }
  return out;
}

/** Parse a stream of pretty-printed JSON values; returns the values in order. */
function jsonStream(text: string): unknown[] {
  const values: unknown[] = [];
  let acc = "";
  for (const line of text.split("\n")) {
    acc += line + "\n";
    if (acc.trim() === "") continue;
    try {
      values.push(JSON.parse(acc));
      acc = "";
    } catch {
      // value continues on the next line
    }
  }
  assert.equal(acc.trim(), "", "in.json stream has trailing garbage");
  return values;
}

const cases = listCases();

describe("yaml-test-suite", () => {
  it("is vendored", () => {
    assert.ok(cases.length >= 400, `expected 400+ cases, found ${cases.length}`);
  });

  for (const id of cases) {
    const dir = `${root}${id}/`;
    const name = readFileSync(`${dir}===`, "utf8").trim();
    const skip = EXCLUSIONS[id];
    it(`${id}: ${name}`, { skip }, () => {
      const text = readFileSync(`${dir}in.yaml`, "utf8");
      const result = parseYaml(text, `file:///${id}/in.yaml`);
      if (UNDER_INDENTED.has(id)) {
        assert.ok(existsSync(`${dir}error`));
        assert.deepEqual(result.diagnostics.map((d) => [d.ruleId, d.severity]), [["yaml/under-indented", "warn"]]);
        return;
      }
      if (existsSync(`${dir}error`)) {
        assert.equal(result.doc, undefined, "expected a syntax error");
        assert.ok(result.diagnostics.some((d) => d.ruleId === "yaml/syntax"));
        return;
      }
      const unexpected = result.diagnostics.filter((d) => !NON_FATAL.has(d.ruleId));
      assert.deepEqual(unexpected, [], "unexpected diagnostics");
      assert.ok(result.doc !== undefined);
      if (!existsSync(`${dir}in.json`)) return;
      const values = jsonStream(readFileSync(`${dir}in.json`, "utf8"));
      if (values.length === 0) return; // no documents in the stream
      assert.deepEqual(toValue(result.doc.root), values[0]);
      if (values.length > 1) {
        assert.ok(result.diagnostics.some((d) => d.ruleId === "yaml/multiple-documents"));
      }
    });
  }
});
