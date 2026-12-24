import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { encodePointer, positionAt, toValue, type Document } from "../src/model.ts";
import { parseJson } from "../src/syntax/json.ts";
import { JsonPathError, normalizedPath, parseJsonPath, patternProblems, queryJsonPath } from "../src/jsonpath/index.ts";
import { translate } from "../src/jsonpath/iregexp.ts";

const spec = {
  openapi: "3.1.0",
  info: { title: "Pets", version: "1" },
  paths: {
    "/pets": {
      get: { operationId: "listPets", responses: { "200": { description: "ok" } } },
      post: { operationId: "createPet", deprecated: true, responses: { "201": { description: "created" } } },
    },
    "/pets/{id}": {
      get: { operationId: "getPet", responses: { "200": { description: "ok" }, "404": { description: "missing" } } },
    },
  },
  components: {
    schemas: {
      Pet: { type: "object", properties: { id: { type: "integer" }, tag: { type: "string" } } },
      Error: { type: "object", properties: { message: { type: "string" } } },
    },
  },
};

const text = JSON.stringify(spec, null, 2);
const doc = parseJson(text, "mem:///openapi.json").doc as Document;

const pointers = (q: string) => queryJsonPath(q, doc.root).map((m) => encodePointer(m.path));

describe("JSONPath on OpenAPI-shaped documents", () => {
  it("selects every operation's responses", () => {
    assert.deepEqual(pointers("$.paths[*][*].responses"), [
      "/paths/~1pets/get/responses",
      "/paths/~1pets/post/responses",
      "/paths/~1pets~1{id}/get/responses",
    ]);
  });

  it("finds properties at any depth with ..", () => {
    assert.deepEqual(pointers("$..properties"), [
      "/components/schemas/Pet/properties",
      "/components/schemas/Error/properties",
    ]);
  });

  it("filters operations by a field", () => {
    const matches = queryJsonPath("$.paths[*][?@.deprecated == true]", doc.root);
    assert.deepEqual(matches.map((m) => toValue(m.node)), [spec.paths["/pets"].post]);
    assert.deepEqual(matches.map((m) => normalizedPath(m.path)), ["$['paths']['/pets']['post']"]);
  });

  it("supports functions: count, length, match, search, value", () => {
    assert.deepEqual(pointers("$.paths[?count(@.*) > 1]"), ["/paths/~1pets"]);
    assert.deepEqual(pointers("$.paths[*][?length(@.responses) == 2]"), ["/paths/~1pets~1{id}/get"]);
    assert.deepEqual(pointers("$.paths[*][?match(@.operationId, 'get.*')]"), ["/paths/~1pets~1{id}/get"]);
    assert.deepEqual(pointers("$.paths[*][?search(@.operationId, 'Pets')]"), ["/paths/~1pets/get"]);
    assert.deepEqual(pointers("$.components.schemas[?value(@..type) == 'object']"), []); // several types → Nothing
  });

  it("returns matches whose nodes carry source positions", () => {
    const [m] = queryJsonPath("$.paths['/pets'].post.operationId", doc.root);
    assert.ok(m);
    const start = positionAt(doc, m.node.range.start);
    assert.equal(text.slice(m.node.range.start, m.node.range.end), '"createPet"');
    assert.equal(text.split("\n")[start.line - 1]?.includes('"operationId": "createPet"'), true);
  });

  it("selects slices, negative indexes and unions", () => {
    const arr = parseJson("[0,1,2,3,4,5]", "mem:///a.json").doc as Document;
    const vals = (q: string) => queryJsonPath(q, arr.root).map((m) => toValue(m.node));
    assert.deepEqual(vals("$[1:4:2]"), [1, 3]);
    assert.deepEqual(vals("$[::-2]"), [5, 3, 1]);
    assert.deepEqual(vals("$[-1, 0]"), [5, 0]);
    assert.deepEqual(vals("$[?@ >= 4]"), [4, 5]);
  });
});

