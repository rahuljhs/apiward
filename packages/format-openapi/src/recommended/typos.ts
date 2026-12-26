import { closest, get, isArray, isClearTypo, isObject, isString, type ApiGraph, type Fix, type Node, type Rule, type RuleContext, type Visit } from "@apiward/engine";
import { everyField, SCHEMA_KEYWORDS } from "../rules/schema-valid.ts";
import type { Family } from "../types.ts";
import { recommendedMeta } from "./meta.ts";

/** JSON Schema's formats and those of the OpenAPI Format Registry, with some that are common though not listed. */
const FORMATS = new Set(
  ("date-time date time duration email idn-email hostname idn-hostname ipv4 ipv6 uri uri-reference iri iri-reference uuid uri-template json-pointer relative-json-pointer regex " +
    "int8 int16 int32 int64 uint8 uint16 uint32 uint64 double-int float double decimal decimal128 decimal32 decimal64 byte binary base64url password char commonmark html http-date media-range " +
    "sf-binary sf-boolean sf-decimal sf-integer sf-string sf-token unixtime int float32 float64 unix-time url guid phone currency bytes").split(" "),
);

/** The IANA registry of HTTP authentication schemes. */
const AUTH = new Set("basic bearer concealed digest dpop gnap hoba mutual negotiate oauth privatetoken scram-sha-1 scram-sha-256 vapid".split(" "));

/**
 * Words that the specification lets anyone make up, but that are one slip away from a
 * word with a meaning. Only clear typos: a name that could be meant is left alone.
 */
export function likelyTypo(family: Family): Rule {
  return {
    meta: recommendedMeta(
      "likely-typo",
      "design",
      "warn",
      "The specification allows any word here, so a misspelled one is not an error: tools ignore it without a message, and what it should do doesn't happen.",
    ),
    create: (ctx) => {
      const budget = comparisons();
      reportsTypos.add(ctx.graph);
      return {
        visit: {
          Schema: (schema, visit) => {
            if (!isObject(schema)) return;
            if (family !== "2.0" && family !== "3.0") keywords(ctx, visit, schema); // 2.0 and 3.0 have no unknown keywords: schema-valid reports them
            required(ctx, visit, schema, budget);
            word(ctx, visit, get(schema, "format"), "format", FORMATS, "a known format");
          },
          SecurityScheme: (scheme, visit) => {
            const type = get(scheme, "type");
            if (isString(type) && type.value === "http") word(ctx, visit, get(scheme, "scheme"), "scheme", AUTH, "a registered HTTP authentication scheme");
          },
        },
      };
    },
  };
}

/** The one known word that this is a typo of. */
function meant(written: string, known: readonly string[] | ReadonlySet<string>, real: ReadonlySet<string>, clear = isClearTypo(written, closest(written, known)[0] ?? "", real)): string | undefined {
  const [word, ...more] = closest(written, known);
  // uuid4 is not a typo of uuid, nor int128 of int28
  const sameNumber = word?.replace(/\D/g, "") === written.replace(/\D/g, "");
  return word !== undefined && more.length === 0 && sameNumber && clear ? word : undefined;
}

function keywords(ctx: RuleContext, visit: Visit, schema: Node & { kind: "object" }): void {
  const all = everyField();
  for (const { key } of schema.entries) {
    if (all.has(key) || key.startsWith("x-")) continue;
    const free = [...SCHEMA_KEYWORDS].filter((k) => get(schema, k) === undefined);
    const [near = ""] = closest(key, free);
    const clear = isClearTypo(key, near);
    // `tpye` and `ref` are short, but what else could they be in a schema?
    const word = meant(key, free, all, clear || (key.length >= 3 && isClearTypo(`${key}__`, `${near}__`)));
    if (word === undefined) continue;
    const fixes = (): Fix[] => [{ title: `Rename to "${word}"`, doc: visit.doc, change: { rename: word, at: [...visit.pointer, key] }, safe: clear }];
    ctx.report(visit, { message: `"${key}" has no meaning in a schema; did you mean "${word}"?`, onKey: key, fixes });
  }
}

/** The APIs in which this rule looks for typos: it can be off. */
export const reportsTypos = new WeakSet<ApiGraph>();

/** How many names an API compares with others: a schema can require thousands, and have thousands of other properties. */
export const comparisons = () => ({ left: 500_000 });
type Comparisons = ReturnType<typeof comparisons>;
/** Each schema can compare this many, also when others have used up the rest. */
const LEAST_COMPARISONS = 2000;

/** Names in `required` that are clear typos of a property next to it. */
export function requiredTypos(schema: Node, budget: Comparisons): { readonly found: readonly { readonly index: number; readonly node: Node & { readonly value: string }; readonly word: string }[]; readonly isShort: boolean } {
  const list = get(schema, "required");
  const properties = get(schema, "properties");
  if (!isArray(list) || !isObject(properties)) return { found: [], isShort: false };
  // Mostly there is nothing to compare
  if (list.items.every((n) => !isString(n) || get(properties, n.value) !== undefined)) return { found: [], isShort: false };
  const defined = new Set(properties.entries.map((e) => e.key));
  const listed = new Set(list.items.map((n) => (isString(n) ? n.value : "")));
  const free = [...defined].filter((k) => !listed.has(k));
  let left = Math.max(budget.left, LEAST_COMPARISONS);
  const given = left;
  const found = list.items.flatMap((n, index) => {
    if (!isString(n) || defined.has(n.value) || (left -= free.length) < 0) return [];
    const word = meant(n.value, free, defined);
    return word === undefined ? [] : [{ index, node: n, word }];
  });
  budget.left = Math.max(0, budget.left - given + Math.max(left, 0));
  return { found, isShort: left < 0 };
}

function required(ctx: RuleContext, visit: Visit, schema: Node, budget: Comparisons): void {
  const { found, isShort } = requiredTypos(schema, budget);
  if (isShort) ctx.report(visit, { message: "There are too many names in `required` that no property has to look for typos in all of them", onKey: "required" });
  for (const { index, node, word } of found) {
    const fixes = (): Fix[] => [{ title: `Change to "${word}"`, doc: visit.doc, change: { set: word, at: [...visit.pointer, "required", index] }, decision: true }]; // or the property is what is misspelled
    ctx.report(visit, { message: `"${node.value}" is required, but there is no property with this name; did you mean "${word}"?`, node, path: ["required", index], fixes });
  }
}

function word(ctx: RuleContext, visit: Visit, node: Node | undefined, key: string, known: ReadonlySet<string>, what: string): void {
  if (!isString(node) || known.has(node.value.toLowerCase())) return;
  const found = meant(node.value, known, known);
  if (found === undefined) return;
  const fixes = (): Fix[] => [{ title: `Change to "${found}"`, doc: visit.doc, change: { set: found, at: [...visit.pointer, key] } }];
  ctx.report(visit, { message: `"${node.value}" is not ${what}; did you mean "${found}"?`, node, path: [key], fixes });
}
