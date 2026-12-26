/**
 * GraphQL change catalog (FR-FMT-7, FR-FMT-9). The pack finds what changed and
 * in which direction data flows through it; the core classifies by direction.
 *
 *   output: object/interface fields, union members, enums returned by fields
 *   input:  arguments, input fields, enums accepted as input, executable directives
 */
import { INSTEAD } from "./advice.ts";
import { detailsOf, toValue, type ChangeCatalog, type ChangeDirection, type ChangeKind, type ChangeSide, type DiffInput, type RawChange } from "@apiward/engine";
import { deprecation, schemaModel, type DirectiveDef, type DirectiveUse, type InputValue, type Loc, type SchemaModel, type TypeDef } from "../model.ts";
import { namedSubtype } from "../rules/index.ts";
import { isSubtype, parseTypeRef } from "../typeref.ts";

/** The kinds with `details`, and their fields. docs/breaking-changes.md has the same list. */
const DETAILS: Readonly<Record<string, readonly string[]>> = { "default-value-changed": ["default"], "enum-value-added": ["enum"], "enum-value-removed": ["enum"] };

const k = (id: string, classify: ChangeKind["classify"], description: string, why: string): ChangeKind => ({ id, classify, description, why, ...(INSTEAD[id] !== undefined ? { instead: INSTEAD[id] } : {}), ...(DETAILS[id] !== undefined ? { details: DETAILS[id] } : {}) });

export const GRAPHQL_CHANGE_KINDS: readonly ChangeKind[] = [
  k("type-removed", "breaking", "A named type was removed.", "Queries and fragments that mention the type stop validating."),
  k("type-added", "safe", "A named type was added.", "Existing operations are unaffected."),
  k("type-kind-changed", "breaking", "A type changed kind (e.g. object → interface).", "Fragments and inputs written for the old kind no longer validate."),
  k("field-removed", "breaking", "A field was removed from an object or interface.", "Queries selecting the field stop validating."),
  k("field-added", "safe", "A field was added to an object or interface.", "Clients only receive fields they select."),
  k(
    "reference-narrowed",
    { output: "safe", input: "breaking", both: "breaking" },
    "A field, argument or input field type got stricter (e.g. String → String!).",
    "Clients reading it still get values they understand; clients sending it may now be rejected.",
  ),
  k(
    "reference-widened",
    { output: "breaking", input: "safe", both: "breaking" },
    "A field, argument or input field type got looser (e.g. String! → String).",
    "Clients sending it are still accepted; clients reading it may now receive null or unexpected types.",
  ),
  k("reference-changed", "breaking", "A field, argument or input field changed to an incompatible type.", "Both readers and senders see a different type."),
  k("argument-removed", "breaking", "An argument was removed.", "Operations passing the argument stop validating."),
  k("argument-added-required", "breaking", "A required argument (non-null, no default) was added.", "Existing operations don't pass it and fail."),
  k("argument-added-optional", "safe", "An optional argument was added.", "Existing operations keep working."),
  k("input-field-removed", "breaking", "A field was removed from an input object.", "Clients sending the field get validation errors."),
  k("input-field-added-required", "breaking", "A required input field (non-null, no default) was added.", "Existing clients don't send it and fail."),
  k("input-field-added-optional", "safe", "An optional input field was added.", "Existing clients keep working."),
  k("default-value-changed", "risky", "The default value of an argument or input field changed.", "Clients that omit it silently get different behaviour."),
  k(
    "enum-value-added",
    { output: "risky", input: "safe", both: "risky", none: "safe" },
    "An enum value was added.",
    "Clients reading the enum may not handle the new value (exhaustive switches).",
  ),
  k(
    "enum-value-removed",
    { output: "safe", input: "breaking", both: "breaking", none: "safe" },
    "An enum value was removed.",
    "Clients sending the value get validation errors; clients reading it just never see it.",
  ),
  k("union-member-added", { output: "risky", both: "risky" }, "A member type was added to a union.", "Clients may not handle the new type in their fragments."),
  k("union-member-removed", "breaking", "A member type was removed from a union.", "Fragments on that member inside the union stop validating."),
  k("interface-added", "safe", "A type now implements another interface.", "Existing operations are unaffected."),
  k("interface-removed", "breaking", "A type no longer implements an interface.", "Fragments spreading the interface on this type stop validating."),
  k("root-type-changed", "breaking", "A root operation type changed.", "Every operation of that kind now starts from a different type."),
  k("directive-removed", { input: "breaking", none: "safe" }, "A directive was removed.", "Operations using an executable directive stop validating; type-system directives don't affect clients."),
  k("directive-location-removed", { input: "breaking", none: "safe" }, "A directive can no longer be used at a location.", "Operations using it there stop validating."),
  k("directive-argument-added-required", { input: "breaking", none: "safe" }, "A directive got a required argument.", "Operations using the directive don't pass it."),
  k("directive-argument-removed", { input: "breaking", none: "safe" }, "A directive argument was removed.", "Operations passing it stop validating."),
  k("directive-repeatable-removed", { input: "breaking", none: "safe" }, "A directive can no longer be repeated at one place.", "Operations that use it twice in one place stop validating."),
  k("input-one-of-added", "breaking", "An input object became `@oneOf`.", "Clients that send several of its fields, or none, get validation errors."),
  k("input-one-of-removed", "safe", "An input object is no longer `@oneOf`.", "Sending exactly one field is still accepted."),
  k("deprecation-added", "safe", "Something was marked @deprecated.", "Deprecation is a signal, not a change in behaviour."),
  k("deprecation-removed", "safe", "A @deprecated marker was removed.", "Deprecation is a signal, not a change in behaviour."),
];

