/** Examples for the service's own description: what it answered for a small API, shortened. The tests hold them to their schemas. */
import type { Json } from "../description.ts";

const place = { file: "openapi.yaml", line: 8, column: 46, pointer: "/paths/~1orders/get/parameters/0/schema" };
const operation = { file: "openapi.yaml", line: 6, column: 5, pointer: "/paths/~1orders/get" };
const rules = { revision: "6b24d9321c7b", ruleset: null };
const limit = { kind: "constraint-tightened", class: "breaking", message: 'The query parameter "limit" of GET /orders maximum changed from 100 to 50', subject: "GET /orders query limit" };
const docs = "https://github.com/rahuljhs/apiward/blob/main/packages/format-openapi/src/recommended/README.md#apiwardoperation-description";

const issue = {
  rule: "apiward/operation-description",
  severity: "warn",
  message: "GET /orders has no summary or description",
  why: "Summaries are what people see in lists of operations, and what they search for.",
  howToFix: 'Add a `summary` that says in a few words what it does, such as "List the pets of a store".',
  docs,
  ...operation,
};
const change = { ...limit, why: "Requests that were valid before will be rejected.", instead: "Deprecate first and remove later, or publish a new version", details: { field: "maximum", before: 100, after: 50 }, fails: true, before: place, after: place };
const check = { pass: false, api: { name: "orders", format: "openapi", version: "3.1.0" }, summary: { errors: 0, warnings: 1, infos: 0, accepted: 0 }, problems: [], issues: [issue] };
const diff = { pass: false, from: "3.1.0", to: "3.1.0", summary: { breaking: 1, risky: 0, safe: 0, accepted: 0, failing: 1 }, problems: [], changes: [change] };
const verdict = { pass: false, reasons: ["apiward/operation-description failed in 1 place"] };
const returns = { operation: "GET /shop/returns", file: "openapi.yaml", line: 11, column: 5, pointer: "/paths/~1returns/get" };
const difference = { ...limit, gateway: place, backend: place };

const precheck = {
  version: 1,
  pass: false,
  reasons: ["apiward/operation-description failed in 1 place", "1 breaking change"],
  advice: ["If it is intended, deprecate first and remove later, or publish a new version"],
  report: "✖ orders did not pass\n\napiward/operation-description\n  openapi.yaml:6:5  GET /orders has no summary or description\n",
  notChecked: [],
  gate: { mandatory: ["apiward/operation-description", "breaking-changes"], failed: ["apiward/operation-description", "breaking-changes"] },
  check,
  diff,
  rules,
};
const unreadable = { title: "What was sent can't be used", status: 422, code: "DESCRIPTION_UNREADABLE", detail: 'the text in "spec" is not an OpenAPI or Swagger description, or a GraphQL schema' };

export const EXAMPLES: Readonly<Record<string, Json>> = {
  RulesUsed: rules,
  Issue: issue,
  CheckReport: check,
  Place: place,
  Change: change,
  DiffReport: diff,
  CheckResult: { version: 1, ...check, notChecked: [], rules },
  DiffResult: { version: 1, ...diff, rules },
  PrecheckResult: precheck,
  PrecheckBatchResult: {
    version: 1,
    pass: false,
    report: `✖ 2 of 2 APIs did not pass\n\n${precheck.report}\n✖ payments was not checked\n\n${unreadable.detail}\n`,
    summary: { apis: 2, passed: 0, failed: 1, unchecked: 1 },
    revision: rules.revision,
    results: [
      { api: "orders", pass: false, result: precheck, problem: null },
      { api: "payments", pass: false, result: null, problem: unreadable },
    ],
  },
  Verdict: verdict,
  RulesTestResult: {
    version: 1,
    pass: false,
    report: "✖ 1 of 1 API would start to fail\n",
    summary: { apis: 1, newlyFailing: 1, newlyPassing: 0, failing: 1 },
    revision: rules.revision,
    rules: [{ ruleset: null, added: [], removed: [], mandatory: { added: ["apiward/operation-description"], removed: [] }, severity: [] }],
    notes: [],
    apis: [{ api: "orders", ruleset: null, result: "newly-fails", before: { pass: true, reasons: [] }, after: verdict, newIssueCount: 0, newIssues: [] }],
  },
  GatewayOperation: returns,
  GatewayDifference: difference,
  GatewayResult: {
    version: 1,
    pass: false,
    gatewayPrefix: "/shop",
    backendPrefix: "",
    summary: { shared: 1, withoutBackend: 1, notPublished: 0, breaking: 1, outsidePrefix: 0 },
    problems: [],
    withoutBackend: [returns],
    notPublished: [],
    differences: [difference],
    security: [],
    outsidePrefix: [],
  },
  UpgradeResult: { version: 1, from: "3.0.3", to: "3.1.0", files: { "openapi.yaml": "openapi: 3.1.0\ninfo: { title: Orders, version: 1.0.0 }\npaths: {}\n" }, remarks: [], newErrors: [], changesForClients: [] },
  RuleList: {
    version: 1,
    engine: "0.53.0",
    revision: rules.revision,
    loadedAt: "2026-12-25T19:14:56.551Z",
    context: "ci",
    mistakes: [],
    apis: ["orders"],
    notes: [],
    rulesets: ["kong"],
    ruleset: null,
    gate: { mandatory: ["apiward/operation-description", "breaking-changes"], acceptBreaking: false, requireBase: false },
    rules: [{ id: issue.rule, severity: issue.severity, source: "recommended", category: "docs", why: issue.why, docs, formats: ["openapi"] }],
    next: "apiward/operation-description",
  },
  Health: { status: "ok", version: "0.53.0", rules: { revision: rules.revision, upToDate: true } },
  Problem: { title: "The request can't be read", status: 400, code: "UNKNOWN_FIELD", detail: 'unknown field "files"; check takes spec, api, ruleset, kong' },
};
