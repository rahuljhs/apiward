import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MemoryHost } from "@apiward/engine";
import { openapiPack } from "@apiward/format-openapi";
import { literal } from "../../../scripts/build-docs.ts";
import { answerWith, type Turn } from "../src/data.ts";
import { readPage, slugOf } from "../src/pages.ts";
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

describe("pages of the team (packages/docs/src/pages.ts)", () => {
  const base = "https://a.test/docs/guides/start.md";
  const title = (name: string, text: string, given?: string) => readPage(name, text, base, given).title;

  it("has the title that is nearest", () => {
    assert.equal(title("guides/getting-started.md?v=2", "Text"), "Getting started");
    assert.equal(title("a.md", "\uFEFF# The *first* `one`\n\nText"), "The first one");
    assert.equal(title("a.md", "---\r\nlayout: x\r\ntitle: \"Front\"\r\n---\r\n# Heading"), "Front");
    assert.equal(title("a.md", "---\ntitle: Front\n---\n# Heading", "Given"), "Given");
    // The heading isn't there twice, and other rules and headings stay
    assert.deepEqual(readPage("a.md", "# A\n\n## B", base).blocks, [{ kind: "h", level: 2, list: ["B"] }]);
    assert.deepEqual(readPage("a.md", "---\nno end", base).blocks.map((b) => b.kind), ["rule", "p"]);
  });

  it("keeps a first heading that isn't the title", () => {
    const { headed, blocks } = readPage("a.md", "# Errors", base, "When it fails");
    assert.deepEqual([headed, blocks.length], [false, 1]);
    assert.equal(readPage("a.md", "# Errors", base, "Errors").headed, true);
  });

  it("has the addresses of headings that GitHub makes", () => {
    for (const [text, slug] of [["Retry *later*, `now`", "retry-later-now"], ["🚀 Go", "-go"], ["हिन्दी गाइड", "हिन्दी-गाइड"], ["A_b-c  d", "a_b-c--d"]] as const) assert.equal(slugOf(parseInline(text)), slug);
  });

  it("has links within a page that isn't on the web", () => {
    const [p] = readPage("A", "[Place](#POST%20/orders) [b](b.md)", "file:///a/index.html", "A", false).blocks;
    assert.deepEqual(p, { kind: "p", list: [{ kind: "link", href: "file:///a/index.html#POST%20/orders", list: ["Place"] }, " ", "b"] });
  });

  it("reads a picture in a link, and brackets that aren't one", () => {
    const link = (href: string, list: unknown[]) => ({ kind: "link", href, list });
    assert.deepEqual(parseInline("[![How](flow.png)](https://x.test)", 0, base), [link("https://x.test/", [{ kind: "image", src: "https://a.test/docs/guides/flow.png", text: "How" }])]);
    assert.deepEqual(parseInline("[![How](https://a.test/f.png)](https://x.test)"), [link("https://x.test", ["How"])]);
    assert.deepEqual(parseInline("[a] and [b](https://x.test)"), ["[a] and ", link("https://x.test", ["b"])]);
    assert.deepEqual(parseInline("[`x]` \\] y](https://x.test)"), [link("https://x.test", [{ kind: "code", text: "x]" }, " ] y"])]);
  });

  it("has links and pictures that start from its file, and none that run something", () => {
    const [p] = readPage("a.md", "[b](errors.md#retries) ![c d](/x.png) [e](#POST%20/orders) [f](javascript:alert(1)) ![g](data:x) [h](../up.md)", base).blocks;
    assert.deepEqual(p?.kind === "p" && p.list.filter((n) => typeof n !== "string"), [
      { kind: "link", href: "https://a.test/docs/guides/errors.md#retries", list: ["b"] },
      { kind: "image", src: "https://a.test/x.png", text: "c d" },
      { kind: "link", href: `${base}#POST%20/orders`, list: ["e"] },
      { kind: "link", href: "https://a.test/docs/up.md", list: ["h"] },
    ]);
    // A description still loads nothing
    assert.ok(!JSON.stringify(parseMarkdown("![a](https://a.test/x.png)")).includes("image"));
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

describe("data of the answers (packages/docs/src/data.ts)", () => {
  const object = { type: "object", required: ["id"], properties: { id: { type: "integer" } } };
  /** What a reader sees who sends this often: where the data is from, and the body. */
  const sends = async (contents: readonly object[], data: "generated" | "example") => {
    let shown: Turn = {};
    const seen: { status: number | undefined; source: string | undefined; body: string | undefined }[] = [];
    for (const [i, content] of contents.entries()) {
      const spec = JSON.stringify({ openapi: "3.1.0", info: { title: "A", version: "1" }, paths: { "/a": { get: { responses: { 200: { description: "OK", content } } } } } });
      const session = openSession([{ id: "a", pack: openapiPack, graph: await openapiPack.assemble("mem:///a.json", new MemoryHost({ "mem:///a.json": spec })) }], (uri) => uri);
      const ask = async (made: number | undefined) => ({ sent: session.send({ api: "a", operation: 0, fields: [], prefer: made === undefined ? {} : { made } })! });
      // Loaded, and then sent; an edit of the description loads it again
      for (const again of i === 0 ? [false, true, true] : [false, true]) {
        const { sent, turn } = await answerWith(ask, data, shown, again);
        shown = turn;
        seen.push({ status: sent?.answer.status, source: sent?.answer.source, body: sent?.answer.body });
      }
    }
    return seen;
  };
  const both = { "application/json": { schema: object, example: { id: 7 } } };

  it("generates other data each time, or gives the same example", async () => {
    const generated = await sends([both], "generated");
    assert.ok(generated.every((s) => s.status === 200 && s.source === "generated"));
    assert.equal(new Set(generated.map((s) => s.body)).size, 3);
    const example = await sends([both], "example");
    assert.ok(example.every((s) => s.source === "example" && s.body === example[0]?.body));
    assert.equal(new Set((await sends([{ "application/json": { schema: object } }], "example")).map((s) => s.body)).size, 3, "without an example");
  });

  it("keeps showing what is wrong with the example", async () => {
    assert.deepEqual((await sends([{ "application/json": { schema: object, example: { id: "x" } } }], "example")).map((s) => s.status), [500, 500, 500]);
  });

  it("gives the example where nothing can be generated, also after an edit", async () => {
    const xml = { "application/xml": { schema: object, example: "<order/>" } };
    assert.ok((await sends([xml], "generated")).every((s) => s.status === 200 && s.source === "example"));
    assert.deepEqual((await sends([both, xml], "generated")).slice(3).map((s) => [s.status, s.source]), [[200, "example"], [200, "example"]]);
  });
});
