import { get, isArray, isString, type ArrayNode, type Document, type Node, type Rule, type Visit, type VisitFn } from "@apiward/engine";
import type { Family } from "../types.ts";
import { hasAny } from "./keys.ts";
import { recommendedMeta } from "./meta.ts";

const LIMITS = [
  { low: "minimum", high: "maximum", types: ["number", "integer"], what: "number" },
  { low: "minLength", high: "maxLength", types: ["string"], what: "text" },
  { low: "minItems", high: "maxItems", types: ["array"], what: "list" },
  { low: "minProperties", high: "maxProperties", types: ["object"], what: "object" },
] as const;

/** Without one of these, a schema can't contradict itself. */
const LIMITING = new Set([...LIMITS.flatMap((l) => [l.low, l.high]), "exclusiveMinimum", "exclusiveMaximum", "enum", "const"]);

/** The types that a schema names; undefined if it allows all, or names one that isn't JSON Schema's, such as `file`. */
function typesOf(schema: Node): readonly string[] | undefined {
  const type = get(schema, "type");
  const names = (isArray(type) ? type.items : [type]).flatMap((t) => (isString(t) ? [t.value] : []));
  return names.length > 0 && names.every((t) => /^(?:null|boolean|object|array|number|integer|string)$/.test(t)) ? names : undefined;
}

const isTrue = (n: Node | undefined) => n?.kind === "scalar" && n.value === true;
const numberOf = (n: Node | undefined) => (n?.kind === "scalar" && typeof n.value === "number" ? n.value : undefined);

/** The limit that counts, and the word that has it. In 3.0, `exclusiveMinimum: true` is about `minimum`; from 3.1 on it is a number of its own. */
function limit(schema: Node, key: "minimum" | "maximum"): { readonly key: string; readonly value: number; readonly open: boolean } | undefined {
  const exclusive = key === "minimum" ? "exclusiveMinimum" : "exclusiveMaximum";
  const [closed, open] = [numberOf(get(schema, key)), numberOf(get(schema, exclusive))];
  if (open !== undefined && (closed === undefined || (key === "minimum" ? open >= closed : open <= closed))) return { key: exclusive, value: open, open: true };
  return closed === undefined ? undefined : { key, value: closed, open: isTrue(get(schema, exclusive)) };
}

function limits(schema: Node, low: string, high: string) {
  if (low === "minimum") return [limit(schema, "minimum"), limit(schema, "maximum")] as const;
  const of = (key: string) => {
    const value = numberOf(get(schema, key));
    return value === undefined ? undefined : { key, value, open: false };
  };
  return [of(low), of(high)] as const;
}

function allows(types: readonly string[], value: Node): boolean {
  if (value.kind !== "scalar") return types.includes(value.kind);
  if (value.value === null) return types.includes("null");
  if (typeof value.value === "number") return types.includes("number") || (types.includes("integer") && Number.isInteger(value.value));
  return types.includes(typeof value.value);
}

interface EnumValues {
  readonly list: ArrayNode;
  /** Undefined if every type is allowed. */
  readonly types: readonly string[] | undefined;
  /** Those that the type refuses. */
  readonly wrong: readonly number[];
}

function enumOf(schema: Node, family: Family): EnumValues | undefined {
  const list = get(schema, "enum");
  if (!isArray(list) || list.items.length === 0) return undefined;
  const named = typesOf(schema);
  // From 3.1 on, `nullable` does nothing
  const nullable = (family === "2.0" && isTrue(get(schema, "x-nullable"))) || ((family === "2.0" || family === "3.0") && isTrue(get(schema, "nullable")));
  const types = named !== undefined && nullable ? [...named, "null"] : named;
  return { list, types, wrong: types === undefined ? [] : list.items.flatMap((v, i) => (allows(types, v) ? [] : [i])) };
}

