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
});
