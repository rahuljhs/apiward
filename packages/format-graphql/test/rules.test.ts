import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { exitCode } from "@apiward/engine";
import { complianceRules, graphqlPack } from "../src/index.ts";
import { QUERY, run } from "./helpers.ts";

/** Issues of one rule as [pointer, message] pairs. */
async function issuesOf(rule: string, files: Record<string, string>) {
  const { result } = await run(files);
  return result.issues.filter((i) => i.ruleId === `graphql/${rule}`).map((i) => [i.location.pointer, i.message]);
}

describe("graphql pack: clean schema", () => {
  it("a valid schema split across files has no issues", async () => {
    const { issues, result } = await run({
      "a.graphql": `
        schema { query: Query mutation: Mutation }
        type Query { node(id: ID!): Node, search(q: String!, role: Role = ADMIN): [SearchResult!]! }
        type Mutation { createUser(input: CreateUser!): User }
        interface Node { id: ID! }
        interface Entity implements Node { id: ID!, name(locale: String): String }
        "A user" type User implements Node & Entity { id: ID!, name(locale: String, short: Boolean = false): String!, role: Role @deprecated(reason: "use roles") }
        union SearchResult = User | Post
        enum Role { ADMIN USER @deprecated }
        input CreateUser { name: String!, role: Role = USER, parent: CreateUser, legacy: String @deprecated }
        input Pick @oneOf { id: ID, name: String }
        scalar DateTime @specifiedBy(url: "https://scalars.graphql.org/andimarek/date-time")
        directive @tag(name: String!) repeatable on FIELD_DEFINITION | OBJECT
      `,
      "b.graphql": `
        type Post implements Node @tag(name: "a") @tag(name: "b") { id: ID!, at: DateTime }
        extend type Query { pick(by: Pick!): User }
      `,
    });
    assert.deepEqual(issues, []);
    assert.equal(exitCode(result), 0);
    assert.ok((result.apis[0]?.stats.nodesVisited ?? 0) > 40, "walker visited every file");
  });
});

