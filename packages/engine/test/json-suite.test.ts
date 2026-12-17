import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseJson } from "../src/index.ts";

/**
 * JSONTestSuite (vendor/JSONTestSuite, see vendor/SOURCES.md).
 * Files are read as bytes and decoded as strict UTF-8, like the CLI's host does,
 * so invalid UTF-8 counts as "rejected".
 *
 * Decisions for implementation-defined (i_) files:
 * - Invalid UTF-8 (i_string_invalid_utf-8, i_string_UTF-8_invalid_sequence, …): rejected by strict decoding.
 * - UTF-16 / BOM-encoded files other than UTF-8 BOM: rejected (we only read UTF-8).
 * - UTF-8 BOM before the value: accepted (skipped).
 * - Lone surrogate escapes (\uD800, \uDFAA, …): accepted; JS strings can hold them.
 * - Huge numbers and exponents (1e9999, -1e9999): accepted; they become ±Infinity.
 * - Tiny/underflowing numbers: accepted; they become 0.
 * - 500 nested arrays: accepted (limit is 1000 levels).
 * The expected outcome of every i_ file is pinned in I_EXPECTED below, so any
 * change in behaviour shows up in review.
 */

const dir = fileURLToPath(new URL("../../../vendor/JSONTestSuite/test_parsing/", import.meta.url));
const files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
const decoder = new TextDecoder("utf-8", { fatal: true });

function accepts(file: string): boolean {
  let text: string;
  try {
    text = decoder.decode(readFileSync(dir + file));
  } catch {
    return false; // invalid UTF-8
  }
  const result = parseJson(text, `file:///${file}`);
  return result.doc !== undefined && !result.diagnostics.some((d) => d.ruleId === "json/syntax");
}

const I_EXPECTED: Record<string, boolean> = {
  "i_number_double_huge_neg_exp.json": true,
  "i_number_huge_exp.json": true,
  "i_number_neg_int_huge_exp.json": true,
  "i_number_pos_double_huge_exp.json": true,
  "i_number_real_neg_overflow.json": true,
  "i_number_real_pos_overflow.json": true,
  "i_number_real_underflow.json": true,
  "i_number_too_big_neg_int.json": true,
  "i_number_too_big_pos_int.json": true,
  "i_number_very_big_negative_int.json": true,
  "i_object_key_lone_2nd_surrogate.json": true,
  "i_string_1st_surrogate_but_2nd_missing.json": true,
  "i_string_1st_valid_surrogate_2nd_invalid.json": true,
  "i_string_UTF-16LE_with_BOM.json": false,
  "i_string_UTF-8_invalid_sequence.json": false,
  "i_string_UTF8_surrogate_U+D800.json": false,
  "i_string_incomplete_surrogate_and_escape_valid.json": true,
  "i_string_incomplete_surrogate_pair.json": true,
  "i_string_incomplete_surrogates_escape_valid.json": true,
  "i_string_invalid_lonely_surrogate.json": true,
  "i_string_invalid_surrogate.json": true,
  "i_string_invalid_utf-8.json": false,
  "i_string_inverted_surrogates_U+1D11E.json": true,
  "i_string_iso_latin_1.json": false,
  "i_string_lone_second_surrogate.json": true,
  "i_string_lone_utf8_continuation_byte.json": false,
  "i_string_not_in_unicode_range.json": false,
  "i_string_overlong_sequence_2_bytes.json": false,
  "i_string_overlong_sequence_6_bytes.json": false,
  "i_string_overlong_sequence_6_bytes_null.json": false,
  "i_string_truncated-utf-8.json": false,
  "i_string_utf16BE_no_BOM.json": false,
  "i_string_utf16LE_no_BOM.json": false,
  "i_structure_500_nested_arrays.json": true,
  "i_structure_UTF-8_BOM_empty_object.json": true,
};

describe("JSONTestSuite", () => {
  it("accepts every y_ file", () => {
    const failed = files.filter((f) => f.startsWith("y_") && !accepts(f));
    assert.deepEqual(failed, []);
  });

  it("rejects every n_ file", () => {
    const failed = files.filter((f) => f.startsWith("n_") && accepts(f));
    assert.deepEqual(failed, []);
  });

  it("handles every i_ file as decided, without throwing", () => {
    const actual: Record<string, boolean> = {};
    for (const f of files.filter((f) => f.startsWith("i_"))) actual[f] = accepts(f);
    assert.deepEqual(actual, I_EXPECTED);
  });
});
