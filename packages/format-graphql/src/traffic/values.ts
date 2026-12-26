/**
 * Whether what a request gives fits its type: values in the query, and in the `variables` (spec, "Input Coercion").
 * `rules/values.ts` does the same for values in a schema. Its messages show the value, which can be secret here.
 */
import type { TrafficPlace } from "@apiward/engine";
import { isNonNull, type InputValue } from "../model.ts";
import type { Literal, Variable } from "../syntax/query.ts";
import { isSubtype, type TypeRef } from "../typeref.ts";
import type { Budget } from "./budget.ts";
import { clipped, some } from "./names.ts";
import type { Schema } from "./schema.ts";

/** In JSON, a text can be an enum value, too. */
export type Given = Exclude<Literal, { kind: "list" | "object" }> | { readonly kind: "text"; readonly value: string } | { readonly kind: "list"; readonly items: readonly (Given | Json)[] } | { readonly kind: "object"; readonly fields: readonly (readonly [string, Given | Json])[] };

/** Of the `variables`; read one level at a time. */
export interface Json {
  readonly kind: "json";
  readonly value: unknown;
}

function read(given: Given | Json): Given {
  if (given.kind !== "json") return given;
  const { value } = given;
  const json = (v: unknown): Json => ({ kind: "json", value: v });
  if (value === null || value === undefined) return { kind: "null" };
  if (typeof value === "string") return { kind: "text", value };
  if (typeof value === "number") return { kind: Number.isInteger(value) ? "int" : "float", value };
  if (typeof value === "boolean") return { kind: "boolean", value };
  if (Array.isArray(value)) return { kind: "list", items: value.map(json) };
  return { kind: "object", fields: Object.entries(value).map(([k, v]) => [k, json(v)] as const) };
}

const WORDS: Record<Exclude<Given["kind"], "variable">, string> = { null: "null", boolean: "a boolean", int: "a whole number", float: "a number with a fraction", string: "a text", text: "a text", enum: "a name without quotes", list: "a list", object: "an object" };

export interface Where {
  /** Such as `Query.orders(first)`. */
  readonly label: string;
  readonly place: TrafficPlace;
  /** A variable can be null if there is a default for that. */
  readonly preset: boolean;
}

export type Wrong = (message: string, place: TrafficPlace) => void;

const isText = (g: Given) => g.kind === "string" || g.kind === "text";
const isInt = (g: Given) => g.kind === "int" && g.value >= -2147483648 && g.value <= 2147483647;
const SCALARS: Readonly<Record<string, (given: Given) => boolean>> = {
  Int: isInt,
  Float: (g) => (g.kind === "int" || g.kind === "float") && Number.isFinite(g.value),
  String: isText,
  Boolean: (g) => g.kind === "boolean",
  ID: (g) => isText(g) || g.kind === "int",
};

/** A list of work and not a function that calls itself: `variables` can be nested as deeply as someone likes. */
export function checkInput(schema: Schema, budget: Budget, type: TypeRef, value: Given | Json, where: Where, variables: ReadonlyMap<string, Variable>, wrong: Wrong): void {
  /** Its names are what somebody sent, and can be about a person. Those in a query are written by its author. */
  const isSent = value.kind === "json";
  const work: { readonly type: TypeRef; readonly value: Given | Json; readonly where: Where; readonly item: boolean }[] = [{ type, value, where, item: false }];
  for (let next = work.pop(); next !== undefined; next = work.pop()) {
    budget.spend(1);
    const { type: t, where: w } = next;
    const given = read(next.value);
    const say = (what: string) => wrong(`${next?.item === true ? "an item of " : ""}${w.label} ${what}`, w.place);
    if (given.kind === "variable") {
      const variable = variables.get(given.name);
      // One that isn't declared is reported once, by the caller
      budget.spendOn(variable?.type ?? "");
      if (variable !== undefined && !fits(schema, variable, t, w.preset)) say(`takes ${schema.print(t)}, and the variable "$${clipped(given.name)}" is ${clipped(variable.type)}`);
      continue;
    }
    if (t.kind === "nonnull") {
      if (given.kind === "null") say(`takes ${schema.print(t)}, and it got null`);
      else work.push({ ...next, type: t.of, value: given });
      continue;
    }
    if (given.kind === "null") continue;
    if (t.kind === "list") {
      // One value is a list of one
      if (given.kind !== "list") work.push({ ...next, type: t.of, value: given });
      else {
        budget.spend(given.items.length);
        for (const item of given.items) work.push({ type: t.of, value: item, where: { ...w, preset: false }, item: true });
      }
      continue;
    }
    const def = schema.type(t.name);
    if (def?.kind === "SCALAR") {
      const accepts = Object.hasOwn(SCALARS, t.name) ? SCALARS[t.name] : undefined;
      if (accepts?.(given) === false) say(`takes ${t.name}, and it got ${given.kind === "int" && (t.name === "Int" || t.name === "Float") ? "a number that is out of its range" : WORDS[given.kind]}`);
    } else if (def?.kind === "ENUM") {
      if (!((given.kind === "enum" || given.kind === "text") && def.values.has(given.value))) say(`takes ${t.name}, which is one of ${some(def.values.keys())}, and it got ${given.kind === "enum" || given.kind === "text" ? "another value" : WORDS[given.kind]}`);
    } else if (def?.kind === "INPUT_OBJECT") {
      if (given.kind !== "object") {
        say(`takes ${t.name}, and it got ${WORDS[given.kind]}`);
        continue;
      }
      const place = schema.at(def.loc);
      const names = new Set(given.fields.map(([name]) => name));
      const required = schema.required(def.inputFields);
      budget.spend(given.fields.length + required.length);
      if (names.size < given.fields.length) wrong(`a field of ${t.name} is there twice`, place);
      for (const name of required) if (!names.has(name)) wrong(`${t.name}.${name} is required, and it is missing`, schema.at(def.inputFields.get(name)?.loc));
      for (const [name, v] of given.fields) {
        const field = def.inputFields.get(name);
        if (field === undefined) wrong(isSent ? `${t.name} got a field that the contract doesn't have` : `${t.name} has no field "${clipped(name)}"`, place);
        else work.push({ type: schema.ref(field.type), value: v, where: inputWhere(schema, `${t.name}.${name}`, field), item: false });
      }
      if (schema.isOneOf(def)) {
        const [only] = given.fields.map(([, v]) => read(v));
        const variable = only?.kind === "variable" ? variables.get(only.name) : undefined;
        if (given.fields.length !== 1 || only?.kind === "null" || (variable !== undefined && !isNonNull(variable.type))) wrong(`${t.name} takes exactly one field that isn't null`, place);
      }
    }
  }
}

export const inputWhere = (schema: Schema, label: string, value: InputValue): Where => ({ label, place: schema.typeOf(value.loc), preset: value.default !== undefined });

/** Whether a variable can be used there (spec §5.8.5 "All Variable Usages Are Allowed"). */
function fits(schema: Schema, variable: Variable, type: TypeRef, preset: boolean): boolean {
  const has = schema.ref(variable.type);
  const nullable = type.kind === "nonnull" && has.kind !== "nonnull" && (preset || (variable.default !== undefined && variable.default.kind !== "null"));
  return isSubtype(has, nullable ? type.of : type, () => false);
}
