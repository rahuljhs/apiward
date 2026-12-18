import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { check, editFor, fixAll, fixesFor, likelyFix, MemoryHost, safeFix, type Fix } from "@apiward/engine";
import { graphqlPack } from "../src/index.ts";

const URI = "mem:///a.graphql";
const Q = "type Query { ok: Boolean }\n";
const run = (text: string) => check([{ id: "a", files: [URI] }], { host: new MemoryHost({ [URI]: text }), packs: [graphqlPack] });
const all = (text: string, pick: (f: readonly Fix[]) => Fix | undefined) =>
  fixAll(new MemoryHost({ [URI]: text }), (host) => check([{ id: "a", files: [URI] }], { host, packs: [graphqlPack] }), () => true, pick);

describe("GraphQL fixes solve the issue", () => {
  const cases: [rule: string, title: string, before: string, after: string][] = [
    ["known-types", 'Change to "String"', "type A { b: [Strng!]! }", "type A { b: [String!]! }"],
    ["known-types", 'Change to "Order"', "type A { b(c: Int): Ordr } type Order { d: Int }", "type A { b(c: Int): Order } type Order { d: Int }"],
    ["known-types", 'Change to "Node"', "type A implements Nod { id: ID } interface Node { id: ID }", "type A implements Node { id: ID } interface Node { id: ID }"],
    ["known-types", 'Change to "Order"', "union U = Orderr type Order { d: Int }", "union U = Order type Order { d: Int }"],
    ["known-types", 'Change to "Query"', "schema { query: Qeury }", "schema { query: Query }"],
    ["extension-targets", 'Change to "Order"', "type Order { d: Int } extend type Oder { e: Int }", "type Order { d: Int } extend type Order { e: Int }"],
    ["interface-implementation", 'Add "name(short: Boolean = true): String!"', "interface N { id: ID, name(short: Boolean = true): String! }\ntype A implements N {\n  id: ID # the key\n}", "interface N { id: ID, name(short: Boolean = true): String! }\ntype A implements N {\n  id: ID # the key\n  name(short: Boolean = true): String!\n}"],
    ["interface-implementation", 'Add "b: Int"', "interface N { a: Int, b: Int } type A implements N { a: Int }", "interface N { a: Int, b: Int } type A implements N { a: Int b: Int }"],
    ["interface-implementation", 'Rename "nmae" to "name"', "interface N { name: Int } type A implements N { nmae: Int }", "interface N { name: Int } type A implements N { name: Int }"],
    ["interface-implementation", 'Add the argument "x: Int"', "interface N { a(x: Int): Int } type A implements N { a: Int }", "interface N { a(x: Int): Int } type A implements N { a(x: Int): Int }"],
    ["interface-implementation", 'Add the argument "y: Int"', "interface N { a(x: Int, y: Int): Int } type A implements N { a(x: Int): Int }", "interface N { a(x: Int, y: Int): Int } type A implements N { a(x: Int, y: Int): Int }"],
    ["interface-implementation", 'Add "N"', "interface N { a: Int } interface M implements N { a: Int } type A implements M { a: Int }", "interface N { a: Int } interface M implements N { a: Int } type A implements M & N { a: Int }"],
    ["directives-valid", 'Change to "@deprecated"', "type A { b: Int @depricated }", "type A { b: Int @deprecated }"],
    ["directives-valid", 'Change to "reason"', 'type A { b: Int @deprecated(raeson: "x") }', 'type A { b: Int @deprecated(reason: "x") }'],
    ["default-values-valid", "Change to ASC", 'enum S { ASC DESC } type A { b(s: S = "ASC"): Int }', "enum S { ASC DESC } type A { b(s: S = ASC): Int }"],
    ["default-values-valid", 'Change to "DESC"', "enum S { ASC DESC } type A { b(s: S = DESCC): Int }", "enum S { ASC DESC } type A { b(s: S = DESC): Int }"],
    ["default-values-valid", 'Change to "ten"', "type A { b(s: String = ten): Int }", 'type A { b(s: String = "ten"): Int }'],
    ["default-values-valid", 'Change to "limit"', "input I { limit: Int } type A { b(s: [I] = [{ limti: 1 }]): Int }", "input I { limit: Int } type A { b(s: [I] = [{ limit: 1 }]): Int }"],
    ["deprecated-required", "Make it optional: Int", "type A { b(s: Int! @deprecated): Int }", "type A { b(s: Int @deprecated): Int }"],
    ["input-objects-valid", "Make it optional: Int", "input I @oneOf { a: Int! }", "input I @oneOf { a: Int }"],
  ];
  for (const [rule, title, before, after] of cases) {
    it(`${rule}: ${title}`, async () => {
      const offered = (await run(Q + before)).issues.filter((i) => i.ruleId === `graphql/${rule}`).flatMap((i) => fixesFor(i));
      const fix = offered.find((f) => f.title === title);
      assert.ok(fix, `offered: ${offered.map((f) => f.title).join(", ")}`);
      const edit = editFor(fix.doc, fix.change);
      assert.ok(edit);
      const text = fix.doc.text.slice(0, edit.start) + edit.text + fix.doc.text.slice(edit.end);
      assert.equal(text, Q + after);
      assert.deepEqual((await run(text)).issues.filter((i) => i.ruleId === `graphql/${rule}`).map((i) => i.message), []);
    });
  }

  it("all at once, also several in one place, with Windows line endings", async () => {
    const text = `${Q}interface N {\n  a: Int\n  b: Int\n  c: Strng\n}\ntype A implements N {\n  a: Int\n}\n`.replaceAll("\n", "\r\n");
    const { files, result } = await all(text, likelyFix);
    const after = files[0]?.after ?? "";
    assert.deepEqual(result.issues.map((i) => i.message), []);
    assert.match(after, /type A implements N \{\r\n {2}a: Int\r\n {2}[bc]: \w+\r\n {2}[bc]: \w+\r\n\}/);
    assert.doesNotMatch(after, /[^\r]\n/);
  });

  it("check --fix changes only capitals and quotes", async () => {
    const { files } = await all(`${Q}type A { a: string, b: Strng, c(s: String = ten): Int }`, safeFix);
    assert.equal(files[0]?.after, `${Q}type A { a: String, b: Strng, c(s: String = "ten"): Int }`);
  });

  it("leaves decisions to people", async () => {
    for (const text of ["type A { b: UserV2 } type UserV1 { c: Int }", "type A { b: Date } type Data { c: Int }", "type A { b(s: Int! @deprecated): Int }"]) {
      assert.deepEqual((await all(Q + text, likelyFix)).fixed, [], text);
    }
  });
});
