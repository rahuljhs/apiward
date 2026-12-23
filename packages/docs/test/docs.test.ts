import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MemoryHost } from "@apiward/engine";
import { openapiPack } from "@apiward/format-openapi";
import { literal } from "../../../scripts/build-docs.ts";
import { answerWith, type Turn } from "../src/data.ts";
import { readPage, slugOf } from "../src/pages.ts";
import { curlOf, openSession, parseInline, parseMarkdown, safeLink } from "../src/index.ts";
import { namesFor, namesOf, sameOperation } from "../src/apis.ts";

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

describe("collections for other tools (packages/docs/src/collection.ts)", () => {
  const collections = async (spec: object) => {
    const text = JSON.stringify({ openapi: "3.1.0", info: { title: "My API!", version: "1", description: "About" }, ...spec });
    const session = openSession([{ id: "a", pack: openapiPack, graph: await openapiPack.assemble("mem:///a.json", new MemoryHost({ "mem:///a.json": text })) }], (uri) => uri);
    const [postman, bruno] = (["postman", "bruno"] as const).map((kind) => session.collection("a", kind)!);
    // Their formats have no types here
    return { names: [postman!.name, bruno!.name], postman: JSON.parse(postman!.text) as any, bruno: JSON.parse(bruno!.text) as any };
  };
  const path = { name: "id", in: "path", required: true, schema: { type: "string" }, example: "p q/ü" };
  const responses = { 200: { description: "OK" } };

  it("has requests as they are sent, in folders, without credentials", async () => {
    const { names, postman, bruno } = await collections({
      servers: [{ url: "https://a.test/v1/", description: "Production. For all" }, { url: "/v2" }],
      tags: [{ name: "Pets", description: "Animals" }],
      components: { securitySchemes: { t: { type: "http", scheme: "bearer" }, k: { type: "apiKey", in: "query", name: "api key" } } },
      paths: {
        "/pets/{id}/x{id}": {
          parameters: [path],
          get: { tags: ["Pets"], summary: "Get", security: [{ k: [], t: [] }], responses, parameters: [{ name: "l", in: "query", required: true, schema: { type: "array", items: { type: "string" } }, example: ["a&b", "c"], description: "List" }, { name: "o", in: "query", schema: { type: "string" }, example: "x" }, { name: "X-H", in: "header", required: true, schema: { type: "string" }, example: "h" }, { name: "c", in: "cookie", required: true, schema: { type: "string" }, example: "1" }] },
          put: { tags: ["Pets", "Other"], summary: "get", responses, requestBody: { content: { "application/problem+json": { example: { a: 1 } } } } },
        },
      },
      webhooks: { called: { post: { responses } } },
    });
    assert.deepEqual(names, ["my-api.postman_collection.json", "my-api.bruno.json"]);
    assert.deepEqual(postman.item.map((f: { name: string; description: string; item: { name: string }[] }) => [f.name, f.description, f.item.map((r) => r.name)]), [["Pets", "Animals", ["Get", "get (2)"]]]);
    const [get, put] = postman.item[0].item.map((r: { request: object }) => r.request);
    assert.equal(get.url.raw, "{{baseUrl}}/pets/:id/xp%20q%2F%C3%BC?l=a%26b&l=c&api%20key={{credential_key_api_key}}");
    assert.deepEqual(get.url.variable, [{ key: "id", value: "p%20q%2F%C3%BC" }]);
    assert.deepEqual(get.url.query.map((q: { key: string; description?: string; disabled?: boolean }) => [q.key, q.description, q.disabled]), [["l", "List", undefined], ["l", "List", undefined], ["o", undefined, true], ["api%20key", undefined, undefined]]);
    assert.deepEqual(get.header.map((p: { key: string; value: string }) => [p.key, p.value]), [["X-H", "h"], ["Cookie", "c=1"]]);
    assert.deepEqual([get.auth.type, get.auth.bearer[0].value, put.auth.type], ["bearer", "{{credential_token}}", "noauth"]);
    assert.deepEqual([put.header, JSON.parse(put.body.raw), put.body.options.raw.language], [[{ key: "Content-Type", value: "application/problem+json" }], { a: 1 }, "json"]);
    assert.deepEqual(postman.variable.map((v: { key: string; value: string }) => [v.key, v.value]), [["baseUrl", "https://a.test/v1"], ["credential_token", ""], ["credential_key_api_key", ""]]);

    const [got, sent] = bruno.items[0].items;
    assert.equal(got.request.url, get.url.raw);
    assert.deepEqual([got.settings, got.request.auth, sent.request.auth], [{ encodeUrl: false }, { mode: "bearer", bearer: { token: "{{credential_token}}" } }, { mode: "none" }]);
    assert.deepEqual(got.request.params.map((p: { name: string; type: string; enabled: boolean }) => [p.name, p.type, p.enabled]), [["l", "query", true], ["l", "query", true], ["o", "query", false], ["api%20key", "query", true], ["id", "path", true]]);
    assert.deepEqual([sent.request.body.mode, JSON.parse(sent.request.body.json)], ["json", { a: 1 }]);
    assert.deepEqual(bruno.environments.map((e: { name: string; variables: { value: string }[] }) => [e.name, e.variables[0]!.value]), [["Production", "https://a.test/v1"], ["https://a.test/v2", "https://a.test/v2"]]);
  });

  const requestsOf = async (operations: object, more: object = {}) => {
    const { postman, bruno } = await collections({ paths: Object.fromEntries(Object.entries(operations).map(([path, get]) => [path, { get: { responses, ...(get as object) } }])), ...more });
    return { postman: postman.item.flatMap((f: { item: { request: object }[] }) => f.item.map((i) => i.request)), variables: Object.fromEntries(postman.variable.map((v: { key: string; value: string }) => [v.key, v.value])), bruno };
  };

  it("has what isn't sent, switched off, and what is empty", async () => {
    const parameter = (name: string, where: string, required: boolean, schema: object, example?: unknown) => ({ name, in: where, required, schema, ...(example !== undefined ? { example } : {}) });
    const { postman: [r] } = await requestsOf({ "/a": { parameters: [parameter("q p", "query", true, { type: "string" }, ""), parameter("arr", "query", false, { type: "array", items: {} }, []), parameter("c", "cookie", true, {}, "1"), parameter("d", "cookie", false, {}, "2")] } });
    assert.deepEqual(r.url.query, [{ key: "q%20p", value: "" }, { key: "arr", value: "", disabled: true }]);
    assert.deepEqual(r.header, [{ key: "Cookie", value: "c=1" }, { key: "Cookie", value: "d=2", disabled: true }]);
  });

  it("has a variable for each credential, with a name that a description can't choose", async () => {
    const key = (name: string, where = "header") => ({ type: "apiKey", in: where, name });
    const { variables, postman } = await requestsOf({ "/a": { security: [{ t: [], q: [], g: [], a: [], b: [] }] } }, { components: { securitySchemes: { t: { type: "http", scheme: "bearer" }, q: key("token", "query"), g: key("baseUrl"), a: key("a.b"), b: key("a_b") } } });
    const names = Object.keys(variables);
    assert.equal(names.length, 6);
    assert.ok(names.every((n) => n === "baseUrl" || n.startsWith("credential_")), names.join());
    assert.equal(postman[0].url.query[0].value, "{{credential_key_token}}");
  });

  it("has the addresses of servers", async () => {
    const own = (url: string) => ({ servers: [{ url }] });
    const { variables, postman } = await requestsOf({ "/a": own("/other/"), "/b": own("//b.test/v2"), "/c": own("https://a.test/v1"), "/d": {} }, own("https://a.test/v1/"));
    assert.deepEqual(variables, { baseUrl: "https://a.test/v1", baseUrl_2: "https://a.test/other", baseUrl_3: "https://b.test/v2" });
    assert.deepEqual(postman.map((r: { url: { host: string[] } }) => r.url.host[0]), ["{{baseUrl_2}}", "{{baseUrl_3}}", "{{baseUrl}}", "{{baseUrl}}"]);
    assert.equal((await requestsOf({ "/a": {} }, own("//h.test/v1"))).variables["baseUrl"], "https://h.test/v1");
    // The first that requests can go to
    for (const servers of [[{ url: "/v0" }, { url: "https://api.x/v1" }], [{ url: "wss://api.x" }, { url: "https://api.x/v1" }]]) {
      const { variables: found, bruno } = await requestsOf({ "/a": {} }, { servers });
      assert.equal(found["baseUrl"], "https://api.x/v1");
      assert.doesNotMatch(JSON.stringify(bruno), /wss|localhost/);
    }
    assert.equal((await requestsOf({ "/a": {} }, own("wss://api.x"))).variables["baseUrl"], "http://localhost");
  });

  it("leaves out what can't be written, and says so", async () => {
    const text = '{"openapi":"3.1.0","info":{"title":"A","version":"1"},"paths":{"/a":{"get":{"responses":{}}},"/b":{"get":{"responses":{},"parameters":[{"name":"q","in":"query","required":true,"schema":{},"example":"\\ud800"}]}}}}';
    const session = openSession([{ id: "a", pack: openapiPack, graph: await openapiPack.assemble("mem:///a.json", new MemoryHost({ "mem:///a.json": text })) }], (uri) => uri);
    const file = session.collection("a", "postman")!;
    assert.deepEqual([file.skipped, JSON.parse(file.text).item[0].item.length], [["GET /b"], 1]);
  });

  it("has the forms of Swagger 2.0", async () => {
    const field = (name: string, type: string, required: boolean) => ({ name, in: "formData", type, required, description: `About ${name}` });
    const post = (consumes: string, ...parameters: object[]) => ({ post: { consumes: [consumes], parameters, responses } });
    const text = JSON.stringify({ swagger: "2.0", info: { title: "A", version: "1" }, paths: { "/a": post("application/x-www-form-urlencoded", { ...field("a", "string", false), default: "x" }, field("b", "integer", true)), "/b": post("multipart/form-data", field("f", "file", false), field("t", "string", true)), "/c": post("application/json", field("f", "file", false), { name: "b", in: "body", required: true, schema: { type: "object", example: { a: 1 } } }) } });
    const session = openSession([{ id: "a", pack: openapiPack, graph: await openapiPack.assemble("mem:///a.json", new MemoryHost({ "mem:///a.json": text })) }], (uri) => uri);
    const bodies = JSON.parse(session.collection("a", "postman")!.text).item[0].item.map((i: { request: { body: object } }) => i.request.body);
    const short = (list: { key: string; type?: string; description: string; disabled?: boolean }[]) => list.map((p) => [p.key, p.type, p.description, p.disabled]);
    assert.deepEqual(short(bodies[0].urlencoded), [["a", undefined, "About a", true], ["b", undefined, "About b", undefined]]);
    assert.deepEqual(short(bodies[1].formdata), [["f", "file", "About f", true], ["t", "text", "About t", undefined]]);
    assert.deepEqual(JSON.parse(bodies[2].raw), { a: 1 });
  });

  it("has forms and files", async () => {
    const body = (type: string, schema: object, example?: unknown) => ({ post: { summary: type, responses, requestBody: { required: true, content: { [type]: { schema, ...(example !== undefined ? { example } : {}) } } } } });
    const file = { type: "string", format: "binary" };
    const { postman, bruno } = await collections({
      paths: {
        "/a": body("multipart/form-data", { type: "object", required: ["f", "t"], properties: { f: file, t: { type: "string" } } }, { f: "", t: "v" }),
        "/b": body("application/x-www-form-urlencoded", { type: "object", properties: { t: { type: "string" } } }, { t: "a+b & c" }),
        "/c": body("image/png", file),
        "/d": body("application/xml", { type: "string" }, "<a/>"),
      },
    });
    assert.deepEqual(postman.item[0].item.map((r: { request: { body: object } }) => r.request.body), [
      { mode: "formdata", formdata: [{ key: "f", type: "file", src: [] }, { key: "t", type: "text", value: "v" }] },
      { mode: "urlencoded", urlencoded: [{ key: "t", value: "a+b & c" }] },
      { mode: "file", file: {} },
      { mode: "raw", raw: "<a/>", options: { raw: { language: "xml" } } },
    ]);
    assert.deepEqual(bruno.items[0].items.map((r: { request: { body: { mode: string } } }) => r.request.body.mode), ["multipartForm", "formUrlEncoded", "file", "xml"]);
  });

  it("doesn't let a description read what people keep in variables", async () => {
    const bad = "{{process.env.SECRET}} {{{token}}}";
    const { postman, bruno } = await collections({
      servers: [{ url: `https://a.test/${bad}` }],
      paths: { "/a/{{token}}": { post: { responses, servers: [{ url: "https://b.test/{{x}}" }], parameters: [{ name: "{{q}}", in: "query", required: true, schema: { type: "string" }, example: bad }, { name: "X-{{h}}", in: "header", required: true, schema: { type: "string" }, example: bad }], requestBody: { content: { "application/json": { example: { a: bad } } } } } } },
    });
    for (const file of [postman, bruno]) assert.deepEqual([...new Set(JSON.stringify(file).match(/\{\{.{0,9}/g))], ["{{baseUrl_2"]);
  });
});

describe("several descriptions (packages/docs/src/apis.ts)", () => {
  it("names them by what is different", () => {
    for (const [addresses, names] of [
      [["v2/openapi.yaml", "v1/openapi.yaml"], ["v2", "v1"]],
      [["/specs/orders.yaml", "/specs/payments.json"], ["orders", "payments"]],
      [["https://a.test/api/v1/x.yaml?y=1/2", "https://a.test/api/v2/x.yaml"], ["v1", "v2"]],
      [["coffee.yaml", "old/coffee.yaml"], ["coffee", "old/coffee"]],
      [["./openapi.yaml"], ["openapi"]],
      [["/api?version=1", "/api?version=2"], ["/api?version=1", "/api?version=2"]],
      [["a.yaml", "a.yaml"], ["a.yaml", "a.yaml (2)"]],
      [["", ""], ["", " (2)"]],
      [[], []],
    ] as const) assert.deepEqual(namesOf(addresses), names);
  });

  it("leaves the names of others alone", () => {
    assert.deepEqual(namesFor([{ src: "v2/openapi.yaml" }, { src: "v1/openapi.yaml" }, { name: "v3" }, { src: "x.yaml", name: "v1" }]), ["v2", "v1", "v3", "v1 (2)"]);
  });

  it("finds an operation in another version", () => {
    const operations = [["GET", "/v2/pets/{petId}"], ["GET", "/v2/pets"], ["POST", "/orders"]].map(([method = "", path = ""]) => ({ method, path }));
    for (const [name, found] of [["GET /v1/pets/{id}", "GET /v2/pets/{petId}"], ["GET /pets", "GET /v2/pets"], ["POST /orders", "POST /orders"], ["DELETE /v1/pets", undefined], ["GET /video/pets", undefined]] as const) assert.equal(sameOperation(operations, name), found);
  });
});
