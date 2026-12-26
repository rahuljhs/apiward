import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fromValue, positionAt, type Document } from "../src/model.ts";
import { compileSchema, schemaCompiler, validateValue, type CompileOptions, type SchemaError } from "../src/schema/index.ts";
import { parseJson } from "../src/syntax/json.ts";

const OPTS: CompileOptions = { dialect: "2020-12", baseUri: "mem:///schema.json" };

function messages(errors: SchemaError[]): string[] {
  return errors.map((e) => `${e.instancePointer.join("/")}: ${e.message}`);
}

function check(schema: unknown, value: unknown, options: CompileOptions = OPTS): string[] {
  return messages(validateValue(schema, value, options));
}

describe("schemaCompiler", () => {
  it("doesn't let the order of the schemas decide which dialect a shared file has", () => {
    const docs: Record<string, unknown> = {
      "mem:///a": { $schema: "http://json-schema.org/draft-04/schema#", properties: { b: { $ref: "b" } } },
      "mem:///b": { const: "x" },
    };
    const options: CompileOptions = { dialect: "2020-12", baseUri: "apiward:values", retrieve: (uri) => docs[uri] };
    const [a, b] = [{ $ref: "mem:///a" }, { $ref: "mem:///b" }];
    const values = new Map([[a, fromValue({ b: "y" })], [b, fromValue("y")]]);
    for (const order of [[a, b], [b, a], [a, b, a]]) {
      const compile = schemaCompiler(options);
      const all = order.map((schema) => [schema, compile(schema)] as const); // compiled before any is used, too
      for (const [schema, compiled] of all) {
        const value = values.get(schema)!;
        const alone = compileSchema(schema, options);
        assert.deepEqual(messages(compiled.validate(value)), messages(alone.validate(value)));
        assert.equal(compiled.isValid(value), alone.isValid(value));
      }
    }
    assert.equal(compileSchema(b, options).isValid(fromValue("y")), false);
  });

  it("gives the same as a compiler for each schema, also for recursive ones and those with an $id", () => {
    const doc = { a: { type: "object", properties: { next: { $ref: "#/a" }, n: { type: "integer" }, t: { $ref: "t" } } }, b: { $id: "https://x.example/s", $defs: { t: { $anchor: "t", type: "string" } }, properties: { t: { $ref: "#t" } } }, t: { $id: "mem:///t", type: "boolean" } };
    const options: CompileOptions = { dialect: "2020-12", baseUri: "apiward:values", retrieve: (uri) => (uri === "mem:///doc" ? doc : undefined) };
    const compile = schemaCompiler(options);
    const value = fromValue({ next: { next: { n: "x" } }, n: 1.5, t: 1 });
    for (const place of ["a", "b", "a/properties/next", "b", "a", "gone"]) {
      const schema = { $ref: `mem:///doc#/${place}` };
      assert.deepEqual(messages(compile(schema).validate(value)), messages(compileSchema(schema, options).validate(value)), place);
    }
    assert.equal(compile({ $ref: "mem:///doc#/a" }).validate(value).length, 3);
  });
});

