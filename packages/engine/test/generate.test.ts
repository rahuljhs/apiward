import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { decodePointer, Schemas, type SchemaAt } from "../src/index.ts";
import { textFor } from "../src/schema/pattern.ts";

/** Schemas that can refer to each other with `#/name`. */
function use(root: Record<string, unknown>, dialect: "oas3.0" | "2020-12" = "2020-12") {
  const at = (pointer: string): SchemaAt => {
    const keys = decodePointer(pointer) ?? [];
    return { uri: "mem:///a", pointer: keys, value: keys.reduce<any>((v, k) => v?.[k], root) };
  };
  const schemas = new Schemas({ dialect, retrieve: () => root, resolve: (_uri, ref) => at(ref.slice(1)) });
  return { schemas, at };
}
const make = (schema: unknown, options: { seed?: number; direction?: "input" | "output"; prefer?: "generated" } = {}, more: Record<string, unknown> = {}, dialect?: "oas3.0") => {
  const { schemas, at } = use({ s: schema, ...more }, dialect);
  return schemas.generate(at("/s"), { seed: 1, ...options });
};
const good = (schema: unknown, ...rest: any[]) => {
  const { value, errors } = (make as any)(schema, ...rest);
  assert.deepEqual(errors, [], JSON.stringify({ schema, value }));
  return value;
};

