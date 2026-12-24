import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { compileSchema, fromValue, patternProblem } from "../src/index.ts";

describe("patterns that aren't regular expressions", () => {
  it("have a reason", () => {
    assert.equal(patternProblem("^a$"), undefined);
    assert.equal(patternProblem("("), "Unterminated group");
    assert.equal(patternProblem(": (/: x"), "Unterminated group");
  });

  it("can't be compiled, each time", () => {
    const schemas = { type: "object", properties: { a: { $ref: "#/$defs/A" } }, $defs: { A: { type: "string", pattern: "(" } } };
    const c = () => compileSchema(schemas, { dialect: "2020-12", baseUri: "mem:///s" });
    let compiled: ReturnType<typeof c> | undefined;
    for (let i = 0; i < 3; i++) assert.throws(() => (compiled ??= c()).isValid(fromValue({ a: 1 })), /Unterminated group/);
  });

  it("can be left out", () => {
    const c = compileSchema({ type: "string", pattern: "(", minLength: 2 }, { dialect: "2020-12", baseUri: "mem:///s", skipBadPatterns: true });
    for (let i = 0; i < 2; i++) assert.deepEqual([c.isValid(fromValue("ab")), c.isValid(fromValue("a")), c.isValid(fromValue(1))], [true, false, false]);
  });

  it("don't make anything wrong where a match would, and the rest still counts", () => {
    const bad = { pattern: "(" };
    const valid = (schema: object, value: unknown) => compileSchema(schema, { dialect: "2020-12", baseUri: "mem:///s", skipBadPatterns: true }).validate(fromValue(value)).length === 0;
    for (const [what, schema, fine, wrong] of [
      ["not", { type: "string", not: bad }, "a", 1],
      ["not, with more", { not: { type: "string", ...bad } }, "a", undefined],
      ["not not", { not: { not: { type: "string", ...bad } } }, "a", 1],
      ["not of what is wrong anyway", { not: { not: { type: "string", minLength: 2, ...bad } } }, "ab", "a"],
      ["oneOf", { type: "string", oneOf: [bad, bad, { maxLength: 1 }] }, "a", 1],
      ["oneOf with two others", { oneOf: [{ type: "string", ...bad }, { type: "string" }, { maxLength: 2 }] }, "abc", "a"],
      ["anyOf in not", { not: { anyOf: [{ type: "string", ...bad }, { type: "number" }] } }, "a", 1],
      ["if", { if: { type: "string", ...bad }, then: { minLength: 5 }, else: { minimum: 5 } }, "a", 1],
      ["maxContains", { contains: { type: "string", ...bad }, maxContains: 1 }, ["a", "b"], [1]],
      ["maxContains with others", { contains: { anyOf: [{ type: "number" }, { type: "string", ...bad }] }, maxContains: 1 }, ["a", 1], [1, 2]],
      ["patternProperties in not", { type: "object", not: { required: ["a"], patternProperties: { "(": {} } } }, { a: 1 }, 1],
      ["unevaluatedProperties", { type: "object", if: { properties: { a: bad } }, then: { properties: { b: {} } }, unevaluatedProperties: false }, { a: "x", b: 1 }, 1],
      ["unevaluatedProperties that no branch has", { type: "object", properties: { a: {} }, if: { properties: { a: bad } }, then: { properties: { b: {} } }, else: { properties: { c: {} } }, unevaluatedProperties: false }, { a: "x", c: 1 }, { a: "x", typo: 1 }],
      ["then and else that both fail", { if: { properties: { a: bad } }, then: { required: ["id", "a"] }, else: { required: ["id", "b"] } }, { a: "x", id: 1 }, { a: "x" }],
      ["anyOf with one that matches for certain", { not: { anyOf: [bad, { type: "string", minLength: 2 }] } }, "a", "ab"],
      ["anyOf with one that guesses and fails", { not: { anyOf: [{ ...bad, minLength: 2 }, { type: "string", maxLength: 1 }] } }, "ab", "a"],
      ["contains with one that matches for certain", { not: { contains: { anyOf: [{ type: "number" }, { type: "string", ...bad }] } } }, ["a"], ["a", 1]],
      ["contains with one that guesses and fails", { not: { contains: { minLength: 3, ...bad } } }, ["abc"], ["a", 1]],
      ["reference in not", { not: { $ref: "#/$defs/A" }, $defs: { A: { type: "string", ...bad } } }, "a", undefined],
    ] as [string, object, unknown, unknown][]) {
      assert.equal(valid(schema, fine), true, what);
      if (wrong !== undefined) assert.equal(valid(schema, wrong), false, `${what}: ${JSON.stringify(wrong)}`);
    }
  });
});

describe("many references", () => {
  it("give the same errors, at their own places, as few do", () => {
    const $defs = {
      Item: { type: "object", required: ["id"], properties: { id: { $ref: "#/$defs/Id" }, tags: { type: "array", items: { $ref: "#/$defs/Id" } } }, allOf: [{ $ref: "#/$defs/Named" }], unevaluatedProperties: false },
      Named: { properties: { name: { $ref: "#/$defs/Id" } } },
      Id: { anyOf: [{ type: "string", minLength: 2 }, { type: "integer" }] },
    };
    const compiled = compileSchema({ type: "array", items: { $ref: "#/$defs/Item" }, $defs }, { dialect: "2020-12", baseUri: "mem:///s" });
    const item = (i: number) => (i % 7 === 0 ? { id: "a", name: true, more: 1 } : i % 5 === 0 ? { tags: ["ab", null] } : { id: i, name: "ab", tags: ["cd", 1] });
    const all = Array.from({ length: 6000 }, (_, i) => item(i));
    const text = (e: { instancePointer: readonly (string | number)[]; message: string }) => `${e.instancePointer.join("/")} ${e.message}`;
    const alone = all.flatMap((v, i) => compiled.validate(fromValue([v])).map((e) => text({ ...e, instancePointer: [i, ...e.instancePointer.slice(1)] })));
    assert.ok(alone.length > 1000);
    assert.deepEqual(compiled.validate(fromValue(all)).map(text), alone);
  });
});
