import { get, getEntry, isObject, isString, toValue, type Entry, type Node, type ObjectNode, type PlanEntry } from "@apiward/engine";
import { holds } from "../solve.ts";
import { made, objectOf, type Conversion, type Conversions } from "./convert.ts";

/** OpenAPI 3.0 → 3.1: Schema Objects become JSON Schema 2020-12. */

const IGNORED_NULLABLE = '`nullable` has no effect here in OpenAPI 3.0, because there is no `type` next to it. Most tools allow null anyway, so null is now allowed. Take the "null" type out if the value is never null';
const ENUM = "`nullable` was true, but null wasn't in the enum. null was added to it. Take it out if the value is never null";
const BESIDE_REF = "OpenAPI 3.0 ignores what is beside a $ref in a schema. In 3.1 it counts. Remove it if it wasn't meant";

/** Fields that say something about a value, but don't decide which values are valid. They stay outside of `anyOf`. */
const ABOUT = new Set(["title", "description", "default", "example", "deprecated", "readOnly", "writeOnly", "externalDocs", "xml"]);
const isAbout = (key: string) => ABOUT.has(key) || key.startsWith("x-");
const NULL = { type: "null" };

const isTrue = (node: Node | undefined) => node?.kind === "scalar" && node.value === true;
const isNumber = (node: Node | undefined) => node?.kind === "scalar" && typeof node.value === "number";

/** Null is added around the whole schema, since no keyword next to these can allow it. */
function needsWrap(node: ObjectNode): boolean {
  if (nullMembers(node).length > 0) return true;
  return isTrue(get(node, "nullable")) && (isString(get(node, "$ref")) || getEntry(node, "allOf") !== undefined || getEntry(node, "not") !== undefined);
}

/** `allOf` members that only say `nullable: true`: that is meant for the whole schema. */
function nullMembers(node: ObjectNode): readonly number[] {
  const allOf = get(node, "allOf");
  if (allOf?.kind !== "array") return [];
  const found = allOf.items.flatMap((m, i) => (isObject(m) && m.entries.length === 1 && isTrue(get(m, "nullable")) ? [i] : []));
  return found.length < allOf.items.length ? found : [];
}

/** `allOf` with only a `$ref` is how 3.0 puts a description or `nullable` next to a reference. */
function onlyRef(node: ObjectNode): ObjectNode | undefined {
  const allOf = get(node, "allOf");
  const items = allOf?.kind === "array" ? allOf.items.filter((_, i) => !nullMembers(node).includes(i)) : [];
  const item = items.length === 1 ? items[0] : undefined;
  return isObject(item) && item.entries.length === 1 && isString(get(item, "$ref")) && node.entries.every((e) => e.key === "allOf" || e.key === "nullable" || isAbout(e.key)) ? item : undefined;
}

export function planMoves(c: Conversion): void {
  for (const node of c.all("Schema")) {
    if (!needsWrap(node)) continue;
    const ref = onlyRef(node);
    c.moves.set(node, (key) => (isAbout(String(key)) ? [key] : ref !== undefined && key === "allOf" ? ["anyOf"] : ["anyOf", 0, key]));
    const skipped = nullMembers(node);
    const allOf = get(node, "allOf");
    if (allOf !== undefined && skipped.length > 0) c.moves.set(allOf, (key) => [Number(key) - skipped.filter((i) => i < Number(key)).length]);
  }
}

const nullable = new WeakMap<Conversion, Map<Node, boolean>>();

function allowsNull(node: Node, c: Conversion): boolean {
  let known = nullable.get(c);
  if (known === undefined) nullable.set(c, (known = new Map()));
  return holds<Node>(node, known, (n) => {
    const s = c.target(n);
    if (!isObject(s)) return false;
    if (isTrue(get(s, "nullable"))) return true;
    const type = get(s, "type");
    if (type !== undefined) return type.kind === "array" && type.items.some((t) => t.kind === "scalar" && t.value === "null");
    const enumeration = get(s, "enum");
    if (enumeration?.kind === "array") return enumeration.items.some((v) => v.kind === "scalar" && v.value === null);
    for (const key of ["oneOf", "anyOf"]) {
      const list = get(s, key);
      if (list?.kind === "array") return { need: "any", of: list.items };
    }
    const allOf = get(s, "allOf");
    return allOf?.kind !== "array" || { need: "all", of: allOf.items };
  });
}