const EXECUTABLE_LOCATIONS = new Set([
  "QUERY",
  "MUTATION",
  "SUBSCRIPTION",
  "FIELD",
  "FRAGMENT_DEFINITION",
  "FRAGMENT_SPREAD",
  "INLINE_FRAGMENT",
  "VARIABLE_DEFINITION",
]);

const side = (loc: Loc | undefined): ChangeSide | undefined => (loc === undefined ? undefined : { doc: loc.doc, pointer: loc.pointer, node: loc.node });

function printValue(node: InputValue["default"]): string | undefined {
  if (node === undefined) return undefined;
  if (node.kind === "scalar") return node.style === "plain" ? String(node.value) : JSON.stringify(node.value);
  if (node.kind === "array") return `[${node.items.map(printValue).join(", ")}]`;
  return `{${node.entries.map((e) => `${e.key}: ${printValue(e.value)}`).join(", ")}}`;
}

/** Where values of each enum flow, from how fields and arguments use it. */
function enumDirections(m: SchemaModel): Map<string, ChangeDirection> {
  const out = new Map<string, Set<"input" | "output">>();
  for (const r of m.typeRefs) {
    const name = r.type.replace(/[[\]!]/g, "");
    if (m.types.get(name)?.kind !== "ENUM") continue;
    let s = out.get(name);
    if (s === undefined) out.set(name, (s = new Set()));
    s.add(r.position);
  }
  const dirs = new Map<string, ChangeDirection>();
  for (const [name, s] of out) dirs.set(name, s.size === 2 ? "both" : ([...s][0] as ChangeDirection));
  return dirs;
}