describe("graphql pack: compliance rules", () => {
  it("unique-names", async () => {
    const found = await issuesOf("unique-names", {
      "a.graphql": `${QUERY} type T { a: Int, a: String } enum E { X X } directive @d on FIELD directive @d on FIELD`,
      "b.graphql": "type T { b: Int } extend type Query { ok: Int } input I { x: Int, x: Int }",
    });
    assert.deepEqual(new Set(found.map((f) => f[1])), new Set([
      'Field "T.a" is defined more than once',
      'Enum value "E.X" is defined more than once',
      'Directive "@d" is defined more than once',
      'Type "T" is defined more than once',
      'Field "Query.ok" is defined more than once',
      '"x" is defined more than once on input "I"',
    ]));
    assert.equal(found.length, 6);
  });

  it("extension-targets", async () => {
    const found = await issuesOf("extension-targets", {
      "a.graphql": `${QUERY} enum E { A } extend type Missing { a: Int } extend input E { a: Int } extend scalar String @d extend schema @d directive @d on SCHEMA | SCALAR`,
    });
    assert.deepEqual(found.map((f) => f[1]), [
      'Can\'t extend type "Missing": no type with that name is defined',
      'Can\'t extend "E" as an input: it is an enum',
      'Built-in scalar "String" can\'t be extended',
      "`extend schema` needs a `schema { … }` definition to extend",
    ]);
  });

  it("reserved-names", async () => {
    const found = await issuesOf("reserved-names", { "a.graphql": `${QUERY} type __T { __a(__b: Int): Int } enum E { __X } directive @__d on FIELD` });
    assert.deepEqual(found.map((f) => f[0]), ["/types/__T", "/types/__T/fields/__a", "/types/__T/fields/__a/args/__b", "/types/E/values/__X", "/directiveDefinitions/__d"]);
  });

  it("known-types", async () => {
    const found = await issuesOf("known-types", {
      "a.graphql": "schema { query: Q } type Q { a: Missing, b(x: [Nope!]): Int } type T implements Ghost { a: Int } union U = Phantom",
    });
    assert.equal(found[0]?.[0], "/types/Q/fields/a/type");
    assert.deepEqual(found.map((f) => f[1]), [
      'Unknown type "Missing" (used by Q.a)',
      'Unknown type "Nope" (used by Q.b(x))',
      'T implements unknown interface "Ghost"',
      'Union U includes unknown type "Phantom"',
    ]);
  });

  it("type-positions", async () => {
    const found = await issuesOf("type-positions", { "a.graphql": "type Query { a: In, b(x: Query): Int } input In { y: [Query] }" });
    assert.deepEqual(found.map((f) => f[0]), ["/types/Query/fields/a/type", "/types/Query/fields/b/args/x/type", "/types/In/inputFields/y/type"]);
    assert.match(String(found[0]?.[1]), /returns input type "In"/);
  });

  it("root-operation-types", async () => {
    assert.deepEqual((await issuesOf("root-operation-types", { "a.graphql": "type Foo { a: Int }" })).map((f) => f[1]), [
      'The schema has no query root type: define a type named "Query" or a `schema { query: … }` definition',
    ]);
    const found = await issuesOf("root-operation-types", { "a.graphql": "schema { query: Q mutation: Q subscription: I } type Q { a: Int } interface I { a: Int }" });
    assert.deepEqual(found.map((f) => f[1]), [
      'The mutation and query root types must be different types (both are "Q")',
      'The subscription root type "I" must be an object type, not interface',
    ]);
    assert.deepEqual((await issuesOf("root-operation-types", { "a.graphql": "schema { mutation: M } type M { a: Int }" })).map((f) => f[0]), ["/schema/0"]);
  });

  it("type-has-members", async () => {
    const found = await issuesOf("type-has-members", { "a.graphql": `${QUERY} type O interface I union U enum E input In` });
    assert.deepEqual(found.map((f) => f[1]), ["type O has no fields", "interface I has no fields", "union U has no member types", "enum E has no values", "input In has no fields"]);
  });

  it("union-members", async () => {
    const found = await issuesOf("union-members", { "a.graphql": `${QUERY} union U = Query | I | S interface I { a: Int } scalar S` });
    assert.deepEqual(found.map((f) => f[0]), ["/types/U/members/1", "/types/U/members/2"]);
  });

  it("interface-implementation", async () => {
    const found = await issuesOf("interface-implementation", {
      "a.graphql": `${QUERY}
        interface Node { id: ID! }
        interface Named implements Node { id: ID!, name(locale: String): String, friends: [Named] }
        type A implements Named { id: ID, name(locale: Int, extra: Int!): String, friends: [A] }
        type B implements Node & Named { id: ID! name: String friends: [B!]! }
        interface Self implements Self { a: Int }
        type C implements Query { ok: Boolean }
        type D implements Named & Node { id: ID!, name(locale: String, opt: Int = 1, opt2: Int): String!, friends: [D] }
      `,
    });
    assert.deepEqual(found.map((f) => f[1]), [
      "A implements Named, so it must also list \"Node\" (which Named implements)",
      "A.id has type ID, which doesn't satisfy Named.id: ID!",
      "A.name(locale) has type Int, but Named.name(locale) has String; argument types must match exactly",
      "A.name(extra) is required, but Named.name doesn't have it; extra arguments on an implementing field must be optional",
      "B.name must accept argument \"locale: String\" from Named.name",
      "Interface Self can't implement itself",
      "C can only implement interfaces; \"Query\" is an object type",
    ]);
  });

  it("directives-valid", async () => {
    const found = await issuesOf("directives-valid", {
      "a.graphql": `${QUERY}
        directive @once on OBJECT
        directive @needs(x: Int!, y: Int = 1) on FIELD_DEFINITION
        type T @once @once @unknown { a: Int @needs b: Int @needs(x: 1, z: 2) @once }
      `,
    });
    assert.deepEqual(found.map((f) => f[1]), [
      "@once is used more than once here; it isn't repeatable",
      'Unknown directive "@unknown"',
      '@needs needs argument "x: Int!"',
      '@needs has no argument "z"',
      "@once can't be used on FIELD_DEFINITION (allowed: OBJECT)",
    ]);
  });

  it("deprecated-required", async () => {
    const found = await issuesOf("deprecated-required", {
      "a.graphql": `type Query { a(x: Int! @deprecated, y: Int! = 1 @deprecated, z: Int @deprecated): Int } input I { r: String! @deprecated }`,
    });
    assert.deepEqual(found.map((f) => f[0]), ["/types/Query/fields/a/args/x/directives/0", "/types/I/inputFields/r/directives/0"]);
  });

  it("default-values-valid: defaults must coerce to their type (spec input coercion)", async () => {
    const found = await issuesOf("default-values-valid", {
      "a.graphql": `
        type Query {
          orders(first: Int = "ten", after: Int = 1.5, big: Int = 3000000000, ok: Int = -5): Int
          prices(min: Float = 1, max: Float = 2.5, bad: Float = "x"): Int
          names(a: String = "x", b: String = ADMIN, c: [String] = "one", d: [String!] = ["a", null]): Int
          ids(a: ID = "x", b: ID = 7, c: ID = 1.5, d: ID! = null): Int
          flags(a: Boolean = false, b: Boolean = "true"): Int
          roles(a: Role = ADMIN, b: Role = "ADMIN", c: Role = OWNER, d: [Role] = [USER, NOBODY]): Int
          when(at: DateTime = "2026-01-01", any: DateTime = 42): Int
          create(input: NewOrder = { sku: "a", qty: 1 }, partial: NewOrder = { qty: 1 }, extra: NewOrder = { sku: "a", colour: "red" }, wrong: NewOrder = 5): Int
          pick(a: Pick = { id: 1 }, b: Pick = { id: 1, name: "x" }, c: Pick = { id: null }): Int
        }
        enum Role { ADMIN USER }
        scalar DateTime
        input NewOrder { sku: String!, qty: Int = 1, gift: Boolean, size: Int = 1.5 }
        input Pick @oneOf { id: ID, name: String }
        directive @limit(max: Int = "lots") on FIELD_DEFINITION
      `,
    });
    assert.deepEqual(
      found.map(([, m]) => m).sort(),
      [
        'Default value of argument Query.orders(first): "ten" isn\'t an Int: expected a whole number',
        "Default value of argument Query.orders(after): 1.5 isn't an Int: expected a whole number (Int doesn't accept decimals)",
        "Default value of argument Query.orders(big): 3000000000 is outside Int's 32-bit range (-2147483648 to 2147483647)",
        'Default value of argument Query.prices(bad): "x" isn\'t a Float: expected a number',
        'Default value of argument Query.names(b): ADMIN isn\'t a String: put it in quotes ("ADMIN")',
        "Default value of argument Query.names(d): null isn't allowed for String!",
        "Default value of argument Query.ids(c): 1.5 isn't an ID: expected a string or a whole number",
        "Default value of argument Query.ids(d): null isn't allowed for ID!",
        'Default value of argument Query.flags(b): "true" isn\'t a Boolean: expected true or false',
        'Default value of argument Query.roles(b): "ADMIN" is a string; enum Role needs the bare value ADMIN (no quotes)',
        "Default value of argument Query.roles(c): OWNER isn't a value of enum Role (values: ADMIN, USER)",
        "Default value of argument Query.roles(d): NOBODY isn't a value of enum Role (values: ADMIN, USER)",
        'Default value of argument Query.create(partial): missing required field "sku: String!" of input NewOrder',
        'Default value of argument Query.create(extra): input NewOrder has no field "colour" (fields: sku, qty, gift, size)',
        "Default value of argument Query.create(wrong): 5 isn't an input object: expected { … } with fields of NewOrder",
        "Default value of argument Query.pick(b): @oneOf input Pick needs exactly one non-null field",
        "Default value of argument Query.pick(c): @oneOf input Pick needs exactly one non-null field",
        "Default value of input field NewOrder.size: 1.5 isn't an Int: expected a whole number (Int doesn't accept decimals)",
        'Default value of argument @limit(max): "lots" isn\'t an Int: expected a whole number',
      ].sort(),
    );
    // Reported on the offending value, including inside lists.
    const { result } = await run({ "a.graphql": "type Query { a(r: [Role] = [A, B, Z]): Int }\nenum Role { A B }" });
    const issue = result.issues.find((i) => i.ruleId === "graphql/default-values-valid");
    assert.equal(issue?.location.range.start.column, 35); // the Z
  });

  it("directives-valid: argument values of applied directives are type-checked", async () => {
    const found = await issuesOf("directives-valid", {
      "a.graphql": `
        type Query { a: Int @deprecated(reason: 5), b: Int @deprecated(reason: "ok"), c: Int @tag(names: ["x", 1]) }
        directive @tag(names: [String!]!) on FIELD_DEFINITION
      `,
    });
    assert.deepEqual(found.map(([, m]) => m).sort(), [
      "@deprecated(reason:) 5 isn't a String: expected a quoted string",
      "@tag(names:) 1 isn't a String: expected a quoted string",
    ]);
  });

  it("input-objects-valid: default values that never stop expanding", async () => {
    const found = await issuesOf("input-objects-valid", {
      "a.graphql": `
        type Query { a(x: A): Int }
        input A { b: B = {} }
        input B { a: A = {} }
        input Fine { b: B2 = {} }
        input B2 { fine: Fine }
        input Self { next: Self = { next: null } }
      `,
    });
    assert.deepEqual(found.map(([, m]) => m), ["input A: default values never stop expanding (A.b → B.a → A.b); remove one of these defaults"]);
  });

  it("input-objects-valid: non-null cycles and @oneOf", async () => {
    const found = await issuesOf("input-objects-valid", {
      "a.graphql": `${QUERY}
        input A { b: B! } input B { a: A! }
        input Ok { self: Ok, list: [Ok!]! }
        input One @oneOf { a: Int!, b: Int = 1, c: String }
      `,
    });
    assert.deepEqual(found.map((f) => f[1]), [
      "input A requires itself through non-null fields (A.b → B.a); make one of them nullable or a list",
      '@oneOf input One: field "a" must be nullable',
      '@oneOf input One: field "b" can\'t have a default value',
    ]);
  });
});