describe("example data from a schema", () => {
  it("is the same for the same seed, and other data for another one", () => {
    const schema = { type: "object", properties: { id: { type: "integer" }, name: { type: "string" }, at: { type: "string", format: "date-time" } } };
    assert.deepEqual(good(schema), good(schema));
    assert.notDeepEqual(good(schema), good(schema, { seed: 2 }));
  });

  it("doesn't change where another property is added", () => {
    const properties = { a: { type: "string" }, b: { type: "integer" } };
    const before = good({ type: "object", properties });
    const after = good({ type: "object", properties: { extra: { type: "string" }, ...properties } });
    assert.deepEqual({ ...after, extra: undefined }, { ...before, extra: undefined });
  });

  it("fits the limits of every type", () => {
    for (const seed of [1, 2, 3, 4, 5]) {
      for (const schema of [
        { type: "integer", minimum: 5, maximum: 5 },
        { type: "integer", exclusiveMinimum: 5, exclusiveMaximum: 7 },
        { type: "integer", multipleOf: 7, minimum: 50, maximum: 60 },
        { type: "integer", maximum: -3 },
        { type: "number", minimum: 0.001, maximum: 0.002 },
        { type: "number", multipleOf: 0.01, exclusiveMinimum: 0, maximum: 1 },
        { type: "string", minLength: 50, maxLength: 50 },
        { type: "string", maxLength: 2 },
        { type: "string", maxLength: 0 },
        { type: "array", items: { type: "boolean" }, uniqueItems: true, minItems: 2 },
        { type: "array", items: { enum: ["a", "b", "c"] }, uniqueItems: true, minItems: 3 },
        { type: "array", prefixItems: [{ type: "string" }, { type: "integer" }], items: false },
        { type: "object", additionalProperties: { type: "integer" }, minProperties: 3 },
        { type: "object", required: ["a"], maxProperties: 1, properties: { b: {}, a: { type: "string" } } },
        { type: ["null", "string"] },
        { const: { a: 1 } },
        { enum: [null, 3] },
      ]) good(schema, { seed });
    }
    good({ type: "number", minimum: 3, exclusiveMinimum: true }, {}, {}, "oas3.0");
  });

  it("has every format", () => {
    for (const format of ["date-time", "date", "time", "duration", "email", "hostname", "ipv4", "ipv6", "uri", "uri-reference", "uri-template", "uuid", "regex", "json-pointer", "relative-json-pointer", "made-up"])
      for (const seed of [1, 2, 3]) good({ type: "string", format }, { seed });
    assert.match(good({ type: "string", format: "date", pattern: "^20" }), /^20\d\d-\d\d-\d\d$/);
  });

  it("matches patterns", () => {
    for (const pattern of ["^[A-Z]{3}-\\d{4}$", "^(foo|bar)+$", "^[^a-z]+$", "^\\w+@\\w+\\.com$", "^(?:a|b){2,5}c?$", "^[\\d\\-_.]{4}$", "^\\u0041\\x42$", "^(?<year>\\d{4})$", "[abc]", "^a.*z$"])
      for (const seed of [1, 2, 3]) good({ type: "string", pattern }, { seed });
    good({ type: "string", pattern: "^[0-9a-f]+$", minLength: 40, maxLength: 40 });
    for (const unknown of ["(?=a)", "\\bfoo", "(a)\\1", "\\p{L}", "a{5,2}", "(", "[", "[]", "*", "\\"]) assert.equal(textFor(unknown, () => 0), undefined, unknown);
  });

  it("uses examples and defaults that fit, unless generated data is asked for", () => {
    assert.equal(good({ type: "string", example: "Rex" }), "Rex");
    assert.equal(good({ type: "integer", examples: ["no", 7] }), 7);
    assert.equal(good({ type: "integer", default: 9 }), 9);
    assert.notEqual(good({ type: "string", example: "Rex" }, { prefer: "generated" }), "Rex");
  });

  it("puts allOf together and finds a oneOf that works", () => {
    const value = good({ allOf: [{ $ref: "#/base" }, { type: "object", required: ["b"], properties: { b: { type: "integer" } } }] }, {}, { base: { type: "object", required: ["a"], properties: { a: { type: "string" } } } });
    assert.deepEqual(Object.keys(value).sort(), ["a", "b"]);
    assert.equal(good({ oneOf: [{ type: "string", minLength: 5, maxLength: 3 }, { type: "integer", minimum: 4, maximum: 4 }] }), 4);
    assert.equal(good({ anyOf: [{ type: "null" }, { type: "integer", minimum: 4, maximum: 4 }] }), 4);
  });

  it("names the variant in the discriminator", () => {
    const pets = { Cat: { type: "object", required: ["kind"], properties: { kind: { type: "string" } } } };
    const one = (discriminator: object) => good({ oneOf: [{ $ref: "#/Cat" }], discriminator }, {}, pets);
    assert.equal(one({ propertyName: "kind" }).kind, "Cat");
    assert.equal(one({ propertyName: "kind", mapping: { tabby: "#/Cat" } }).kind, "tabby");
  });

  it("leaves out what doesn't belong in the direction", () => {
    const schema = { type: "object", required: ["id", "secret"], properties: { id: { type: "integer", readOnly: true }, secret: { type: "string", writeOnly: true } } };
    assert.deepEqual(Object.keys(good(schema, { direction: "output" })), ["id"]);
    assert.deepEqual(Object.keys(good(schema, { direction: "input" })), ["secret"]);
  });

  it("ends for schemas that contain themselves", () => {
    const node = { type: "object", required: ["name"], properties: { name: { type: "string" }, parent: { $ref: "#/s" }, children: { type: "array", items: { $ref: "#/s" } } } };
    const value = good(node);
    assert.equal(value.parent, undefined);
    assert.deepEqual(value.children, []);
    assert.ok(make({ type: "object", required: ["a"], properties: { a: { $ref: "#/s" } } }).errors.length > 0, "nothing can fit");
  });

  it("says why when nothing fits", () => {
    assert.ok(make({ type: "integer", minimum: 5, maximum: 4 }).errors.length > 0);
    assert.ok(make(false).errors.length > 0);
    assert.match(make({ type: "string", pattern: "^(?=x)y$" }).errors[0]?.message ?? "", /pattern/);
  });

  it("handles names that objects have by themselves", () => {
    const value = good({ type: "object", required: ["__proto__", "constructor"], properties: JSON.parse('{"__proto__":{"type":"integer"},"constructor":{"type":"string"}}') });
    assert.deepEqual(Object.keys(value).sort(), ["__proto__", "constructor"]);
  });
});