const shown = (value: Node) => {
  if (value.kind !== "scalar") return value.kind === "array" ? "a list" : "an object";
  const text = JSON.stringify(value.value);
  return text.length > 60 ? `${text.slice(0, 57)}…"` : text;
};
/** The same for the same value. Of numbers that are too large to be exact, as they are written. */
function keyOf(doc: Document, v: Node): string {
  if (v.kind === "array") return `[${v.items.map((i) => keyOf(doc, i)).join()}]`;
  if (v.kind === "object") return `{${v.entries.map((e) => `${JSON.stringify(e.key)}:${keyOf(doc, e.value)}`).join()}}`;
  return typeof v.value === "number" && Math.abs(v.value) > Number.MAX_SAFE_INTEGER ? doc.text.slice(v.range.start, v.range.end) : JSON.stringify(v.value);
}
const andMore = (count: number) => (count === 1 ? "" : ` (and ${count - 1} more)`);
const typeText = (types: readonly string[]) => types.join(" or ");

const visitor = (family: Family, look: VisitFn): Readonly<Record<string, VisitFn>> => (family === "2.0" ? { Schema: look, Parameter: look, Items: look, Header: look } : { Schema: look });

/** Schemas that no value fits. */
export const schemaSatisfiable = (family: Family): Rule => ({
  meta: recommendedMeta("schema-satisfiable", "design", "warn", "No value fits a schema that contradicts itself, so every request with this field is refused, and generated clients and mocks can't make one."),
  create: (ctx) => ({
    visit: visitor(family, (schema: Node, visit: Visit) => {
      if (!hasAny(schema, LIMITING)) return;
      const types = typesOf(schema);
      for (const { low, high, types: about, what } of LIMITS) {
        // About other types they say nothing
        if (types !== undefined && !about.some((t) => types.includes(t))) continue;
        const [from, to] = limits(schema, low, high);
        if (from === undefined || to === undefined || from.value < to.value || (from.value === to.value && !from.open && !to.open)) continue;
        const why = from.value === to.value ? `${from.key} and ${to.key} are both ${from.value}, which is itself not allowed` : `${from.key} (${from.value}) is above ${to.key} (${to.value})`;
        ctx.report(visit, { message: `No ${what} is allowed here: ${why}`, onKey: from.key });
      }
      const found = enumOf(schema, family);
      if (found?.types !== undefined && found.wrong.length === found.list.items.length) ctx.report(visit, { message: `No value is allowed here: enum has none that is ${typeText(found.types)}`, onKey: "enum" });
      const only = get(schema, "const");
      if (family !== "2.0" && family !== "3.0" && types !== undefined && only !== undefined && !allows(types, only)) ctx.report(visit, { message: `No value is allowed here: const isn't ${typeText(types)}`, onKey: "const" });
    }),
  }),
});

/** Single values of an `enum` that do nothing. */
export const enumValuesValid = (family: Family): Rule => ({
  meta: recommendedMeta("enum-values-valid", "design", "info", "A value that the type doesn't allow is refused although the list has it. One that is there twice does no harm by itself, but often another one was meant."),
  create: (ctx) => ({
    visit: visitor(family, (schema: Node, visit: Visit) => {
      const found = enumOf(schema, family);
      if (found === undefined) return;
      const { list, types, wrong } = found;
      const [first] = wrong;
      // If none fits, schema-satisfiable reports that
      if (types !== undefined && first !== undefined && wrong.length < list.items.length) {
        const node = list.items[first] as Node;
        ctx.report(visit, { message: `${shown(node)} is in the enum, but isn't ${typeText(types)}${andMore(wrong.length)}`, node, path: ["enum", first] });
      }
      if (family === "2.0") return; // there it breaks the specification, and schema-valid reports it
      const seen = new Set<string>();
      const twice = list.items.flatMap((v, i) => {
        const key = keyOf(visit.doc, v);
        return seen.size === seen.add(key).size ? [i] : [];
      });
      const [again] = twice;
      if (again === undefined) return;
      const node = list.items[again] as Node;
      ctx.report(visit, { message: `${shown(node)} is in the enum more than once${andMore(twice.length)}`, node, path: ["enum", again] });
    }),
  }),
});
