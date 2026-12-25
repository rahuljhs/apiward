/** Reads values that are written as text: parameters and forms. What is found is a value that fits the schema, or what comes closest. */
import { isUnchecked, type SchemaError, type Schemas } from "@apiward/engine";
import { decoded } from "./route.ts";
import type { Place } from "./place.ts";

export interface Read {
  readonly value: unknown;
  readonly errors: readonly SchemaError[];
}

export type Pairs = readonly (readonly [string, string])[];

/** `a=1&b=2`, not decoded: a comma that was encoded doesn't separate values. */
export function pairsOf(query: string, separator = "&"): Pairs {
  return query.split(separator).flatMap((pair) => {
    const at = pair.indexOf("=");
    const name = (at === -1 ? pair : pair.slice(0, at)).trim();
    return name === "" ? [] : [[decoded(name.replaceAll("+", " ")), at === -1 ? "" : pair.slice(at + 1)] as const];
  });
}

export const plain = (text: string) => decoded(text.replaceAll("+", " "));

const NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

/** One value: text, or a number, true, false or null if the schema wants that. */
export function scalar(schemas: Schemas, schema: Place, text: string): Read {
  const { types } = schemas.shape(schema);
  const values: unknown[] = [];
  if ((types.has("number") || types.has("integer")) && NUMBER.test(text)) values.push(Number(text));
  if (types.has("boolean") && (text === "true" || text === "false")) values.push(text === "true");
  if (types.size === 0 || types.has("string")) values.push(text);
  if (types.size === 0) {
    // An `enum` or `const` can say what it is
    if (NUMBER.test(text)) values.push(Number(text));
    if (text === "true" || text === "false") values.push(text === "true");
  }
  if (text === "" || text === "null") values.push(null);
  return best(schemas, schema, values.length > 0 ? values : [text]);
}

/** The first that fits, or else one that may fit, or else the first. */
function best(schemas: Schemas, schema: Place, values: readonly unknown[]): Read {
  let first: Read | undefined;
  for (const value of values) {
    const read = { value, errors: schemas.validate(schema, value, "input") };
    if (read.errors.length === 0) return read;
    if (first === undefined || (isUnchecked(read.errors) && !isUnchecked(first.errors))) first = read;
  }
  return first as Read;
}

export function list(schemas: Schemas, schema: Place, texts: readonly string[]): Read {
  const { items } = schemas.shape(schema);
  return best(schemas, schema, [texts.map((t) => (items === undefined ? t : scalar(schemas, items, t).value))]);
}

/** Each name with its texts; an array takes all of them. */
export function record(schemas: Schemas, schema: Place, fields: ReadonlyMap<string, readonly string[]>): Read {
  const { properties } = schemas.shape(schema);
  const out = [...fields].map(([name, texts]) => {
    const property = properties.get(name);
    if (property === undefined) return [name, texts.length === 1 ? texts[0] : texts];
    if (schemas.shape(property).types.has("array")) return [name, list(schemas, property, texts).value];
    return [name, texts.length > 1 ? texts : scalar(schemas, property, texts[0] as string).value];
  });
  return best(schemas, schema, [Object.fromEntries(out)]);
}

export function grouped(pairs: Pairs, decode: (text: string) => string = plain): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const [name, value] of pairs) {
    const all = out.get(name);
    if (all === undefined) out.set(name, [decode(value)]);
    else all.push(decode(value));
  }
  return out;
}