describe("messages", () => {
  it("tells problems in the order of the schema, however many properties an object has", () => {
    const names = Array.from({ length: 40 }, (_, i) => `p${i}`);
    const schema = { properties: Object.fromEntries(names.map((n) => [n, { type: "string" }])) };
    for (const size of [3, 15, 16, 40]) {
      const some = names.slice(0, size);
      const value = Object.fromEntries(some.toReversed().map((n) => [n, 1]));
      assert.deepEqual(check(schema, value), some.map((n) => `${n}: must be string (got integer)`), String(size));
    }
  });

  it("looks at the first of two properties with the same name", () => {
    const schema = compileSchema({ properties: { a: { type: "string" }, b: { type: "string" }, c: {}, d: {} } }, OPTS);
    const errorsIn = (text: string) => messages(schema.validate((parseJson(text, "mem:///a.json").doc as Document).root));
    assert.deepEqual(errorsIn('{"b": 1, "a": 1, "b": "x", "a": "x"}'), ["a: must be string (got integer)", "b: must be string (got integer)"]);
    assert.deepEqual(errorsIn('{"b": "x", "a": "x", "b": 1}'), []);
  });

  it("explains type, required and unknown properties in plain language", () => {
    const schema = {
      type: "object",
      required: ["title"],
      properties: { title: { type: "string" }, count: { type: "integer" } },
      additionalProperties: false,
    };
    assert.deepEqual(check(schema, { titel: "x", count: "3" }), [
      "count: must be integer (got string)",
      'titel: property "titel" is not allowed',
      ': missing required property "title"',
    ]);
  });

  it("reports keyword and schema location", () => {
    const [e] = validateValue({ $defs: { n: { minimum: 3 } }, $ref: "#/$defs/n" }, 1, OPTS);
    assert.equal(e?.keyword, "minimum");
    assert.equal(e?.schemaPointer, "#/$defs/n/minimum");
    assert.equal(e?.message, "must be >= 3 (got 1)");
  });

  it("counts string length in code points", () => {
    assert.deepEqual(check({ maxLength: 2 }, "😀😀"), []);
    assert.deepEqual(check({ maxLength: 1 }, "😀😀"), [": must be at most 1 characters long (got 2)"]);
  });

  it("compares numbers by value in const, enum and uniqueItems", () => {
    assert.deepEqual(check({ const: { a: [1] } }, { a: [1.0] }), []);
    assert.deepEqual(check({ enum: [1, "a"] }, 2), [': must be one of: 1, "a"']);
    assert.deepEqual(check({ uniqueItems: true }, [{ a: 1, b: 2 }, { b: 2, a: 1 }]), [": items at index 0 and 1 must be unique"]);
  });

  it("checks multipleOf on decimals exactly", () => {
    assert.deepEqual(check({ multipleOf: 0.01 }, 19.99), []);
    assert.deepEqual(check({ multipleOf: 0.1 }, 0.3), []);
    assert.equal(check({ multipleOf: 0.01 }, 19.995).length, 1);
  });

  it("reports the most relevant oneOf branch instead of all of them", () => {
    const schema = {
      oneOf: [
        { type: "object", required: ["$ref"], properties: { $ref: { type: "string" } } },
        { type: "object", properties: { type: { enum: ["string", "number"] } }, additionalProperties: false },
      ],
    };
    assert.deepEqual(check(schema, { type: "strin" }), ['type: must be one of: "string", "number"']);
    assert.deepEqual(check(schema, 5), [": must be object (got integer)"]);
  });

  it("merges type alternatives when every branch fails on type", () => {
    assert.deepEqual(check({ anyOf: [{ type: "string" }, { type: "array" }] }, 1), [": must be string or array (got integer)"]);
  });

  it("reports unresolvable references", () => {
    assert.deepEqual(check({ $ref: "other.json#/x" }, 1), [': cannot resolve reference "other.json#/x"']);
  });

  it("loads other documents through retrieve", () => {
    const seen: string[] = [];
    const options: CompileOptions = {
      dialect: "2020-12",
      baseUri: "https://example.com/root.json",
      retrieve: (uri) => {
        seen.push(uri);
        return uri === "https://example.com/defs.json" ? { $defs: { id: { type: "integer" } } } : undefined;
      },
    };
    const v = compileSchema({ items: { $ref: "defs.json#/$defs/id" } }, options);
    assert.deepEqual(messages(v.validate(fromValue([1, "x"]))), ["1: must be integer (got string)"]);
    assert.deepEqual(seen, ["https://example.com/defs.json"]);
  });

  it("asserts formats only when asked", () => {
    assert.deepEqual(check({ format: "date" }, "2024-02-30"), []);
    assert.deepEqual(check({ format: "date" }, "2024-02-30", { ...OPTS, assertFormats: true }), [": must be a valid date"]);
    assert.deepEqual(check({ format: "email" }, "a@b.io", { ...OPTS, assertFormats: true }), []);
  });

  it("deduplicates identical errors", () => {
    assert.deepEqual(check({ allOf: [{ type: "string" }, { type: "string" }] }, 1), [": must be string (got integer)"]);
  });
});

describe("source positions", () => {
  it("maps errors to Node ranges of the parsed document", () => {
    const text = '{\n  "name": "pet",\n  "age": "three"\n}\n';
    const doc = parseJson(text, "mem:///pet.json").doc;
    assert.ok(doc);
    const schema = { properties: { age: { type: "integer" } } };
    const [e] = compileSchema(schema, OPTS).validate(doc.root);
    assert.deepEqual(e?.instancePointer, ["age"]);
    assert.deepEqual(positionAt(doc, e.instance.range.start), { line: 3, column: 10 });
    assert.equal(text.slice(e.instance.range.start, e.instance.range.end), '"three"');
  });

  it("points propertyNames errors at the key", () => {
    const text = '{"Bad Key": 1}';
    const doc = parseJson(text, "mem:///k.json").doc;
    assert.ok(doc);
    const [e] = compileSchema({ propertyNames: { pattern: "^[a-z]+$" } }, OPTS).validate(doc.root);
    assert.equal(e?.message, 'property name "Bad Key" must match pattern "^[a-z]+$"');
    assert.equal(text.slice(e.instance.range.start, e.instance.range.end), '"Bad Key"');
  });
});

