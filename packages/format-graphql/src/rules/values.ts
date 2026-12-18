/**
 * Literal input coercion (GraphQL spec, September 2025: the "Input Coercion"
 * sections of Scalars, Enums, Input Objects, List and Non-Null). Used for
 * default values and for argument values of directives applied in a schema.
 */
import type { Document, Node, PointerSegment, ScalarNode } from "@apiward/engine";
import { isNonNull, type InputValue, type SchemaModel, type TypeDef } from "../model.ts";
import { parseTypeRef, printTypeRef, type TypeRef } from "../typeref.ts";

export interface ValueProblem {
  /** The offending node (the value, or the key of an unknown field). */
  readonly node: Node;
  /** Path below the checked value, e.g. ["items", 0]. */
  readonly path: readonly PointerSegment[];
  readonly message: string;
  /** What to write instead. */
  readonly instead?: string;
  /** The names it can be. */
  readonly known?: { readonly name: string; readonly names: Iterable<string> };
}

const INT_MIN = -2147483648;
const INT_MAX = 2147483647;

type Problem = (message: string, more?: Pick<ValueProblem, "instead" | "known">) => void;

/** Problems coercing a constant value literal to `type`; empty when it's valid. */
export function valueProblems(model: SchemaModel, type: string, value: Node, doc: Document): ValueProblem[] {
  const out: ValueProblem[] = [];
  const raw = (n: Node) => doc.text.slice(n.range.start, n.range.end);
  const show = (n: Node) => {
    const text = raw(n).replace(/\s+/g, " ");
    return text.length > 40 ? `${text.slice(0, 37)}…` : text;
  };
  const isNull = (n: Node) => n.kind === "scalar" && n.value === null;
  const isQuoted = (n: Node): n is ScalarNode & { value: string } => n.kind === "scalar" && typeof n.value === "string" && n.style !== "plain";
  const isEnumLiteral = (n: Node): n is ScalarNode & { value: string } => n.kind === "scalar" && typeof n.value === "string" && n.style === "plain";
  const isIntLiteral = (n: Node) => n.kind === "scalar" && typeof n.value === "number" && /^-?\d+$/.test(raw(n));

  const check = (t: TypeRef, n: Node, path: PointerSegment[]): void => {
    const problem = (message: string, more: Pick<ValueProblem, "instead" | "known"> = {}): void => void out.push({ node: n, path, message, ...more });
    if (t.kind === "nonnull") {
      if (isNull(n)) return problem(`null isn't allowed for ${printTypeRef(t)}`);
      return check(t.of, n, path);
    }
    if (isNull(n)) return;
    if (t.kind === "list") {
      // A single value is coerced as a list of one (List input coercion).
      if (n.kind === "array") n.items.forEach((item, i) => check(t.of, item, [...path, i]));
      else check(t.of, n, path);
      return;
    }
    const def = model.types.get(t.name);
    if (def === undefined) return; // reported by graphql/known-types
    switch (def.kind) {
      case "SCALAR":
        return scalar(def, n, problem);
      case "ENUM": {
        if (isEnumLiteral(n) && def.values.has(n.value)) return;
        if (isQuoted(n) && def.values.has(n.value)) return problem(`${show(n)} is a string; enum ${def.name} needs the bare value ${n.value} (no quotes)`, { instead: n.value });
        if (isEnumLiteral(n)) return problem(`${n.value} isn't a value of enum ${def.name} (values: ${list([...def.values.keys()])})`, { known: { name: n.value, names: def.values.keys() } });
        return problem(`${show(n)} isn't a value of enum ${def.name}; expected one of ${list([...def.values.keys()])}`);
      }
      case "INPUT_OBJECT":
        return inputObject(def, n, path, problem);
      default:
        return; // not an input type: reported by graphql/type-positions
    }
  };

  const scalar = (def: TypeDef, n: Node, problem: Problem) => {
    switch (def.name) {
      case "Int":
        if (!isIntLiteral(n)) return problem(`${show(n)} isn't an Int: expected a whole number${n.kind === "scalar" && typeof n.value === "number" ? " (Int doesn't accept decimals)" : ""}`);
        if ((n as ScalarNode).value as number < INT_MIN || ((n as ScalarNode).value as number) > INT_MAX) return problem(`${show(n)} is outside Int's 32-bit range (${INT_MIN} to ${INT_MAX})`);
        return;
      case "Float":
        if (n.kind === "scalar" && typeof n.value === "number" && Number.isFinite(n.value)) return;
        return problem(`${show(n)} isn't a Float: expected a number`);
      case "String":
        if (isQuoted(n)) return;
        return problem(`${show(n)} isn't a String: ${isEnumLiteral(n) ? `put it in quotes ("${n.value}")` : "expected a quoted string"}`, isEnumLiteral(n) ? { instead: `"${n.value}"` } : {});
      case "Boolean":
        if (n.kind === "scalar" && typeof n.value === "boolean") return;
        return problem(`${show(n)} isn't a Boolean: expected true or false`);
      case "ID":
        if (isQuoted(n) || isIntLiteral(n)) return;
        return problem(`${show(n)} isn't an ID: expected a string or a whole number`);
      default:
        return; // custom scalars define their own coercion; any literal may be valid
    }
  };

  const inputObject = (def: TypeDef, n: Node, path: PointerSegment[], problem: Problem) => {
    if (n.kind !== "object") return problem(`${show(n)} isn't an input object: expected { … } with fields of ${def.name}`);
    for (const e of n.entries) {
      const field = def.inputFields.get(e.key);
      if (field === undefined) {
        out.push({ node: e.value, path: [...path, e.key], message: `input ${def.name} has no field "${e.key}" (fields: ${list([...def.inputFields.keys()])})`, known: { name: e.key, names: def.inputFields.keys() } });
        continue;
      }
      check(parseTypeRef(field.type), e.value, [...path, e.key]);
    }
    const given = new Set(n.entries.map((e) => e.key));
    for (const f of def.inputFields.values()) {
      if (isNonNull(f.type) && f.default === undefined && !given.has(f.name)) problem(`missing required field "${f.name}: ${f.type}" of input ${def.name}`);
    }
    if (def.directives.some((d) => d.name === "oneOf")) {
      const set = n.entries.filter((e) => !(e.value.kind === "scalar" && e.value.value === null));
      if (n.entries.length !== 1 || set.length !== 1) problem(`@oneOf input ${def.name} needs exactly one non-null field`);
    }
  };

  check(parseTypeRef(type), value, []);
  return out;
}