function diff(input: DiffInput): RawChange[] {
  const a = schemaModel(input.before);
  const b = schemaModel(input.after);
  const changes: RawChange[] = [];
  const add = (kind: string, direction: ChangeDirection, subject: string, message: string, before?: Loc, after?: Loc, details: Pick<RawChange, "details"> = {}) => {
    const bs = side(before);
    const as = side(after);
    changes.push({ kind, direction, subject, message, ...(bs && { before: bs }), ...(as && { after: as }), ...details });
  };
  const subtypeAfter = namedSubtype(b);
  const enumDirsA = enumDirections(a);
  const enumDirsB = enumDirections(b);

  const compareRef = (subject: string, direction: ChangeDirection, oldType: string, newType: string, before: Loc, after: Loc) => {
    if (oldType === newType) return;
    const o = parseTypeRef(oldType);
    const n = parseTypeRef(newType);
    const narrowed = isSubtype(n, o, subtypeAfter);
    const widened = isSubtype(o, n, subtypeAfter);
    const kind = narrowed ? "reference-narrowed" : widened ? "reference-widened" : "reference-changed";
    add(kind, direction, subject, `${subject} changed type from ${oldType} to ${newType}`, before, after);
  };

  const compareDeprecation = (subject: string, before: { readonly directives: readonly DirectiveUse[]; readonly loc: Loc }, after: { readonly directives: readonly DirectiveUse[]; readonly loc: Loc }) => {
    const was = deprecation(before.directives);
    const now = deprecation(after.directives);
    if (was === undefined && now !== undefined) add("deprecation-added", "none", subject, `${subject} was deprecated: ${now}`, before.loc, after.loc);
    if (was !== undefined && now === undefined) add("deprecation-removed", "none", subject, `${subject} is no longer deprecated`, before.loc, after.loc);
  };

  const compareInputValue = (subject: string, o: InputValue, n: InputValue) => {
    compareRef(subject, "input", o.type, n.type, o.typeLoc, n.typeLoc);
    const od = printValue(o.default);
    const nd = printValue(n.default);
    if (od === nd) return;
    const values = () => detailsOf("default", o.default && toValue(o.default), n.default && toValue(n.default));
    if (od !== undefined && nd !== undefined) add("default-value-changed", "input", subject, `Default of ${subject} changed from ${od} to ${nd}`, o.loc, n.loc, values());
    else if (od !== undefined) {
      if (n.type.endsWith("!")) add("reference-narrowed", "input", subject, `${subject} lost its default and is now required`, o.loc, n.loc);
      else add("default-value-changed", "input", subject, `${subject} lost its default (${od})`, o.loc, n.loc, values());
    } else if (o.type.endsWith("!")) add("reference-widened", "input", subject, `${subject} now has a default (${nd}) and is no longer required`, o.loc, n.loc);
    else add("default-value-changed", "input", subject, `${subject} now has a default (${nd})`, o.loc, n.loc, values());
  };

  const compareInputValues = (
    owner: string,
    olds: ReadonlyMap<string, InputValue>,
    news: ReadonlyMap<string, InputValue>,
    what: "argument" | "input-field",
    ownerLocBefore: Loc | undefined,
    ownerLocAfter: Loc | undefined,
  ) => {
    const label = (n: string) => (what === "argument" ? `${owner}(${n})` : `${owner}.${n}`);
    const noun = what === "argument" ? "Argument" : "Input field";
    for (const [name, o] of olds) {
      const n = news.get(name);
      if (n === undefined) {
        add(`${what}-removed`, "input", label(name), `${noun} ${label(name)} was removed`, o.loc, ownerLocAfter);
        continue;
      }
      compareInputValue(label(name), o, n);
      compareDeprecation(label(name), o, n);
    }
    for (const [name, n] of news) {
      if (olds.has(name)) continue;
      const required = n.type.endsWith("!") && n.default === undefined;
      add(
        `${what}-added-${required ? "required" : "optional"}`,
        "input",
        label(name),
        `${required ? "Required" : "Optional"} ${noun.toLowerCase()} ${label(name)}: ${n.type} was added`,
        ownerLocBefore,
        n.loc,
      );
    }
  };

  // Types
  for (const [name, o] of a.types) {
    if (o.builtin) continue;
    const n = b.types.get(name);
    if (n === undefined || n.builtin) {
      add("type-removed", "both", name, `Type ${name} was removed`, o.loc, undefined);
      continue;
    }
    if (o.kind !== n.kind) {
      add("type-kind-changed", "both", name, `${name} changed from ${o.kind.toLowerCase()} to ${n.kind.toLowerCase()}`, o.loc, n.loc);
      continue;
    }
    // Object / interface fields (output)
    for (const [fname, of] of o.fields) {
      const nf = n.fields.get(fname);
      const subject = `${name}.${fname}`;
      if (nf === undefined) {
        add("field-removed", "output", subject, `Field ${subject} was removed`, of.loc, n.loc);
        continue;
      }
      compareRef(subject, "output", of.type, nf.type, of.typeLoc, nf.typeLoc);
      compareInputValues(subject, of.args, nf.args, "argument", of.loc, nf.loc);
      compareDeprecation(subject, of, nf);
    }
    for (const [fname, nf] of n.fields) {
      if (!o.fields.has(fname)) add("field-added", "output", `${name}.${fname}`, `Field ${name}.${fname}: ${nf.type} was added`, o.loc, nf.loc);
    }
    // Input fields
    const oneOf = (t: TypeDef) => t.kind === "INPUT_OBJECT" && t.directives.some((d) => d.name === "oneOf");
    if (!oneOf(o) && oneOf(n)) add("input-one-of-added", "input", name, `${name} became @oneOf: clients must now send exactly one of its fields`, o.loc, n.loc);
    if (oneOf(o) && !oneOf(n)) add("input-one-of-removed", "input", name, `${name} is no longer @oneOf`, o.loc, n.loc);
    compareInputValues(name, o.inputFields, n.inputFields, "input-field", o.loc, n.loc);
    // Enum values
    const dir = enumDirsB.get(name) ?? enumDirsA.get(name) ?? "none";
    for (const [v, ov] of o.values) {
      const nv = n.values.get(v);
      if (nv === undefined) add("enum-value-removed", dir, `${name}.${v}`, `Enum value ${name}.${v} was removed`, ov.loc, n.loc, detailsOf("enum", v, undefined));
      else compareDeprecation(`${name}.${v}`, ov, nv);
    }
    for (const [v, nv] of n.values) {
      if (!o.values.has(v)) add("enum-value-added", dir, `${name}.${v}`, `Enum value ${name}.${v} was added`, o.loc, nv.loc, detailsOf("enum", undefined, v));
    }
    // Union members, interfaces
    for (const m of o.members) {
      if (!n.members.some((x) => x.name === m.name)) add("union-member-removed", "output", `${name}|${m.name}`, `${m.name} was removed from union ${name}`, m.loc, n.loc);
    }
    for (const m of n.members) {
      if (!o.members.some((x) => x.name === m.name)) add("union-member-added", "output", `${name}|${m.name}`, `${m.name} was added to union ${name}`, o.loc, m.loc);
    }
    for (const i of o.interfaces) {
      if (!n.interfaces.some((x) => x.name === i.name)) add("interface-removed", "output", `${name}&${i.name}`, `${name} no longer implements ${i.name}`, i.loc, n.loc);
    }
    for (const i of n.interfaces) {
      if (!o.interfaces.some((x) => x.name === i.name)) add("interface-added", "output", `${name}&${i.name}`, `${name} now implements ${i.name}`, o.loc, i.loc);
    }
  }
  for (const [name, n] of b.types) {
    if (!n.builtin && (!a.types.has(name) || a.types.get(name)?.builtin)) add("type-added", "none", name, `Type ${name} (${n.kind.toLowerCase()}) was added`, undefined, n.loc);
  }

  // Root operation types
  for (const op of ["query", "mutation", "subscription"]) {
    const o = a.operations.get(op)?.name;
    const n = b.operations.get(op)?.name;
    if (o !== undefined && o !== n) {
      add("root-type-changed", "both", `schema.${op}`, n === undefined ? `The ${op} root type (${o}) was removed` : `The ${op} root type changed from ${o} to ${n}`, a.operations.get(op)?.loc, b.operations.get(op)?.loc);
    }
  }

  // Directives
  const directiveDirection = (d: DirectiveDef): ChangeDirection => ([...d.locations].some((l) => EXECUTABLE_LOCATIONS.has(l)) ? "input" : "none");
  for (const [name, o] of a.directives) {
    if (o.builtin) continue;
    const n = b.directives.get(name);
    const dir = directiveDirection(o);
    if (n === undefined || n.builtin) {
      add("directive-removed", dir, `@${name}`, `Directive @${name} was removed`, o.loc, undefined);
      continue;
    }
    for (const l of o.locations) {
      if (!n.locations.has(l)) add("directive-location-removed", EXECUTABLE_LOCATIONS.has(l) ? "input" : "none", `@${name}:${l}`, `@${name} can no longer be used on ${l}`, o.loc, n.loc);
    }
    if (o.repeatable && !n.repeatable) add("directive-repeatable-removed", dir, `@${name}`, `@${name} can no longer be repeated`, o.loc, n.loc);
    for (const [arg, oa] of o.args) {
      const na = n.args.get(arg);
      if (na !== undefined) {
        if (dir === "input") compareInputValue(`@${name}(${arg})`, oa, na); // others are only used in the schema itself
      } else add("directive-argument-removed", dir, `@${name}(${arg})`, `Argument ${arg} of @${name} was removed`, oa.loc, n.loc);
    }
    for (const [arg, na] of n.args) {
      if (!o.args.has(arg) && na.type.endsWith("!") && na.default === undefined) {
        add("directive-argument-added-required", dir, `@${name}(${arg})`, `@${name} now requires argument ${arg}: ${na.type}`, o.loc, na.loc);
      }
    }
  }

  return changes;
}

export const graphqlDiff: ChangeCatalog = { kinds: GRAPHQL_CHANGE_KINDS, diff };
