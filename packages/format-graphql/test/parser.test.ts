import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { at, positionAt, toValue, type ScalarNode } from "@apiward/engine";
import { parseGraphql } from "../src/index.ts";
import { blockStringValue } from "../src/syntax/lexer.ts";

const parse = (text: string) => parseGraphql(text, "mem:///s.graphql");
const value = (text: string) => {
  const r = parse(text);
  assert.ok(r.doc, JSON.stringify(r.diagnostics));
  return toValue(r.doc.root) as any;
};
const error = (text: string) => {
  const r = parse(text);
  assert.equal(r.doc, undefined, "expected a syntax error");
  const d = r.diagnostics.at(-1)!;
  assert.equal(d.ruleId, "graphql/syntax");
  return d;
};

describe("graphql parser: tree shape", () => {
  it("keys definitions by name with stable pointers", () => {
    const v = value(`
      "A user"
      type User implements Node & Entity @key(fields: "id") {
        "The id" id: ID!
        posts(first: Int = 10, after: String): [Post!]! @deprecated(reason: "use feed")
      }
      interface Node { id: ID! }
      interface Entity implements Node { id: ID! }
      union SearchResult = | User | Post
      enum Role { ADMIN @deprecated USER }
      input Filter { role: Role = ADMIN, tags: [String!] = ["a", "b"], nested: Filter }
      scalar DateTime @specifiedBy(url: "https://example.com")
      directive @key(fields: String!) repeatable on OBJECT | INTERFACE
      type Post { id: ID! }
    `);
    assert.deepEqual(Object.keys(v.types), ["User", "Node", "Entity", "SearchResult", "Role", "Filter", "DateTime", "Post"]);
    assert.deepEqual(v.types.User, {
      kind: "OBJECT",
      description: "A user",
      interfaces: ["Node", "Entity"],
      directives: [{ name: "key", args: { fields: "id" } }],
      fields: {
        id: { description: "The id", type: "ID!" },
        posts: {
          args: { first: { type: "Int", default: 10 }, after: { type: "String" } },
          type: "[Post!]!",
          directives: [{ name: "deprecated", args: { reason: "use feed" } }],
        },
      },
    });
    assert.deepEqual(v.types.Entity.interfaces, ["Node"]);
    assert.deepEqual(v.types.SearchResult.members, ["User", "Post"]);
    assert.deepEqual(Object.keys(v.types.Role.values), ["ADMIN", "USER"]);
    assert.deepEqual(v.types.Filter.inputFields.tags.default, ["a", "b"]);
    assert.deepEqual(v.directiveDefinitions.key, { args: { fields: { type: "String!" } }, repeatable: true, locations: ["OBJECT", "INTERFACE"] });
  });

  it("keeps enum values distinct from strings via the scalar style", () => {
    const r = parse(`input F { a: Role = ADMIN, b: String = "ADMIN" }`);
    const a = at(r.doc!.root, ["types", "F", "inputFields", "a", "default"]) as ScalarNode;
    const b = at(r.doc!.root, ["types", "F", "inputFields", "b", "default"]) as ScalarNode;
    assert.equal(a.style, "plain");
    assert.equal(b.style, "double");
  });

  it("parses schema definitions, extensions and type extensions", () => {
    const v = value(`
      schema @a { query: Q mutation: M }
      extend schema @b
      extend schema { subscription: S }
      extend type Q implements I @x
      extend type Q { more: Int }
      extend union U = C
      extend enum E { Z }
      extend input In { y: Int }
      extend scalar Sc @d
      extend interface I { j: Int }
    `);
    assert.deepEqual(v.schema, [{ directives: [{ name: "a" }], operationTypes: { query: "Q", mutation: "M" } }]);
    assert.equal(v.schemaExtensions.length, 2);
    assert.deepEqual(
      v.typeExtensions.map((e: any) => `${e.kind} ${e.name}`),
      ["OBJECT Q", "OBJECT Q", "UNION U", "ENUM E", "INPUT_OBJECT In", "SCALAR Sc", "INTERFACE I"],
    );
  });

  it("records UTF-16 ranges for names, types and values", () => {
    const text = 'type T {\n  "émoji 😀"\n  name: String!\n}';
    const r = parse(text);
    const doc = r.doc!;
    const fields = at(doc.root, ["types", "T", "fields"]) as any;
    const field = fields.entries[0];
    assert.equal(field.key, "name");
    assert.deepEqual(positionAt(doc, field.keyRange.start), { line: 3, column: 3 });
    const type = at(doc.root, ["types", "T", "fields", "name", "type"])!;
    assert.equal(text.slice(type.range.start, type.range.end), "String!");
  });
});