/** The fields of a schema, without `nullable` and with everything else as 3.1 writes it. */
function fields(node: ObjectNode, c: Conversion, entries: readonly Entry[], nullable: boolean): PlanEntry[] {
  return entries.flatMap((e): PlanEntry[] => {
    const { key, value } = e;
    switch (key) {
      case "nullable":
        return value.kind === "scalar" && typeof value.value === "boolean" ? [] : [c.entry(e)];
      case "type":
        return [nullable && isString(value) && value.value !== "null" ? { key, value: made([value.value, "null"], true), source: e } : c.entry(e)];
      case "enum": {
        if (!nullable || value.kind !== "array" || value.items.some((v) => v.kind === "scalar" && v.value === null)) return [c.entry(e)];
        c.note(ENUM, node, "enum");
        return [{ key, value: { make: "array", like: value, items: [...value.items.map((v, index) => ({ value: v, source: { array: value, index } })), { value: made(null) }] }, source: e }];
      }
      case "oneOf":
      case "anyOf": {
        if (!nullable || value.kind !== "array" || value.items.some((v) => allowsNull(v, c))) return [c.entry(e)];
        return [{ key, value: { make: "array", like: value, items: [...value.items.map((v, index) => ({ value: c.convert(v), source: { array: value, index } })), { value: made(NULL) }] }, source: e }];
      }
      case "allOf": {
        const skipped = nullMembers(node);
        if (skipped.length === 0 || value.kind !== "array") return [c.entry(e)];
        return [{ key, value: { make: "array", like: value, items: value.items.flatMap((v, index) => (skipped.includes(index) ? [] : [{ value: c.convert(v), source: { array: value, index } }])) }, source: e }];
      }
      case "minimum":
      case "maximum": {
        const exclusive = key === "minimum" ? "exclusiveMinimum" : "exclusiveMaximum";
        return [isTrue(get(node, exclusive)) && isNumber(value) ? { key: exclusive, value, source: e } : c.entry(e)];
      }
      case "exclusiveMinimum":
      case "exclusiveMaximum":
        return value.kind === "scalar" && typeof value.value === "boolean" ? [] : [c.entry(e)];
      case "example":
        return getEntry(node, "examples") !== undefined ? [c.entry(e)] : [{ key: "examples", value: { make: "array", items: [{ value }] }, source: e }];
      default:
        return [c.entry(e)];
    }
  });
}

function schema(node: ObjectNode, c: Conversion): readonly PlanEntry[] {
  const nullable = getEntry(node, "nullable");
  const isNullable = isTrue(nullable?.value);
  const ref = getEntry(node, "$ref");
  const hasRef = isString(ref?.value);
  // What only repeats the target makes no difference
  const target = hasRef ? c.target(node) : undefined;
  const repeats = (e: Entry) => {
    const there = get(target, e.key);
    return there !== undefined && JSON.stringify(toValue(e.value)) === JSON.stringify(toValue(there));
  };
  const beside = hasRef ? node.entries.find((e) => e.key !== "$ref" && e.key !== "nullable" && !isAbout(e.key) && !repeats(e)) : undefined;
  if (beside !== undefined) c.note(BESIDE_REF, node);
  const has = (key: string) => getEntry(node, key) !== undefined;
  if (nullable !== undefined && isNullable && (hasRef || (!has("type") && ["allOf", "oneOf", "anyOf", "not"].some(has)))) c.note(IGNORED_NULLABLE, node);
  if (nullMembers(node).length > 0) c.note(IGNORED_NULLABLE, node);
  if (!needsWrap(node)) return fields(node, c, node.entries, isNullable);

  const inner = node.entries.filter((e) => !isAbout(e.key) && e.key !== "nullable");
  const only = onlyRef(node);
  const schemaOf = only !== undefined ? c.convert(only) : objectOf(fields(node, c, inner, false));
  let placed = false;
  return node.entries.flatMap((e): PlanEntry[] => {
    if (isAbout(e.key)) return fields(node, c, [e], false);
    if (placed || e.key === "nullable") return [];
    placed = true;
    return [{ key: "anyOf", value: { make: "array", items: [{ value: schemaOf }, { value: made(NULL) }] } }];
  });
}

export const TO_3_1: Conversions = {
  Root: (node, c) => node.entries.map((e) => (e.key === "openapi" ? { key: e.key, value: made("3.1.0"), source: e } : c.entry(e))),
  Schema: schema,
};