describe("oas3.0 dialect", () => {
  const OAS: CompileOptions = { dialect: "oas3.0", baseUri: "mem:///openapi.json" };

  it("supports nullable", () => {
    assert.deepEqual(check({ type: "string", nullable: true }, null, OAS), []);
    assert.deepEqual(check({ type: "string" }, null, OAS), [": must be string (got null)"]);
  });

  it("supports boolean exclusiveMinimum/Maximum", () => {
    const schema = { minimum: 0, exclusiveMinimum: true, maximum: 10, exclusiveMaximum: true };
    assert.deepEqual(check(schema, 0, OAS), [": must be > 0 (got 0)"]);
    assert.deepEqual(check(schema, 10, OAS), [": must be < 10 (got 10)"]);
    assert.deepEqual(check(schema, 5, OAS), []);
  });

  it("treats OAS-only keywords as annotations and ignores $schema/id switching", () => {
    const schema = { $schema: "https://json-schema.org/draft/2020-12/schema", example: 1, discriminator: { propertyName: "x" }, xml: {}, externalDocs: {}, const: 1, type: "string" };
    assert.deepEqual(check(schema, "s", OAS), []);
  });

  it("applies readOnly/writeOnly per direction", () => {
    const schema = {
      type: "object",
      required: ["id", "password"],
      properties: { id: { type: "integer", readOnly: true }, password: { type: "string", writeOnly: true } },
    };
    const v = compileSchema(schema, OAS);
    assert.deepEqual(messages(v.validate(fromValue({ password: "p" }), { direction: "input" })), []);
    assert.deepEqual(messages(v.validate(fromValue({ id: 1 }), { direction: "output" })), []);
    assert.deepEqual(messages(v.validate(fromValue({ id: 1, password: "p" }), { direction: "input" })), ["id: is read-only and must not be sent in requests"]);
    assert.deepEqual(messages(v.validate(fromValue({ id: 1, password: "p" }), { direction: "output" })), ["password: is write-only and must not be returned in responses"]);
    assert.deepEqual(messages(v.validate(fromValue({ id: 1, password: "p" }))), []);
  });
});

describe("OpenAPI meta-schemas", () => {
  const vendor = join(import.meta.dirname, "../../../vendor/oai-schemas");
  const load = (f: string): Record<string, unknown> => JSON.parse(readFileSync(join(vendor, f), "utf8")) as Record<string, unknown>;
  const oas30 = load("oas-3.0-schema-2024-10-18.json");
  const oas31 = load("oas-3.1-schema-2026-11-05.json");
  const v30 = compileSchema(oas30, { dialect: "draft-04", baseUri: String(oas30["id"]) });
  const v31 = compileSchema(oas31, { dialect: "2020-12", baseUri: String(oas31["$id"]) });
  const ok = { description: "ok", content: { "application/json": { schema: { type: "array", items: { $ref: "#/components/schemas/Pet" } } } } };

  it("accepts a valid 3.0 document", () => {
    const doc = {
      openapi: "3.0.3",
      info: { title: "Pets", version: "1.0.0" },
      paths: { "/pets": { get: { responses: { "200": ok } } } },
      components: { schemas: { Pet: { type: "object", nullable: true, properties: { id: { type: "integer", minimum: 0, exclusiveMinimum: true } } } } },
    };
    assert.deepEqual(messages(v30.validate(fromValue(doc))), []);
  });

  it("explains errors in an invalid 3.0 document", () => {
    const doc = {
      openapi: "3.0.3",
      info: { titel: "Pets", version: 1 },
      paths: { "/pets": { get: { responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "strin" } } } } } } } },
    };
    assert.deepEqual(messages(v30.validate(fromValue(doc))), [
      "info/version: must be string (got integer)",
      'info/titel: property "titel" is not allowed',
      'info: missing required property "title"',
      'paths//pets/get/responses/200/content/application/json/schema/type: must be one of: "array", "boolean", "integer", "number", "object", "string"',
    ]);
  });

  it("accepts a valid 3.1 document", () => {
    const doc = {
      openapi: "3.1.0",
      info: { title: "Pets", version: "1.0.0" },
      paths: { "/pets": { get: { responses: { "200": ok } } } },
      components: { schemas: { Pet: { type: ["object", "null"], properties: { id: { type: "integer", exclusiveMinimum: 0 } } } } },
    };
    assert.deepEqual(messages(v31.validate(fromValue(doc))), []);
  });

  it("explains errors in an invalid 3.1 document", () => {
    const doc = { openapi: "3.1.0", info: { titel: "Pets", version: "1" }, paths: { "/pets": { get: { responses: { "200": { description: 5 } } } } } };
    assert.deepEqual(messages(v31.validate(fromValue(doc))), [
      'info: missing required property "title"',
      'info/titel: property "titel" is not allowed',
      "paths//pets/get/responses/200/description: must be string (got integer)",
    ]);
  });
});