describe("graphql parser: lexical grammar", () => {
  it("decodes string escapes, including variable-width and surrogate-pair Unicode escapes", () => {
    const v = value(String.raw`type T { f(a: String = "q\"\\\/\b\f\n\r\t \u00e9 \u{1F600} \uD83D\uDE00"): Int }`);
    assert.equal(v.types.T.fields.f.args.a.default, 'q"\\/\b\f\n\r\t é 😀 😀');
  });

  it("dedents block strings per BlockStringValue", () => {
    assert.equal(blockStringValue("\n    Hello,\n      World!\n\n    Yours,\n      GraphQL.\n  "), "Hello,\n  World!\n\nYours,\n  GraphQL.");
    assert.deepEqual(["", "\n \n\t\n", "\n\n a\n\n\n  b\n \n", "a"].map(blockStringValue), ["", "", "a\n\n\n b", "a"]);
    const v = value('"""\n  Escaped \\""" triple\n  quote\n"""\ntype T { a: Int }');
    assert.equal(v.types.T.description, 'Escaped """ triple\nquote');
  });

  it("ignores commas, comments and a BOM", () => {
    const v = value("\uFEFF# comment\ntype T { a: Int, b: Int, } # trailing");
    assert.deepEqual(Object.keys(v.types.T.fields), ["a", "b"]);
  });

  it("parses numbers", () => {
    const v = value("input T { a: Int = -0, b: Float = 1.5e-3, c: Float = 10E2 }");
    assert.deepEqual([v.types.T.inputFields.a.default, v.types.T.inputFields.b.default, v.types.T.inputFields.c.default], [-0, 0.0015, 1000]);
  });
});

describe("graphql parser: errors and diagnostics", () => {
  const cases: [string, string, RegExp][] = [
    ["missing colon", "type T { a Int }", /Expected ":", found "Int"/],
    ["empty field list", "type T { }", /type body can't be empty/],
    ["unterminated string", 'type T { "abc\n a: Int }', /Unterminated string/],
    ["unterminated block string", 'type T { """abc', /Unterminated block string/],
    ["bad escape", String.raw`type T { a(x: String = "\q"): Int }`, /Invalid escape sequence "\\q"/],
    ["lone surrogate escape", String.raw`type T { a(x: String = "\uD800"): Int }`, /unpaired surrogate/],
    ["out of range \\u{}", String.raw`type T { a(x: String = "\u{110000}"): Int }`, /not a Unicode scalar value/],
    ["leading zero", "input T { a: Int = 012 }", /leading zeros/],
    ["number followed by a name", "input T { a: Int = 1x }", /can't be followed by "x"/],
    ["variables", "input T { a: Int = $v }", /Variables can't be used/],
    ["bad directive location", "directive @d on FIELDS", /"FIELDS" is not a directive location/],
    ["enum value true", "enum E { true }", /"true" can't be an enum value/],
    ["space after @", "type T @ key { a: Int }", /No space allowed/],
    ["extend without body", "extend type T", /something to add/],
    ["described extension", '"d" extend type T { a: Int }', /Extensions can't have a description/],
    ["unexpected character", "type T { a: Int } ?", /Unexpected character "\?"/],
    ["single dot", "type T { a: Int } .", /did you mean "..."/],
  ];
  for (const [name, text, message] of cases) {
    it(name, () => assert.match(error(text).message, message));
  }

  it("text that is nested too deeply", () => {
    const [open, close] = ["[".repeat(100_000), "]".repeat(100_000)];
    for (const text of [`type T { a: ${open}Int${close} }`, `input T { a: Int = ${open}${close} }`, `input T { a: Int = ${"{a:".repeat(100_000)} }`]) assert.match(error(text).message, /Nesting deeper than 1000 levels/);
  });

  it("points at the offending token", () => {
    const d = error("type T {\n  a Int\n}");
    assert.equal("type T {\n  a Int\n}".slice(d.start, d.end), "Int");
  });

  it("reports executable definitions but keeps the schema", () => {
    const r = parse("query Q { a { b } }\nfragment F on T { a }\n{ c }\ntype T { a: Int }");
    assert.ok(r.doc);
    assert.deepEqual(r.diagnostics.map((d) => d.ruleId), Array(3).fill("graphql/executable-definition"));
    assert.deepEqual(Object.keys((toValue(r.doc.root) as any).types), ["T"]);
  });

  it("reports a file with no definitions", () => {
    const r = parse("# nothing here\n");
    assert.equal(r.diagnostics[0]?.ruleId, "graphql/syntax");
    assert.match(r.diagnostics[0]!.message, /no definitions/);
  });
});
