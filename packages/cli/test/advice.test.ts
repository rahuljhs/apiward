import assert from "node:assert/strict";
import { test } from "node:test";
import { API_REMOVED, type ChangeKind, type RuleMeta } from "@apiward/engine";
import { GRAPHQL_CHANGE_KINDS } from "@apiward/format-graphql";
import { OPENAPI_CHANGE_KINDS } from "@apiward/format-openapi";
import { HOW_TO_FIX as GRAPHQL } from "../../format-graphql/src/rules/advice.ts";
import { INSTEAD as GRAPHQL_INSTEAD } from "../../format-graphql/src/diff/advice.ts";
import { HOW_TO_FIX as OPENAPI } from "../../format-openapi/src/rules/advice.ts";
import { INSTEAD as OPENAPI_INSTEAD } from "../../format-openapi/src/diff/advice.ts";
import { builtInRules } from "../src/runner.ts";

const isAdvice = (s: string | undefined) => typeof s === "string" && /^[A-Z].{15,230}\.$/s.test(s) && (s.match(/`/g) ?? []).length % 2 === 0;

test("every rule says how to fix what it finds, and no advice is left over", () => {
  const rules: RuleMeta[] = [...builtInRules().values()];
  assert.deepEqual(rules.filter((r) => !isAdvice(r.howToFix)).map((r) => [r.id, r.howToFix]), []);
  const names = new Set(rules.map((r) => r.id.split("/")[1]));
  assert.deepEqual([...Object.keys(OPENAPI), ...Object.keys(GRAPHQL)].filter((n) => !names.has(n)), []);
});

test("every change that can break or disturb clients says what to do instead", () => {
  const harmless = (k: ChangeKind) => (typeof k.classify === "string" ? [k.classify] : Object.values(k.classify)).every((c) => c === "safe");
  const kinds = [...OPENAPI_CHANGE_KINDS, ...GRAPHQL_CHANGE_KINDS, API_REMOVED];
  assert.deepEqual(kinds.filter((k) => !harmless(k) && !isAdvice(k.instead)).map((k) => k.id), []);
  assert.deepEqual(kinds.filter((k) => harmless(k) && k.instead !== undefined).map((k) => k.id), []);
  for (const [advice, all] of [[OPENAPI_INSTEAD, OPENAPI_CHANGE_KINDS], [GRAPHQL_INSTEAD, GRAPHQL_CHANGE_KINDS]] as const) {
    assert.deepEqual(Object.keys(advice).filter((id) => !all.some((k) => k.id === id)), []);
  }
});