describe("graphql pack: rule metadata and interface", () => {
  it("rules are locked, cited and prefixed", () => {
    assert.equal(complianceRules.length, 13);
    for (const r of complianceRules) {
      assert.ok(r.meta.id.startsWith("graphql/"));
      assert.equal(r.meta.locked, true);
      assert.match(r.meta.docs, /^https:\/\/spec\.graphql\.org\/September2025\/#sec-/);
      assert.ok(r.meta.why.length > 20);
    }
  });

  it("detects SDL by extension and by content, not JSON or YAML", () => {
    assert.equal(graphqlPack.detect("file:///a/schema.graphql", ""), 1);
    assert.equal(graphqlPack.detect("file:///a/schema.gql", ""), 1);
    assert.equal(graphqlPack.detect("file:///a/x.txt", '"""Doc"""\ntype Query { a: Int }'), 0.7);
    assert.equal(graphqlPack.detect("file:///a/x.json", '{"openapi": "3.1.0"}'), 0);
    assert.equal(graphqlPack.detect("file:///a/x.yaml", "openapi: 3.1.0\ninfo: {}"), 0);
  });

  it("reports syntax errors and unreadable files as diagnostics", async () => {
    const { issues } = await run({ "a.graphql": "type Query { a Int }" });
    assert.deepEqual(issues.map((i) => i[0]), ["graphql/syntax"]);
  });
});

describe("graphql pack: duplicates are checked too", () => {
  const found = async (text: string) => (await run({ "a.graphql": QUERY + text })).messages;

  it("a duplicate field, argument, input field, type and directive, and a lost extension", async () => {
    for (const text of [
      "type A { b: Int, b: Strng }",
      "type A { b(c: Int, c: Strng): Int }",
      "input A { b: Int, b: Strng }",
      "type A { b: Int } type A { c: Strng }",
      "directive @d on FIELD directive @d(a: Strng) on FIELD",
      "extend type Nope { b: Strng }",
      "enum E { X } extend type E { b: Strng }",
    ]) {
      assert.ok((await found(text)).some((m) => m.startsWith('Unknown type "Strng"')), text);
    }
    assert.ok((await found("type A { b: Int, b: Int @nope }")).includes('Unknown directive "@nope"'));
    assert.ok((await found("type A { b(c: Int, c: Int = true): Int }")).some((m) => m.startsWith("Default value of argument A.b(c)")));
  });

  it("the same directive on both is not a repeat", async () => {
    assert.deepEqual(await found("type A { b: Int @deprecated, b: Int @deprecated }"), ['Field "A.b" is defined more than once']);
  });

  it("is reported where it is written", async () => {
    const { result } = await run({ "a.graphql": "type Query {\n  a: Int\n  a: Strng\n}\n" });
    assert.deepEqual(result.issues.map((i) => [i.ruleId, i.location.range.start.line]), [["graphql/unique-names", 3], ["graphql/known-types", 3]]);
  });
});