function list(names: readonly string[]): string {
  return names.length <= 6 ? names.join(", ") : `${names.slice(0, 6).join(", ")}, …`;
}

/**
 * InputObjectDefaultValueHasCycle (spec §3.10, Input Objects type validation):
 * the chain of fields whose defaults are used, if following default values
 * never ends; undefined when there's no cycle.
 */
export function defaultValueCycle(model: SchemaModel, input: TypeDef): string[] | undefined {
  const objectCycle = (type: TypeDef, value: Node | undefined, visited: readonly string[]): string[] | undefined => {
    if (value !== undefined && value.kind === "array") {
      for (const item of value.items) {
        const c = objectCycle(type, item, visited);
        if (c) return c;
      }
      return undefined;
    }
    if (value !== undefined && value.kind !== "object") return undefined;
    for (const field of type.inputFields.values()) {
      const c = fieldCycle(field, value, visited);
      if (c) return c;
    }
    return undefined;
  };
  const fieldCycle = (field: InputValue, value: Node | undefined, visited: readonly string[]): string[] | undefined => {
    const named = model.types.get(namedOf(field.type));
    if (named === undefined || named.kind !== "INPUT_OBJECT") return undefined;
    const given = value?.kind === "object" ? value.entries.find((e) => e.key === field.name)?.value : undefined;
    if (given !== undefined) return objectCycle(named, given, visited);
    if (field.default === undefined) return undefined;
    const id = `${ownerOf(model, field)}.${field.name}`;
    if (visited.includes(id)) return [...visited.slice(visited.indexOf(id)), id];
    return objectCycle(named, field.default, [...visited, id]);
  };
  return objectCycle(input, undefined, []);
}

const namedOf = (type: string) => type.replace(/[[\]!]/g, "");

function ownerOf(model: SchemaModel, field: InputValue): string {
  for (const t of model.types.values()) if (t.inputFields.get(field.name) === field) return t.name;
  return "?";
}
