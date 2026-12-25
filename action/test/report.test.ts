import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { annotations, command, escapeMarkdown, MAX_COMMENT, renderReport, sarifForCodeScanning, totals, worthCommenting, type Change, type Issue, type ReportInput } from "../src/report.ts";

const change = (over: Partial<Change> = {}): Change => ({
  kind: "operation-removed",
  class: "breaking",
  message: "GET /a was removed",
  subject: "GET /a",
  why: "Clients get 404.",
  before: { uri: "a.yaml", start: { line: 4, column: 3 } },
  fails: true,
  ...over,
});
const issue = (over: Partial<Issue> = {}): Issue => ({
  ruleId: "oas3.1/x",
  severity: "error",
  message: "Bad thing",
  why: "It matters",
  docs: "https://example.com/x#y",
  api: "a",
  location: { uri: "a.yaml", range: { start: { line: 7, column: 2 } } },
  ...over,
});
const input = (changes: Change[], issues: Issue[], over: Partial<ReportInput> = {}): ReportInput => ({
  check: { apis: [{ api: "a", toolErrors: [] }], issues },
  diff: { apis: [{ api: "a", result: { changes, toolErrors: [] } }] },
  failures: [],
  exitCode: changes.some((c) => c.fails) ? 2 : issues.some((i) => i.severity === "error" && !i.suppressed) ? 1 : 0,
  version: "9.9.9",
  base: "b".repeat(40),
  head: "c".repeat(40),
  path: (u) => `specs/${u}`,
  repoUrl: "https://github.com/o/r",
  ...over,
});

