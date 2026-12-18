import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { check, MemoryHost } from "@apiward/engine";
import { graphqlPack, schemaModel } from "../src/index.ts";

const host = new MemoryHost({
  "mem:///ext.graphql": "extend type Query { posts: [Post!]! }\nextend enum Role { GUEST }",
  "mem:///base.graphql": "type Query { me: User }\ntype User { id: ID!, role: Role }\nenum Role { ADMIN }",
  "mem:///post.graphql": "type Post { id: ID!, author: User! }",
});

describe("graphql pack: file sets", () => {
  it("merges definitions and extensions across files, whatever the file order", async () => {
    const graph = await graphqlPack.assembleFiles!(["mem:///ext.graphql", "mem:///base.graphql", "mem:///post.graphql"], host);
    assert.equal(graph.roots?.length, 3);
    assert.equal(graph.entry?.uri, "mem:///ext.graphql");
    const m = schemaModel(graph);
    assert.deepEqual([...(m.types.get("Query")?.fields.keys() ?? [])], ["me", "posts"]);
    assert.deepEqual([...(m.types.get("Role")?.values.keys() ?? [])], ["ADMIN", "GUEST"]);
    const posts = m.types.get("Query")?.fields.get("posts");
    assert.equal(posts?.loc.doc.uri, "mem:///ext.graphql", "elements remember the file they were written in");
    assert.deepEqual(posts?.loc.pointer, ["typeExtensions", 0, "fields", "posts"]);
  });

  it("checks a file-set API through the engine, reporting in the right file", async () => {
    const result = await check(
      [{ id: "api", files: ["mem:///ext.graphql", "mem:///base.graphql"] }], // Post.graphql left out
      { host, packs: [graphqlPack] },
    );
    assert.deepEqual(
      result.issues.map((i) => [i.ruleId, i.location.uri, i.location.pointer]),
      [["graphql/known-types", "mem:///ext.graphql", "/typeExtensions/0/fields/posts/type"]],
    );
  });

  it("reports missing files without failing the others", async () => {
    const result = await check([{ id: "api", files: ["mem:///base.graphql", "mem:///gone.graphql"] }], { host, packs: [graphqlPack] });
    assert.deepEqual(result.issues.map((i) => [i.ruleId, i.message]), [["graphql/file-unreadable", "File not found"]]);
  });

  it("a single .graphql entry works through `entry` too", async () => {
    const result = await check([{ id: "api", entry: "mem:///base.graphql" }], { host, packs: [graphqlPack] });
    assert.equal(result.apis[0]?.format, "graphql");
    assert.equal(result.apis[0]?.version, "2025");
    assert.deepEqual(result.issues, []);
  });
});
