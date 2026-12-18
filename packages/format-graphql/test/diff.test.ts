import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { classify, MemoryHost } from "@apiward/engine";
import { GRAPHQL_CHANGE_KINDS, graphqlPack } from "../src/index.ts";

async function changes(before: string, after: string) {
  const host = new MemoryHost({ "mem:///a.graphql": before, "mem:///b.graphql": after });
  const a = await graphqlPack.assembleFiles!(["mem:///a.graphql"], host);
  const b = await graphqlPack.assembleFiles!(["mem:///b.graphql"], host);
  return graphqlPack.diff!.diff({ before: a, after: b, beforeVersion: "2025", afterVersion: "2025" }).map((c) => {
    const kind = GRAPHQL_CHANGE_KINDS.find((k) => k.id === c.kind);
    assert.ok(kind, `unknown change kind ${c.kind}`);
    return [c.kind, c.direction, classify(kind, c.direction), c.subject];
  });
}

const BASE = `
  type Query { user(id: ID!, flag: Boolean = false): User, search: [Result!]! }
  type User implements Node { id: ID!, name: String, email: String!, role: Role }
  interface Node { id: ID! }
  type Post { id: ID! }
  union Result = User | Post
  enum Role { ADMIN USER }
  enum Status { OPEN CLOSED }
  input Filter { status: Status, limit: Int! }
  type Mutation { find(filter: Filter): [User] }
  directive @cached on FIELD
  directive @key on OBJECT
`;

describe("graphql diff: classification by direction", () => {
  it("no changes for identical schemas", async () => {
    assert.deepEqual(await changes(BASE, BASE), []);
  });

  it("output fields: removal breaks, nullability tightening is safe, loosening breaks", async () => {
    const after = BASE.replace("name: String,", "name: String!,").replace("email: String!,", "email: String,").replace(", role: Role }", " }");
    assert.deepEqual(await changes(BASE, after), [
      ["reference-narrowed", "output", "safe", "User.name"],
      ["reference-widened", "output", "breaking", "User.email"],
      ["field-removed", "output", "breaking", "User.role"],
    ]);
  });

  it("arguments and input fields: the opposite direction", async () => {
    const after = BASE.replace("user(id: ID!, flag: Boolean = false)", "user(id: ID, flag: Boolean = true, extra: Int!, opt: Int)")
      .replace("input Filter { status: Status, limit: Int! }", "input Filter { status: Status!, limit: Int, page: Int!, size: Int = 10 }");
    assert.deepEqual(await changes(BASE, after), [
      ["reference-widened", "input", "safe", "Query.user(id)"],
      ["default-value-changed", "input", "risky", "Query.user(flag)"],
      ["argument-added-required", "input", "breaking", "Query.user(extra)"],
      ["argument-added-optional", "input", "safe", "Query.user(opt)"],
      ["reference-narrowed", "input", "breaking", "Filter.status"],
      ["reference-widened", "input", "safe", "Filter.limit"],
      ["input-field-added-required", "input", "breaking", "Filter.page"],
      ["input-field-added-optional", "input", "safe", "Filter.size"],
    ]);
  });

  it("enum values take the direction of their uses", async () => {
    const after = BASE.replace("enum Role { ADMIN USER }", "enum Role { ADMIN USER GUEST }").replace("enum Status { OPEN CLOSED }", "enum Status { OPEN MERGED }");
    assert.deepEqual(await changes(BASE, after), [
      ["enum-value-added", "output", "risky", "Role.GUEST"],
      ["enum-value-removed", "input", "breaking", "Status.CLOSED"],
      ["enum-value-added", "input", "safe", "Status.MERGED"],
    ]);
  });

  it("output field narrowed to an implementing type is safe", async () => {
    assert.deepEqual(await changes(BASE.replace("search: [Result!]!", "search: [Result!]!, me: Node"), BASE.replace("search: [Result!]!", "search: [Result!]!, me: User")), [
      ["reference-narrowed", "output", "safe", "Query.me"],
    ]);
  });

  it("types, unions, interfaces, roots and deprecations", async () => {
    const after = BASE.replace("type Post { id: ID! }", "type Post { id: ID! } type Comment { id: ID! }")
      .replace("union Result = User | Post", "union Result = User | Comment")
      .replace("type User implements Node {", "type User {")
      .replace("type Mutation { find(filter: Filter): [User] }", "type Mutation { find(filter: Filter): [User] @deprecated }\ntype Mutation2 { a: Int }\nschema { query: Query mutation: Mutation2 }");
    const found = await changes(BASE, after);
    assert.deepEqual(found, [
      ["interface-removed", "output", "breaking", "User&Node"],
      ["union-member-removed", "output", "breaking", "Result|Post"],
      ["union-member-added", "output", "risky", "Result|Comment"],
      ["deprecation-added", "none", "safe", "Mutation.find"],
      ["type-added", "none", "safe", "Comment"],
      ["type-added", "none", "safe", "Mutation2"],
      ["root-type-changed", "both", "breaking", "schema.mutation"],
    ]);
  });

  it("type removal and kind change break", async () => {
    const after = BASE.replace("type Post { id: ID! }", "interface Post { id: ID! }").replace("enum Status { OPEN CLOSED }", "").replace("status: Status, ", "");
    const found = await changes(BASE, after);
    assert.deepEqual(found.filter((c) => String(c[0]).startsWith("type-")), [
      ["type-kind-changed", "both", "breaking", "Post"],
      ["type-removed", "both", "breaking", "Status"],
    ]);
  });

  it("directives: executable ones affect clients, type-system ones don't", async () => {
    const after = BASE.replace("directive @cached on FIELD", "").replace("directive @key on OBJECT", "");
    assert.deepEqual(await changes(BASE, after), [
      ["directive-removed", "input", "breaking", "@cached"],
      ["directive-removed", "none", "safe", "@key"],
    ]);
  });

  it("every change kind has a description, reason and classification", () => {
    const ids = new Set<string>();
    for (const k of GRAPHQL_CHANGE_KINDS) {
      assert.ok(!ids.has(k.id), `duplicate kind ${k.id}`);
      ids.add(k.id);
      assert.ok(k.description.length > 10 && k.why.length > 10, k.id);
    }
  });
});
