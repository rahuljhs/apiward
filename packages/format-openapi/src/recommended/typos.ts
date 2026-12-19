import { closest, get, isArray, isClearTypo, isObject, isString, type Fix, type Node, type Rule, type RuleContext, type Visit } from "@apiward/engine";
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
    create: (ctx) => ({
      visit: {
        Schema: (schema, visit) => {
          if (!isObject(schema)) return;
          if (family !== "2.0" && family !== "3.0") keywords(ctx, visit, schema); // 2.0 and 3.0 have no unknown keywords: schema-valid reports them
          required(ctx, visit, schema);
          word(ctx, visit, get(schema, "format"), "format", FORMATS, "a known format");
        },
        SecurityScheme: (scheme, visit) => {
          const type = get(scheme, "type");
          if (isString(type) && type.value === "http") word(ctx, visit, get(scheme, "scheme"), "scheme", AUTH, "a registered HTTP authentication scheme");
        },
      },
    }),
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

function required(ctx: RuleContext, visit: Visit, schema: Node): void {
  const list = get(schema, "required");
  const properties = get(schema, "properties");
  if (!isArray(list) || !isObject(properties)) return;
  const defined = new Set(properties.entries.map((e) => e.key));
  const listed = new Set(list.items.map((n) => (isString(n) ? n.value : "")));
  list.items.forEach((n, i) => {
    if (!isString(n) || defined.has(n.value)) return;
    const word = meant(n.value, [...defined].filter((k) => !listed.has(k)), defined);
    if (word === undefined) return;
    const fixes = (): Fix[] => [{ title: `Change to "${word}"`, doc: visit.doc, change: { set: word, at: [...visit.pointer, "required", i] }, decision: true }]; // or the property is what is misspelled
    ctx.report(visit, { message: `"${n.value}" is required, but there is no property with this name; did you mean "${word}"?`, node: n, path: ["required", i], fixes });
  });
}

function word(ctx: RuleContext, visit: Visit, node: Node | undefined, key: string, known: ReadonlySet<string>, what: string): void {
  if (!isString(node) || known.has(node.value.toLowerCase())) return;
  const found = meant(node.value, known, known);
  if (found === undefined) return;
  const fixes = (): Fix[] => [{ title: `Change to "${found}"`, doc: visit.doc, change: { set: found, at: [...visit.pointer, key] } }];
  ctx.report(visit, { message: `"${node.value}" is not ${what}; did you mean "${found}"?`, node, path: [key], fixes });
}
