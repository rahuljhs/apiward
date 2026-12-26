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

describe("a value that a schema meets again and again", () => {
  const all = (schema: object, value: unknown, $defs: object, direction?: "input" | "output") =>
    compileSchema({ ...schema, $defs }, { dialect: "2020-12", baseUri: "mem:///s", skipBadPatterns: true }).validate(fromValue(value), direction !== undefined ? { direction } : {}).map((e) => `${e.instancePointer.join("/")} ${e.message}`);
  const repeat = (n: number, schema: object) => Array.from({ length: n }, () => schema);

  it("counts for the surroundings that it is in", () => {
    const Needs = { required: ["id"] };
    const ref = { $ref: "#/$defs/Needs" };
    const kinds = repeat(1100, { allOf: [ref, { required: ["kind"] }] });
    const excused = { allOf: [ref, { properties: { id: { readOnly: true } } }] };
    assert.deepEqual(all({ anyOf: [...kinds, excused] }, {}, { Needs }, "input"), []);
    assert.deepEqual(all({ allOf: [...repeat(1100, { anyOf: [excused] }), { anyOf: [ref] }] }, {}, { Needs }, "input"), [' missing required property "id"']);
  });

  it("has all its errors", () => {
    const Base = { items: { type: "object", properties: { v: { type: "string" } } } };
    const errors = all({ oneOf: repeat(40, { allOf: [{ $ref: "#/$defs/Base" }] }) }, Array.from({ length: 500 }, () => ({ v: 1 })), { Base });
    assert.equal(errors.length, 500);
  });

  it("keeps what is evaluated, and what is a guess", () => {
    const Base = { properties: { id: { type: "string" }, name: { type: "string" } } };
    const base = { $ref: "#/$defs/Base" };
    assert.equal(all({ allOf: [...repeat(60, base), { ...base, unevaluatedProperties: false }] }, { id: 1, name: "x" }, { Base }).length, 1);
    const B = { anyOf: [{ properties: { a: { pattern: "(" } } }, { required: ["a"] }] };
    const b = { $ref: "#/$defs/B" };
    assert.equal(all({ allOf: [...repeat(60, b), { ...b, not: b, unevaluatedProperties: false }] }, { a: "x" }, { B }).length, 1);
  });

  it("isn't wrong because it was nested too deeply somewhere else", () => {
    const chain = (name: string, n: number, end: object) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`${name}${i}`, i === n - 1 ? end : { $ref: `#/$defs/${name}${i + 1}` }]));
    const $defs = { ...chain("D", 480, { $ref: "#/$defs/O" }), O: { anyOf: [{ $ref: "#/$defs/I0" }, { $ref: "#/$defs/I0" }] }, ...chain("I", 40, { type: "string" }) };
    assert.deepEqual(all({ anyOf: [...repeat(40, { $ref: "#/$defs/D0" }), { $ref: "#/$defs/O" }] }, "x", $defs), []);
  });

  it("doesn't overflow the stack, whatever is nested", () => {
    const next = { $ref: "#" };
    const shapes: object[] = [{ properties: { a: next } }, { allOf: [{ properties: { a: next } }] }, { anyOf: [{ allOf: [{ oneOf: [{ properties: { a: next } }] }] }] }, { unevaluatedProperties: false, anyOf: [{ properties: { a: next } }] }, { if: { required: ["a"] }, then: { additionalProperties: next } }, { patternProperties: { a: { not: { not: next } } } }, { $dynamicAnchor: "n", allOf: [{ properties: { a: { $dynamicRef: "#n" } } }] }];
    let value: object = {};
    for (let i = 0; i < 990; i++) value = { a: value };
    for (const schema of shapes) {
      const compiled = compileSchema(schema, { dialect: "2020-12", baseUri: "mem:///a.json" });
      // Not all of it can be checked, and it says so
      assert.ok(compiled.validate(fromValue(value)).length > 0, JSON.stringify(schema));
      compiled.isValid(fromValue(value));
      // It still works for others
      assert.deepEqual(compiled.validate(fromValue({ a: {} })), []);
    }
  });

  it("is still checked where it is nested deeply", () => {
    const T = { properties: { a: { $ref: "#/$defs/T" }, n: { type: "integer" } } };
    let value: object = { n: "bad" };
    for (let i = 0; i < 350; i++) value = { a: value };
    assert.equal(all({ $ref: "#/$defs/T" }, value, { T })[0]?.endsWith("must be integer (got string)"), true);
  });

  it("can be in a large file", () => {
    const Id = { anyOf: [{ type: "string", minLength: 2 }, { type: "integer" }] };
    const Item = { allOf: [{ $ref: "#/$defs/Named" }, { $ref: "#/$defs/Named" }], properties: { more: { type: "array", items: { $ref: "#/$defs/Item" } } }, unevaluatedProperties: false };
    const Named = { properties: { id: { $ref: "#/$defs/Id" }, name: { $ref: "#/$defs/Id" } } };
    const value = Array.from({ length: 20_000 }, (_, i) => ({ id: i, name: "ab", more: [{ id: "cd" }, { name: i % 1000 === 0 ? "x" : "ef" }] }));
    assert.equal(all({ type: "array", items: { $ref: "#/$defs/Item" } }, value, { Id, Item, Named }).length, 20);
  });

  it("can be nested deeply", () => {
    const Node = { properties: { c: { $ref: "#/$defs/Node" }, v: { items: { type: "string" } } } };
    let value: object = { v: Array.from({ length: 5000 }, (_, i) => i) };
    for (let i = 0; i < 100; i++) value = { c: value };
    assert.equal(all({ anyOf: [{ $ref: "#/$defs/Node" }, { type: "null" }] }, value, { Node }).length, 5000);
  });
});
