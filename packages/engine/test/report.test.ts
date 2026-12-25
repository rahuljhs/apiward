import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatJson, formatJunit, formatSarif, formatText, type CheckResult, type Issue } from "../src/index.ts";

const root = "file:///repo/";

function issue(over: Partial<Issue> & Pick<Issue, "ruleId" | "severity" | "message">): Issue {
  return {
    category: "compliance",
    why: "Why this matters.",
    docs: "https://spec.openapis.org/oas/v3.1.1#path-templating",
    api: "specs/orders.json",
    format: "openapi",
    location: {
      uri: `${root}specs/orders.json`,
      pointer: "/paths/~1orders~1{id}/get",
      range: { start: { line: 12, column: 5 }, end: { line: 12, column: 20 } },
    },
    fingerprint: "00000000000000aa",
    ...over,
  };
}

const result: CheckResult = {
  apis: [
    { api: "specs/orders.json", format: "openapi", version: "3.1.0", issues: [], toolErrors: [], stats: { documents: 1, nodesVisited: 10 } },
  ],
  issues: [
    issue({ ruleId: "oas3.1/path-params-declared", severity: "error", message: "Path parameter id is not declared" }),
    issue({ ruleId: "oas3.1/operation-id-unique", severity: "warn", message: "Duplicate operationId", fingerprint: "00000000000000bb" }),
  ],
};

const clean: CheckResult = {
  apis: [
    { api: "a", issues: [], toolErrors: [], stats: { documents: 1, nodesVisited: 1 } },
    { api: "b", issues: [], toolErrors: [], stats: { documents: 1, nodesVisited: 1 } },
  ],
  issues: [],
};

