import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { compareReports, comparisonText, parseReport } from "../src/compare.ts";

const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "apiward-compare-"));
after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
const run = (...args: string[]) => {
  const r = spawnSync(process.execPath, [MAIN, "check", ...args], { cwd: dir, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
  return { status: r.status, out: r.stdout, err: r.stderr };
};
const write = (name: string, text: string) => writeFileSync(join(dir, name), text);
const spec = (paths: string[]) => JSON.stringify({ openapi: "3.1.0", info: { title: "A", version: "1" }, paths: Object.fromEntries(paths.map((p) => [p, { get: { responses: { 200: { description: "OK" } } } }])) }, null, 1);
const rule = (field: string, severity = "warn") => `{ given: "$.paths[*].get", then: { field: ${field}, function: truthy }, message: "needs ${field}", severity: ${severity} }`;
const config = (rules: Record<string, string>, apis = "a: { entry: a.json }") => write(".apiward.yaml", `extends: []\nrules:\n${Object.entries(rules).map(([k, v]) => `  ${k}: ${v}\n`).join("")}apis: { ${apis} }\n`);

write("a.json", spec(["/x", "/y"]));
write("b.json", spec(["/z"]));
config({ "acme/one": rule("summary"), "acme/two": rule("operationId"), "acme/three": rule("tags") });
assert.equal(run("--format", "json", "--output", "before.json").status, 0);

describe("apiward check --compare", () => {
  it("says when nothing changed", () => {
    const { status, out } = run("--compare", "before.json");
    assert.deepEqual([status, out], [0, "✔ The same 6 issues as in before.json\n"]);
  });
  it("shows what is gone, new, and of another severity, for each rule", () => {
    config({ "acme/two": rule("operationId", "error"), "acme/three": rule("tags"), "acme/four-more": rule("description") });
    const { status, out } = run("--compare", "before.json");
    assert.equal(status, 0, "errors don't matter here");
    assert.equal(out, "acme/four-more  0 → 2  2 new\nacme/one        2 → 0  2 gone\nacme/two        2 → 2  2 with another severity\n\nCompared with before.json: 2 gone, 2 new, 2 with another severity, 4 in both (--all lists them)\n");
    const all = run("--compare", "before.json", "--all").out;
    assert.match(all, /\nGone \(with their places in the earlier run\):\n {2}a\.json:\d+:\d+ {2}warn {2}needs summary {2}acme\/one\n/);
    assert.match(all, /\nNew:\n {2}a\.json:\d+:\d+ {2}warn {2}needs description {2}acme\/four-more\n/);
    assert.match(all, /\nWith another severity:\n {2}a\.json:\d+:\d+ {2}warn → error {2}needs operationId {2}acme\/two\n/);
  });
  it("has a JSON format, and can replace the file that it compares with", () => {
    write("copy.json", readFileSync(join(dir, "before.json"), "utf8"));
    assert.equal(run("--compare", "copy.json", "--format", "json", "--output", "copy.json").status, 0);
    const result = JSON.parse(readFileSync(join(dir, "copy.json"), "utf8"));
    assert.deepEqual([result.version, result.same, result.gone.length, result.new.length, result.severityChanged.length, result.compared, result.notCompared], [1, 4, 2, 2, 2, ["a"], []]);
    assert.deepEqual(result.rules[1], { rule: "acme/one", before: 2, after: 0, gone: 2, new: 0, severityChanged: 0 });
    assert.deepEqual([result.gone[0].ruleId, result.severityChanged[0].before, result.severityChanged[0].issue.severity], ["acme/one", "warn", "error"]);
  });
  it("still counts what was accepted", () => {
    config({ "acme/one": rule("summary"), "acme/two": rule("operationId"), "acme/three": rule("tags") });
    write("waivers.yaml", '- { rule: acme/one, pointer: /paths, reason: "Old" }\n');
    writeFileSync(join(dir, ".apiward.yaml"), `${readFileSync(join(dir, ".apiward.yaml"), "utf8")}waivers: waivers.yaml\n`);
    assert.match(run().out, /2 waived/);
    assert.match(run("--compare", "before.json").out, /^✔ The same 6 issues/);
  });
  it("doesn't compare an API that is only in one of them, or can't be checked", () => {
    const rules = { "acme/one": rule("summary"), "acme/two": rule("operationId"), "acme/three": rule("tags") };
    config(rules, "a: { entry: a.json }, b: { entry: b.json }");
    assert.equal(run("--compare", "before.json").out, "⚠ b isn't compared: it isn't in the earlier report\n\n✔ The same 6 issues as in before.json\n");
    run("--format", "json", "--output", "both.json");
    assert.match(run("--compare", "both.json", "--api", "b").out, /^⚠ a isn't compared: it wasn't checked now\n\n✔ The same 3 issues/);
    config(rules, "a: { entry: a.json }, b: { entry: none.json }");
    const { status, out, err } = run("--compare", "both.json");
    assert.deepEqual([status, /⚠ b isn't compared: it can't be checked now/.test(out), /^apiward: b: file not found$/m.test(err)], [3, true, true]);
    run("--format", "json", "--output", "broken.json");
    config(rules, "b: { entry: b.json }");
    assert.match(run("--compare", "broken.json").out, /⚠ b isn't compared: it couldn't be checked in the earlier run\n\nNo API is in both, so there is nothing to compare with broken\.json\n$/);
  });
  it("reads what > in Windows PowerShell writes", () => {
    const text = readFileSync(join(dir, "before.json"), "utf8");
    for (const file of [Buffer.from(`\uFEFF${text}`, "utf16le"), Buffer.from(`\uFEFF${text}`)]) assert.equal(parseReport(file)?.issues.length, 6);
  });
  it("lists very many, also with paths of another system", () => {
    const report = parseReport(readFileSync(join(dir, "before.json")));
    const [issue] = report?.issues ?? [];
    assert.ok(report !== undefined && issue !== undefined);
    const many = { ...report, issues: Array.from({ length: 200_000 }, (_, i) => ({ ...issue, fingerprint: `f${i}` })) };
    const relativize = () => {
      throw new TypeError("File URL path must be absolute");
    };
    const text = comparisonText(compareReports(many, { ...report, issues: [] }), { name: "x", all: true, relativize });
    assert.equal(text.split("needs summary").length, 200_001);
    assert.match(text, /\n {2}file:\/\/\/.*a\.json:\d+:\d+ {2}warn/);
  });
  it("refuses what it can't use", () => {
    write("other.json", '{ "version": 1, "apis": [], "issues": [{ "ruleId": "a" }] }');
    write("text.txt", "✔ No problems");
    for (const [args, message] of [
      [["none.json"], /none\.json can't be read; write it with "apiward check --format json --output none\.json" first/],
      [["other.json"], /isn't a report of "apiward check --format json"/],
      [["text.txt"], /isn't a report of/],
      [["before.json", "--fix"], /can't be combined with --fix or --watch/],
      [["before.json", "--watch"], /can't be combined with --fix or --watch/],
      [["before.json", "--format", "sarif"], /has no sarif format/],
    ] as const) {
      const { status, err } = run("--compare", ...args);
      assert.equal(status, 3, args.join(" "));
      assert.match(err, message);
    }
  });
});
