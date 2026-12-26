import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { compileSchema, Effort, fromValue, isUnchecked, Schemas } from "../src/index.ts";
import { cpuTime } from "./cpu-time.ts";

const compile = (schema: object) => compileSchema(schema, { dialect: "2020-12", baseUri: "mem:///s", skipBadPatterns: true });
/** Each refers twice to the next one. */
const levels = (each: (next: object) => object, last: object, n = 40) => ({ $ref: "#/$defs/A0", $defs: { ...Object.fromEntries(Array.from({ length: n }, (_, i) => [`A${i}`, each({ $ref: `#/$defs/A${i + 1}` })])), [`A${n}`]: last } });
const validate = (schema: object, value: unknown, steps = 1_000_000) => {
  const compiled = compile(schema);
  const node = fromValue(value);
  const start = cpuTime();
  const errors = compiled.validate(node, { effort: new Effort(steps) });
  const ms = cpuTime() - start;
  assert.ok(ms < 1500, `${ms.toFixed(0)} ms`);
  return { messages: errors.filter((e) => e.unchecked !== true).map((e) => e.message), unchecked: errors.at(-1)?.unchecked === true };
};

describe("the steps of a validation", () => {
  it("are limited, whatever the schemas refer to each other with", () => {
    const text = { type: "string" };
    for (const [what, each, value] of [
      ["allOf", (s: object) => ({ allOf: [s, s] }), "x"],
      ["oneOf", (s: object) => ({ oneOf: [s, s] }), 1],
      ["anyOf of nothing that fits", (s: object) => ({ anyOf: [s, s] }), 1],
      ["not", (s: object) => ({ allOf: [{ not: { not: s } }, { not: { not: s } }] }), "x"],
      ["if", (s: object) => ({ if: s, then: s, else: s }), "x"],
      ["dependentSchemas", (s: object) => ({ dependentSchemas: { a: s, b: s } }), { a: 1, b: 1 }],
      ["unevaluatedProperties", (s: object) => ({ allOf: [s, s], unevaluatedProperties: false }), {}],
    ] as const) assert.equal(validate(levels(each, what === "dependentSchemas" || what === "unevaluatedProperties" ? {} : text), value).unchecked, true, what);
  });

  it("count what is large", () => {
    const twice = (s: object) => ({ allOf: [s, s] });
    const many = Array.from({ length: 20_000 }, (_, i) => i);
    const names = Object.fromEntries(many.map((i) => [`p${i}`, i]));
    const long = "x".repeat(1_000_000);
    for (const [what, last, value] of [
      ["enum", { enum: [1] }, many],
      ["const", { const: 1 }, { [long]: long }],
      ["uniqueItems", { uniqueItems: true }, many],
      ["properties", { properties: Object.fromEntries(many.map((i) => [`q${i}`, {}])) }, {}],
      ["patternProperties", { patternProperties: Object.fromEntries(many.slice(0, 500).map((i) => [`^q${i}$`, {}])) }, names],
      ["propertyNames", { propertyNames: { minLength: 1 } }, { [long]: 1 }],
      ["required", { required: many.map((i) => `q${i}`) }, {}],
      ["minProperties", { minProperties: 1 }, names],
      ["pattern", { pattern: "^x*$" }, long],
      ["maxLength", { maxLength: 1 }, long],
      ["contains", { contains: { const: 5 } }, many],
      ["additionalProperties", { additionalProperties: false }, { [long]: 1 }],
      ["errors below a long name", { properties: { [long]: { type: "array", items: { type: "string" } } } }, { [long]: many }],
      ["evaluated properties", { properties: Object.fromEntries(many.map((i) => [`p${i}`, {}])), unevaluatedProperties: false }, names],
    ] as const) assert.equal(validate(levels(twice, last), value).unchecked, true, what);
  });

  it("don't lose what is wrong, and don't make anything wrong", () => {
    const hard = levels((s) => ({ allOf: [s, s] }), { type: "string" });
    const { $defs } = hard;
    const of = (schema: object, value: unknown) => validate({ ...schema, $defs }, value);
    const A = { $ref: "#/$defs/A0" };
    assert.deepEqual(of({ properties: { id: { type: "integer" }, a: A } }, { id: "x", a: "x" }), { messages: ["must be integer (got string)"], unchecked: true });
    for (const [what, schema, value] of [
      ["not", { not: A }, "x"],
      ["oneOf", { oneOf: [A, A] }, "x"],
      ["maxContains", { contains: A, maxContains: 1 }, ["x", "y"]],
      ["unevaluatedProperties", { allOf: [{ properties: { a: A } }, { properties: { b: {} } }], unevaluatedProperties: false }, { a: "x", b: 1 }],
      ["unevaluatedItems", { allOf: [{ prefixItems: [A] }, { prefixItems: [{}, {}] }], unevaluatedItems: false }, ["x", 1]],
    ] as const) assert.deepEqual(of(schema, value), { messages: [], unchecked: true }, what);
  });

  it("can be shared, so that one doesn't take all", () => {
    const all = new Effort(20_000);
    const takes = (steps: number) => all.part(12_000, (e) => (e.spend(steps), !e.out));
    assert.deepEqual([takes(1_000_000), all.out], [false, false]);
    assert.deepEqual([takes(8000), takes(5001), takes(5000), takes(5000), all.out], [true, false, true, true, false], "a little for each, also after the end");
  });

  it("don't end for real sizes", () => {
    const Pet = { type: "object", required: ["id"], properties: { id: { type: "integer" }, name: { type: "string", pattern: "^[a-z]+$" }, kind: { enum: ["cat", "dog"] } }, additionalProperties: false };
    const pets = Array.from({ length: 50_000 }, (_, id) => ({ id, name: "tom", kind: "cat" }));
    assert.deepEqual(validate({ type: "array", items: { oneOf: [Pet, { type: "string" }] } }, pets, 5_000_000), { messages: [], unchecked: false });
  });
});

describe("generated values", () => {
  it("rather are what may be right than what is wrong", () => {
    const { $defs } = levels((s) => ({ allOf: [s, s] }), { type: "string" });
    const root = { $defs, S: { anyOf: [{ type: "integer", minimum: 5, maximum: 1 }, { $ref: "#/$defs/A0" }] }, Hard: { $ref: "#/$defs/A0" } };
    const schemas = new Schemas({ dialect: "2020-12", retrieve: () => root, resolve: (uri, ref) => {
      const pointer = ref.slice(ref.indexOf("#") + 2).split("/");
      return { uri, pointer, value: pointer.reduce<any>((v, k) => v?.[k], root) };
    } });
    const at = (name: "S" | "Hard") => ({ uri: "mem:///s", pointer: [name], value: root[name] });
    const start = cpuTime();
    assert.equal(isUnchecked(schemas.generate(at("Hard"), { seed: 1 }).errors), true);
    const { value, errors } = schemas.generate(at("S"), { seed: 1 });
    assert.deepEqual([typeof value, isUnchecked(errors)], ["string", true]);
    assert.ok(cpuTime() - start < 3000);
  });
});
