import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MemoryHost } from "@apiward/engine";
import { openapiPack } from "@apiward/format-openapi";
import { literal } from "../../../scripts/build-docs.ts";
import { curlOf, openSession, parseInline, parseMarkdown, safeLink } from "../src/index.ts";

describe("Markdown of descriptions", () => {
  it("reads what descriptions use", () => {
    assert.deepEqual(parseMarkdown("# Title #1\n\nSome **bold *and* text** with `code`.\nNext line  \nafter a break"), [
      { kind: "h", level: 1, list: ["Title #1"] },
      { kind: "p", list: ["Some ", { kind: "strong", list: ["bold ", { kind: "em", list: ["and"] }, " text"] }, " with ", { kind: "code", text: "code" }, ". Next line", { kind: "break" }, "after a break"].map((x) => x) },
    ] as never);
    const [list, code, table] = parseMarkdown("- a\n  - b\n- c\n\n```json\n{ \"*a*\": 1 }\n```\n\n| A | B |\n|---|---|\n| 1 \\| 2 | `x` |") as never as [{ items: unknown[][] }, unknown, { head: unknown[]; rows: unknown[][] }];
    assert.deepEqual(list.items, [[{ kind: "p", list: ["a"] }, { kind: "list", ordered: false, start: 1, items: [[{ kind: "p", list: ["b"] }]] }], [{ kind: "p", list: ["c"] }]]);
    assert.deepEqual(code, { kind: "code", text: '{ "*a*": 1 }' });
    assert.deepEqual([table.head, table.rows], [[["A"], ["B"]], [[["1 | 2"], [{ kind: "code", text: "x" }]]]]);
  });

  it("leaves names and other signs alone", () => {
    for (const text of ["snake_case_name", "2 * 3 * 4", "a ** b", "<b>x</b>", "[not a link]", "`open", "*open", "[x](y", "5 < 6"]) assert.deepEqual(parseInline(text), [text]);
    assert.deepEqual(parseInline("\\*a\\*"), ["*a*"]);
  });

  it("links only to web pages and mail", () => {
    assert.deepEqual(parseInline("see [docs](https://a.test/x) or https://b.test/y."), ["see ", { kind: "link", href: "https://a.test/x", list: ["docs"] }, " or ", { kind: "link", href: "https://b.test/y", list: ["https://b.test/y"] }, "."]);
    for (const url of ["javascript:alert(1)", " javascript:alert(1)", "java\nscript:x", "data:text/html,x", "/local", "vbscript:x", "//a.test"]) assert.equal(safeLink(url), undefined, url);
    assert.ok(!JSON.stringify(parseMarkdown("[a](javascript:alert(1)) ![b](data:x)")).includes('"link"'));
  });
});

describe("curl", () => {
  it("asks for what the operation is", () => {
    const at = "https://a.test/s";
    assert.match(curlOf("GET", at, {}, "{}"), /^curl -X 'GET' --url/);
    assert.equal(curlOf("HEAD", at, {}, ""), "curl --head --url 'https://a.test/s'");
    const form = { "content-type": "multipart/form-data", "x-a": "1" };
    assert.equal(curlOf("POST", at, form, "(text of the mock)", [{ name: "file" }, { name: "note", value: "@it's" }]), "curl -X 'POST' --url 'https://a.test/s' \\\n  -H 'x-a: 1' \\\n  -F 'file=@file' \\\n  --form-string 'note=@it'\\''s'");
    assert.equal(curlOf("PUT", at, { "content-type": "image/png" }, "(text of the mock)", [{ name: "" }]), "curl -X 'PUT' --url 'https://a.test/s' \\\n  -H 'content-type: image/png' \\\n  --data-binary '@file'");
  });

  it("has everything in quotes", () => {
    assert.equal(curlOf("GET", "https://a.test/x?y=1&z=$(id)", {}, ""), "curl --url 'https://a.test/x?y=1&z=$(id)'");
    assert.equal(curlOf("X`id`", "https://a.test/'", { "x-a": "it's" }, '{"a":"\'; rm -rf"}'), `curl -X 'X\`id\`' --url 'https://a.test/'\\''' \\\n  -H 'x-a: it'\\''s' \\\n  --data-raw '{"a":"'\\''; rm -rf"}'`);
  });
});

it("finds the operation at a line", async () => {
  const files = {
    "mem:///a.yaml": `openapi: 3.1.0
info: { title: A, version: "1" }
paths:
  /a:
    summary: first
    get:
      responses: {}
    post:
      responses: {}
    parameters: []
  /b: { get: { responses: {} }, put: { responses: {} } }
  /c: { $ref: c.yaml }
components: {}
`,
    "mem:///c.yaml": "delete:\n  responses: {}\n",
  };
  const session = openSession([{ id: "a", pack: openapiPack, graph: await openapiPack.assemble("mem:///a.yaml", new MemoryHost(files)) }], (uri) => uri.slice(7));
  const lines = (path: string, count: number) => Array.from({ length: count }, (_, i) => session.at(path, i + 1)?.operation);
  assert.deepEqual(lines("a.yaml", 13), [undefined, undefined, undefined, "GET /a", "GET /a", "GET /a", "GET /a", "POST /a", "POST /a", "GET /a", "GET /b", "DELETE /c", undefined]);
  assert.deepEqual(lines("c.yaml", 2), ["DELETE /c", "DELETE /c"]);
  assert.equal(session.at("other.yaml", 1), undefined);
});

it("the file for other pages can be a part of HTML", () => {
  const data = { "</script>": ["<!--", "\u2028\u2029", "\"'\\"] };
  assert.doesNotMatch(literal(data), /[<>\u2028\u2029]/);
  assert.deepEqual(JSON.parse(literal(data)), data);
});