describe("JSONPath errors", () => {
  const err = (q: string) => {
    const r = parseJsonPath(q);
    assert.ok("error" in r, `expected ${q} to be invalid`);
    return r.error;
  };

  it("explains common mistakes with offsets", () => {
    assert.deepEqual(err(""), { message: "Empty query: a JSONPath query starts with '$'", offset: 0 });
    assert.deepEqual(err("paths"), { message: "A query must start with '$'", offset: 0 });
    assert.deepEqual(err("$.paths "), { message: "Trailing whitespace is not allowed", offset: 7 });
    assert.equal(err("$.paths[").offset, 8);
    assert.match(err("$.paths[").message, /expected a selector .* found end of query/i);
    assert.deepEqual(err("$[?@.a = 1]"), { message: "Use '==' to compare, not '='", offset: 7 });
    assert.match(err("$[?@.* == 1]").message, /Only singular queries/);
    assert.match(err("$[?length(@.a)]").message, /returns a value, not a test/);
    assert.match(err("$[?count(1) > 0]").message, /expects a query/);
    assert.match(err("$[?foo(@)]").message, /Unknown function 'foo\(\)'/);
    assert.deepEqual(err("$[01]"), { message: "Leading zeros are not allowed in integers", offset: 2 });
    assert.match(err("$[9007199254740992]").message, /out of range/);
    assert.match(err("$.1a").message, /can't start with a digit/);
    assert.match(err("$['a").message, /Unterminated string/);
    assert.match(err("$[?'x']").message, /literal on its own is not a test/);
  });

  it("queryJsonPath throws JsonPathError with the offset", () => {
    assert.throws(
      () => queryJsonPath("$..", doc.root),
      (e: unknown) => e instanceof JsonPathError && e.offset === 3,
    );
  });
});

describe("I-Regexp translation", () => {
  it("rejects what RFC 9485 forbids and translates the rest", () => {
    assert.equal(translate("a+b?"), "a+b?");
    assert.equal(translate("."), "[^\\n\\r]");
    assert.equal(translate("\\p{Lu}+"), "\\p{Lu}+");
    assert.equal(translate("[a-c]"), "[a-c]");
    assert.equal(translate("^a$") !== undefined, true); // ^ and $ are ordinary characters
    assert.equal(translate("\\d"), undefined); // no \d in I-Regexp
    assert.equal(translate("a{2,1}"), undefined);
    assert.equal(translate("(?:a)"), undefined);
    assert.equal(translate("[z-a]"), undefined);
    assert.equal(translate("a*?"), undefined); // no lazy quantifiers
  });
});

describe("patterns that can't do what was meant", () => {
  const problems = (query: string) => {
    const parsed = parseJsonPath(query);
    assert.ok("ast" in parsed, query);
    return patternProblems(parsed.ast).map((p) => `${p.invalid ? "invalid" : "anchor"} ${/'(.*?)'(?::| (?:is|are) )/.exec(p.message)?.[1]}`);
  };
  it("finds the ones that aren't valid I-Regexp, wherever they are in the query", () => {
    assert.deepEqual(problems("$..properties[?search(key(@), '\\\\w+')]"), ["invalid \\w+"]);
    for (const p of ["\\\\d", "a\\\\b", "(?i)a", "a*?", "[", "(a", "a{2,1}"]) assert.equal(problems(`$[?match(@.a, '${p}')]`).length, 1, p);
    assert.deepEqual(problems("$[?@.a == 1 && (!match(@.b, '[') || count(@.c[?search(@, '(')]) > 1)]"), ["invalid [", "invalid ("]);
  });
  it("finds anchors, but not where they are characters", () => {
    for (const p of ["^am", "am$", "^am$", "a|^b", "(^a)", "(a$)b", "a$|b"]) assert.deepEqual(problems(`$[?search(@.a, '${p}')]`), [`anchor ${p}`], p);
    for (const p of ["am.*", "[^a]b", "[$]", "a[$]", "\\\\^a", "a^b", "$a", "[|^]", ""]) assert.deepEqual(problems(`$[?search(@.a, '${p}')]`), [], p);
  });
  it("takes a pattern with very many groups", () => {
    assert.equal(problems(`$[?match(@.a, '${"(".repeat(100_000)}a${")".repeat(100_000)}')]`).length, 1);
    assert.deepEqual(problems(`$[?match(@.a, '${"(a)".repeat(10_000)}')]`), [], "beside each other");
    assert.deepEqual(problems(`$[?match(@.a, '${"(".repeat(100)}a${")".repeat(100)}')]`), []);
  });
  it("leaves patterns alone that aren't known yet, and other functions", () => {
    for (const q of ["$[?match(@.a, @.b)]", "$[?@.a == '^b']", "$['^a']", "$[?length(@.a) > 1]"]) assert.deepEqual(problems(q), [], q);
  });
});
