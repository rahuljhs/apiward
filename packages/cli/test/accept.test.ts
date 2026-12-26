import assert from "node:assert/strict";
import { test } from "node:test";
import { parseWaivers } from "@apiward/engine";
import { accepting } from "../src/lsp/accept.ts";

const URI = "file:///.apiward/waivers.yaml";
const change = { kind: "operation-removed", subject: 'GET /a "b" \\ #c' };
const RULE = "- rule: x/y\n  pointer: /a\n  reason: R\n";

test("an entry is added in any file that is a list, and works once it has a reason", () => {
  for (const text of ["", "\n", "# Only a comment", "# Comment\n", RULE, RULE.trimEnd(), RULE.replaceAll("\n", "\r\n"), RULE.replace(/^(?=.)/gm, "  "), `---\n${RULE}`, `${RULE}# end\n`, `${RULE}- rule: no reason\n`, "- { rule: x/y, pointer: /a, reason: R }\n", "\uFEFF" + RULE]) {
    const a = accepting(text, URI, "shop", change);
    assert.ok(a, JSON.stringify(text));
    const out = text + a.text;
    assert.deepEqual(parseWaivers(out, URI).changes, []);
    const lines = out.split("\n");
    const line = lines[a.reason.line - 1] as string;
    lines[a.reason.line - 1] = `${line.slice(0, a.reason.column - 1)}Because${line.slice(a.reason.column - 1)}`;
    const now = parseWaivers(lines.join("\n"), URI);
    assert.deepEqual(now.changes.map(({ source: _, ...c }) => c), [{ ...change, api: "shop", reason: "Because" }], JSON.stringify(text));
    assert.equal(now.waivers.length, parseWaivers(text, URI).waivers.length);
    if (text.includes("\r\n")) assert.doesNotMatch(out, /[^\r]\n/);
    assert.equal(accepting(out, URI, "shop", change), undefined, "only once");
    assert.ok(accepting(out, URI, "other", change), "for another API");
  }
});

test("an entry of an API that is called 2024 is only for that one", () => {
  const text = `- { change: operation-removed, api: 2024, subject: ${JSON.stringify(change.subject)}, reason: R }\n`;
  assert.ok(accepting(text, URI, "shop", change));
  assert.equal(accepting(text, URI, "2024", change), undefined);
});

test("nothing is offered for a file it would break", () => {
  for (const text of ["[]\n", "[{ rule: x/y, pointer: /a, reason: R }]\n", "waivers: []\n", "- a: [\n", `${RULE}...\n`]) assert.equal(accepting(text, URI, "shop", change), undefined, text);
  assert.equal(accepting("[]", "file:///w.json", "shop", change), undefined);
});