describe("text report", () => {
  it("groups by file with position, severity, message, rule and why", () => {
    const out = formatText(result, { relativize: (u) => u.slice(root.length) });
    assert.match(out, /^specs\/orders\.json$/m);
    assert.match(out, /specs\/orders\.json:12:5 {2}error {2}Path parameter id is not declared {2}oas3\.1\/path-params-declared/);
    assert.match(out, /^ {4}Why this matters\.$/m);
    assert.match(out, /✖ 1 error, 1 warning in 1 API/);
    assert.doesNotMatch(out, /\u001b\[/);
  });

  it("uses colors only when asked", () => {
    assert.match(formatText(result, { color: true }), /\u001b\[31m/);
  });

  it("summarizes a clean run", () => {
    assert.match(formatText(clean), /✔ No problems in 2 APIs/);
  });

  it("lists tool errors", () => {
    const r: CheckResult = { apis: [{ api: "x.json", issues: [], toolErrors: ["file:///x.json: file not found"], stats: { documents: 0, nodesVisited: 0 } }], issues: [] };
    const out = formatText(r);
    assert.match(out, /x\.json: file:\/\/\/x\.json: file not found/);
    assert.match(out, /1 input error in 1 API/);
  });
});

describe("json report", () => {
  it("is versioned and stable", () => {
    const out = JSON.parse(formatJson(result));
    assert.equal(out.version, 1);
    assert.deepEqual(out.apis, [{ api: "specs/orders.json", format: "openapi", version: "3.1.0", toolErrors: [] }]);
    assert.equal(out.issues.length, 2);
    assert.equal(formatJson(result), formatJson(result));
  });

  it("says which mandatory rules fail, and where", () => {
    const [first] = result.issues as [Issue];
    const out = JSON.parse(formatJson(result, { mandatory: () => [{ rule: first.ruleId, issues: [first] }] }));
    assert.deepEqual(out.apis[0].mandatoryRulesThatFail, [first.ruleId]);
    assert.deepEqual(out.issues.map((i: { mandatory?: true }) => i.mandatory), [true, undefined]);
  });
});

describe("sarif report", () => {
  it("produces a SARIF 2.1.0 log with rules, levels, regions and fingerprints", () => {
    const log = JSON.parse(formatSarif(result, { toolVersion: "0.1.0", root }));
    assert.equal(log.version, "2.1.0");
    const run = log.runs[0];
    assert.equal(run.tool.driver.name, "apiward");
    assert.deepEqual(
      run.tool.driver.rules.map((r: { id: string }) => r.id),
      ["oas3.1/operation-id-unique", "oas3.1/path-params-declared"],
    );
    const [first, second] = run.results;
    assert.equal(first.level, "error");
    assert.equal(second.level, "warning");
    assert.equal(first.ruleIndex, 1);
    assert.deepEqual(first.locations[0].physicalLocation.artifactLocation, { uri: "specs/orders.json", uriBaseId: "%SRCROOT%" });
    assert.deepEqual(first.locations[0].physicalLocation.region, { startLine: 12, startColumn: 5, endLine: 12, endColumn: 20 });
    assert.deepEqual(first.partialFingerprints, { "apiward/v1": "00000000000000aa" });
    assert.equal(run.originalUriBaseIds["%SRCROOT%"].uri, root);
    assert.equal(run.invocations, undefined);
    const partly = JSON.parse(formatSarif(result, { toolVersion: "0.1.0", root, notChecked: ["No plugins"] }));
    assert.deepEqual(partly.runs[0].invocations, [{ executionSuccessful: true, toolExecutionNotifications: [{ level: "warning", message: { text: "No plugins" } }] }]);
  });

  it("keeps absolute URIs outside the root", () => {
    const log = JSON.parse(formatSarif(result, { toolVersion: "0.1.0", root: "file:///elsewhere/" }));
    assert.deepEqual(log.runs[0].results[0].locations[0].physicalLocation.artifactLocation, { uri: `${root}specs/orders.json` });
  });
});

describe("junit report", () => {
  const relativize = (u: string) => u.slice(root.length);
  const of = (issues: Issue[], toolErrors: string[] = []): CheckResult => ({ apis: [{ api: "orders", issues, toolErrors, stats: { documents: 1, nodesVisited: 1 } }], issues });

  it("fails what fails the run, skips the rest and leaves out accepted issues", () => {
    const out = formatJunit(
      of([
        issue({ ruleId: "a/error", severity: "error", message: "Wrong", howToFix: "Correct it." }),
        issue({ ruleId: "a/warning", severity: "warn", message: "Odd" }),
        issue({ ruleId: "a/accepted", severity: "error", message: "Known", suppressed: { kind: "baseline" } }),
      ]),
      { relativize },
    );
    assert.match(out, /^<\?xml version="1\.0" encoding="UTF-8"\?>\n<testsuites name="apiward check" tests="2" failures="1" errors="0" skipped="1">/);
    assert.match(out, /<testcase classname="orders" name="a\/error \/paths\/~1orders~1\{id\}\/get" file="specs\/orders\.json" line="12">\n +<failure type="a\/error" message="Wrong">Wrong\nspecs\/orders\.json:12:5\nWhy this matters\.\nHow to fix: Correct it\./);
    assert.match(out, /<skipped message="warn: Odd">/);
    assert.doesNotMatch(out, /accepted/);
    assert.match(formatJunit(of([issue({ ruleId: "a/warning", severity: "warn", message: "Odd" })]), { fails: () => true }), /<failure type="a\/warning" message="Odd">/);
  });

  it("has a test for an API without problems, and an error for one that can't be read", () => {
    assert.match(formatJunit(clean), /<testsuite name="a" tests="1" failures="0" errors="0" skipped="0">\n +<testcase classname="a" name="no problems"\/>/);
    assert.match(formatJunit(of([], ["not found"])), /errors="1"[^]*<error type="input" message="not found">not found<\/error>/);
  });

  it("gives cases different names, and stays readable whatever a description contains", () => {
    const twice = formatJunit(of([issue({ ruleId: "a/b", severity: "error", message: "1" }), issue({ ruleId: "a/b", severity: "error", message: "2" })]));
    assert.match(twice, /get \(2\)"/);
    const out = formatJunit(of([issue({ ruleId: "a/b", severity: "error", message: '<a> & "b"\n\u0000\u001b\ud800 ]]> \u{1F600}' })]));
    assert.ok(out.includes('message="&lt;a&gt; &amp; &quot;b&quot;&#10;\uFFFD\uFFFD\uFFFD ]]&gt; \u{1F600}"'), out);
  });
});

describe("advice of a rule for several formats", () => {
  const both: CheckResult = {
    ...result,
    issues: ["Use a string", "Use a string", "Use a scalar"].map((howToFix, n) => issue({ ruleId: "agents/money-is-exact", severity: "info", message: `Problem ${n}`, howToFix, why: n === 2 ? "`Float` isn't exact." : "`number` isn't exact." })),
  };
  it("is in the text once for each", () => {
    const text = formatText(both, {});
    for (const part of ["How to fix: Use a string", "How to fix: Use a scalar", "`Float` isn't exact."]) assert.equal(text.split(part).length, 2, part);
  });
  it("is in SARIF as a whole", () => {
    const [rule, ...others] = JSON.parse(formatSarif(both, { toolVersion: "1" })).runs[0].tool.driver.rules;
    assert.deepEqual([others, rule.help.text, rule.shortDescription.text], [[], "How to fix: Use a string\nUse a scalar", "`number` isn't exact.\n`Float` isn't exact."]);
  });
});