describe("action report", () => {
  it("leads with what fails and links removals to the base, issues to the head", () => {
    const md = renderReport(input([change()], [issue()]));
    assert.match(md, /^### ❌ Apiward: 1 breaking change, 1 error\n/);
    assert.ok(md.includes(`https://github.com/o/r/blob/${"b".repeat(40)}/specs/a.yaml#L4`));
    assert.ok(md.includes(`https://github.com/o/r/blob/${"c".repeat(40)}/specs/a.yaml#L7`));
    assert.match(md, /- change: operation-removed\n {2}api: "a"\n {2}subject: "GET \/a"/);
  });

  it("says when everything is fine, and only comments when there is something to say", () => {
    const warning = issue({ severity: "warn" });
    assert.match(renderReport(input([], [warning])), /^### ✅ Apiward: no errors or unacknowledged breaking changes/);
    assert.equal(worthCommenting(input([], [warning])), false);
    assert.equal(worthCommenting(input([change({ class: "safe", fails: false })], [])), true);
    assert.equal(worthCommenting(input([], [issue()])), true);
  });

  it("doesn't count suppressed issues, and merges media-type repeats", () => {
    const i = input([change({ subject: "GET /a 200 application/json" }), change({ subject: "GET /a 200 application/xml" })], [issue({ suppressed: { kind: "baseline" } })]);
    assert.deepEqual(totals(i), { breaking: 1, errors: 0, warnings: 0 });
    const md = renderReport(i);
    assert.match(md, /×2 media types/);
    assert.match(md, /subject: "GET \/a \*"/);
    assert.match(md, /1 issue in a baseline or waived/);
  });

  it("says what to do instead, once per kind", () => {
    const md = renderReport(input([change({ instead: "Keep it." }), change({ subject: "GET /b", message: "GET /b was removed", instead: "Keep it." })], []));
    assert.equal(md.split("**Instead:** Keep it.").length - 1, 1);
    assert.ok(renderReport(input([change({ instead: "Mark it `deprecated: true` and <b>wait</b>." })], [])).includes("**Instead:** Mark it `deprecated: true` and &lt;b&gt;wait&lt;/b&gt;."));
  });

  it("says where an edited shared schema is used", () => {
    const md = renderReport(input([change({ usedBy: ["GET /a", "GET /b", "GET /c", "GET /d", "GET /e", "GET /f"] })], []));
    assert.match(md, /\(used by GET \/a, GET \/b, GET \/c, GET \/d, GET \/e and 1 more\)/);
  });

  it("doesn't let changed descriptions push out other changes", () => {
    const risky = (over: Partial<Change>) => change({ class: "risky", fails: false, ...over });
    const texts = Array.from({ length: 80 }, (_, i) => risky({ kind: "description-changed", message: `The summary of GET /a${i} changed`, subject: `GET /a${i}`, text: { before: "a", after: "b" } }));
    const md = renderReport(input([...texts, risky({ kind: "operation-id-changed", message: "operationId of GET /z changed", subject: "GET /z" })], []));
    assert.match(md, /#### Changes that may affect clients \(1\)\n\n.*GET \/z/);
    assert.match(md, /#### Changed descriptions \(80\)/);
  });

  it("says how the size as tools changed", () => {
    const sized = (characters: number) => {
      const i = input([], []);
      const result = { changes: [], toolErrors: [], tools: { before: { operations: 9, characters: 12_345 }, after: { operations: 11, characters } } };
      return renderReport({ ...i, diff: { apis: [{ api: "shop", result }] } });
    };
    assert.match(sized(13_900), /#### Size as tools for an AI agent\n\n- `shop`: 9 → 11 operations, 12,345 → 13,900 characters/);
    assert.doesNotMatch(renderReport(input([], [])), /Size as tools/);
  });

  it("lists acknowledged and new-version breaks as allowed", () => {
    const md = renderReport(input([change({ fails: false, acknowledged: { reason: "planned" } })], []));
    assert.match(md, /^### ✅/);
    assert.match(md, /Breaking changes that are allowed \(1\)[\s\S]*Acknowledged: planned/);
  });

  it("reports a run that could not finish", () => {
    const { check: _c, diff: _d, base: _b, ...rest } = input([], []);
    const md = renderReport({ ...rest, exitCode: 3, failures: ["apiward check: bad <config>"] });
    assert.match(md, /^### ❌ Apiward: could not finish/);
    assert.match(md, /bad &lt;config&gt;/);
    const unread = renderReport(input([], [], { exitCode: 3, diff: { apis: [{ api: "a", note: "can't be read", failed: true }] } }));
    assert.equal(unread.match(/can't be read/g)?.length, 1);
    assert.match(unread, /Could not finish\n\n- a: can't be read/);
  });

  it("neutralizes Markdown, HTML, mentions and issue links from specs", () => {
    assert.equal(escapeMarkdown("<img src=x> [a](b) `c` @octocat #12\n# h"), "&lt;img src=x&gt; \\[a\\](b) \\`c\\` @\u200boctocat #\u200b12 # h");
    const md = renderReport(input([change({ subject: "x\n~~~~\n@octocat" })], []));
    assert.equal(md.match(/^~~~~/gm)?.length, 2);
  });

  it("stays under GitHub's comment limit with balanced blocks", () => {
    const many = Array.from({ length: 60 }, (_, n) => change({ message: `${n} ${"long ".repeat(400)}`, subject: "s".repeat(2000) }));
    const md = renderReport(input(many, []));
    assert.ok(md.length <= MAX_COMMENT);
    assert.equal(md.split("<details>").length, md.split("</details>").length);
    assert.equal((md.match(/^~~~~/gm)?.length ?? 0) % 2, 0);
    assert.match(md, /has been cut/);
  });

  it("escapes workflow commands; breaking changes come first", () => {
    assert.equal(command("error", { file: "a,b:c" }, "x\n::set-env::%"), "::error file=a%2Cb%3Ac::x%0A::set-env::%25");
    const a = annotations(input([change()], [issue(), issue({ severity: "warn" })]));
    assert.deepEqual(a.map((l) => l.split(" ")[0]), ["::error", "::error", "::warning"]);
    assert.match(a[0] ?? "", /^::error file=specs\/a\.yaml,title=Breaking change in a::/);
  });

  it("makes SARIF repository-relative and drops suppressed results", () => {
    const result = (extra: object) => ({ locations: [{ physicalLocation: { artifactLocation: { uri: "a b.yaml", uriBaseId: "%SRCROOT%" } } }], ...extra });
    const text = JSON.stringify({ runs: [{ originalUriBaseIds: { "%SRCROOT%": { uri: "file:///repo/sub/" } }, results: [result({}), result({ suppressions: [{}] })] }] });
    const run = JSON.parse(sarifForCodeScanning(text, (u) => decodeURI(u).replace("file:///repo/", ""))).runs[0];
    assert.equal(run.results.length, 1);
    assert.deepEqual(run.results[0].locations[0].physicalLocation.artifactLocation, { uri: "sub/a%20b.yaml" });
    assert.equal(run.originalUriBaseIds, undefined);
  });

  it("runs the current release by default", () => {
    const { version } = JSON.parse(readFileSync(new URL("../../packages/cli/package.json", import.meta.url), "utf8")) as { version: string };
    assert.ok(readFileSync(new URL("../action.yml", import.meta.url), "utf8").includes(`default: "${version}"`), `action.yml should default to ${version}`);
  });
});
