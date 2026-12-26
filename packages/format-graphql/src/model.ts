/**
 * Merged schema model: every file of an API, with `extend` applied. Rules and
 * the diff work on this; each element remembers where it was written.
 */
import { get, isArray, isObject, type ApiGraph, type Document, type Node, type ObjectNode, type PointerSegment } from "@apiward/engine";

export interface Loc {
  readonly doc: Document;
  readonly pointer: readonly PointerSegment[];
  readonly node: Node;
  /** Report on the name (this key of `parent`) rather than the value. */
  readonly key?: string;
  readonly parent?: Node;
}

export interface DirectiveUse {
  readonly name: string;
  readonly loc: Loc;
  readonly args: ReadonlyMap<string, { readonly node: Node; readonly loc: Loc }>;
  /** Where it is used: OBJECT, FIELD_DEFINITION, … */
  readonly location: string;
  /** Where the list that it is in starts: the same for all directives on one element. */
  readonly list: number;
}

export interface InputValue {
  readonly name: string;
  /** Canonical type text, e.g. "[String!]!". */
  readonly type: string;
  readonly typeLoc: Loc;
  readonly default?: Node;
  readonly directives: readonly DirectiveUse[];
  readonly loc: Loc;
  readonly description?: string;
}

export interface Field {
  readonly name: string;
  readonly type: string;
  readonly typeLoc: Loc;
  readonly args: ReadonlyMap<string, InputValue>;
  readonly directives: readonly DirectiveUse[];
  readonly loc: Loc;
  readonly description?: string;
}

export interface EnumValue {
  readonly name: string;
  readonly directives: readonly DirectiveUse[];
  readonly loc: Loc;
}

export type TypeKind = "SCALAR" | "OBJECT" | "INTERFACE" | "UNION" | "ENUM" | "INPUT_OBJECT";

export interface NamedRef {
  readonly name: string;
  readonly loc: Loc;
}

export interface TypeDef {
  readonly name: string;
  readonly kind: TypeKind;
  /** Undefined for built-in scalars. */
  readonly loc?: Loc;
  readonly builtin: boolean;
  readonly interfaces: NamedRef[];
  readonly members: NamedRef[];
  readonly fields: Map<string, Field>;
  readonly inputFields: Map<string, InputValue>;
  readonly values: Map<string, EnumValue>;
  readonly directives: DirectiveUse[];
  readonly description?: string;
}

export interface DirectiveDef {
  readonly name: string;
  readonly loc?: Loc;
  readonly builtin: boolean;
  readonly args: ReadonlyMap<string, InputValue>;
  readonly repeatable: boolean;
  readonly locations: ReadonlySet<string>;
}

/** A structural problem found while merging (duplicates, bad extensions). */
export interface MergeProblem {
  readonly rule: "unique-names" | "extension-targets";
  readonly loc: Loc;
  readonly message: string;
  /** For an extension of a type that isn't defined. */
  readonly unknown?: { readonly name: string; readonly kind: TypeKind };
}

export interface SchemaModel {
  readonly types: ReadonlyMap<string, TypeDef>;
  readonly directives: ReadonlyMap<string, DirectiveDef>;
  /** query/mutation/subscription → type name, explicit or by default names. */
  readonly operations: ReadonlyMap<string, NamedRef | { readonly name: string; readonly loc?: undefined }>;
  /** True when a `schema { }` definition exists. */
  readonly explicitSchema: boolean;
  readonly schemaLocs: readonly Loc[];
  readonly schemaDirectives: readonly DirectiveUse[];
  readonly problems: readonly MergeProblem[];
  /** Every directive, argument and input field as written, including those on duplicates, which the types above leave out. */
  readonly directiveUses: readonly DirectiveUse[];
  readonly inputValues: readonly { readonly value: InputValue; readonly label: string; readonly kind: "argument" | "input field" }[];
  /** Every type reference with the position kind it appears in (for known-types and positions). */
  readonly typeRefs: readonly { readonly type: string; readonly loc: Loc; readonly position: "output" | "input"; readonly owner: string }[];
}

export const BUILTIN_SCALARS = ["Int", "Float", "String", "Boolean", "ID"];

const kindOf: Record<string, TypeKind> = {
  SCALAR: "SCALAR",
  OBJECT: "OBJECT",
  INTERFACE: "INTERFACE",
  UNION: "UNION",
  ENUM: "ENUM",
  INPUT_OBJECT: "INPUT_OBJECT",
};

export const KIND_WORD: Record<TypeKind, string> = {
  SCALAR: "scalar",
  OBJECT: "type",
  INTERFACE: "interface",
  UNION: "union",
  ENUM: "enum",
  INPUT_OBJECT: "input",
};

/** Built-in directives (spec §3.13), as if written in SDL. */
const BUILTIN_DIRECTIVES: { name: string; args: [string, string, unknown?][]; locations: string[] }[] = [
  { name: "skip", args: [["if", "Boolean!"]], locations: ["FIELD", "FRAGMENT_SPREAD", "INLINE_FRAGMENT"] },
  { name: "include", args: [["if", "Boolean!"]], locations: ["FIELD", "FRAGMENT_SPREAD", "INLINE_FRAGMENT"] },
  {
    name: "deprecated",
    args: [["reason", "String", "No longer supported"]],
    locations: ["FIELD_DEFINITION", "ARGUMENT_DEFINITION", "INPUT_FIELD_DEFINITION", "ENUM_VALUE"],
  },
  { name: "specifiedBy", args: [["url", "String!"]], locations: ["SCALAR"] },
  { name: "oneOf", args: [], locations: ["INPUT_OBJECT"] },
];

/** Strip list/non-null wrappers: "[Foo!]!" → "Foo". */
export function namedType(type: string): string {
  return type.replace(/[[\]!]/g, "");
}

export function isNonNull(type: string): boolean {
  return type.endsWith("!");
}

const cache = new WeakMap<ApiGraph, SchemaModel>();

export function schemaModel(graph: ApiGraph): SchemaModel {
  let m = cache.get(graph);
  if (m === undefined) {
    m = build(graph);
    cache.set(graph, m);
  }
  return m;
}

/** Also has the types that are only extended, as in a subgraph of a federation. The rules report those. */
export const modelWithExtended = (graph: ApiGraph): SchemaModel => (schemaModel(graph).problems.some((p) => p.unknown !== undefined) ? build(graph, true) : schemaModel(graph));

function str(node: Node | undefined): string | undefined {
  return node !== undefined && node.kind === "scalar" && typeof node.value === "string" ? node.value : undefined;
}

function build(graph: ApiGraph, extended = false): SchemaModel {
  const docs = graph.roots ?? (graph.entry ? [graph.entry] : []);
  const types = new Map<string, TypeDef>();
  const directives = new Map<string, DirectiveDef>();
  const problems: MergeProblem[] = [];
  const written: Written = { typeRefs: [], directiveUses: [], inputValues: [] };
  const schemaLocs: Loc[] = [];
  const schemaDirectives: DirectiveUse[] = [];
  const operations = new Map<string, NamedRef>();
  const extensionsLater: { doc: Document; node: ObjectNode; index: number }[] = [];
  const schemaExtensions: { doc: Document; node: Node; index: number }[] = [];
  const dup = (loc: Loc, message: string) => problems.push({ rule: "unique-names", loc, message });

  for (const name of BUILTIN_SCALARS) types.set(name, emptyType(name, "SCALAR", undefined, true));

  // Directive definitions first: uses need them only by name, so order doesn't matter.
  for (const doc of docs) {
    const defs = get(doc.root, "directiveDefinitions");
    if (!isObject(defs)) continue;
    for (const e of defs.entries) {
      const loc: Loc = { doc, pointer: ["directiveDefinitions", e.key], node: e.value, key: e.key, parent: defs };
      const args = readInputValues(doc, get(e.value, "args"), [...loc.pointer, "args"], written, `@${e.key}`, "ARGUMENT_DEFINITION", dup, `directive "@${e.key}"`);
      const existing = directives.get(e.key);
      if (existing !== undefined && !existing.builtin) {
        dup(loc, `Directive "@${e.key}" is defined more than once`);
        continue;
      }
      const locs = get(e.value, "locations");
      const repeatable = get(e.value, "repeatable");
      directives.set(e.key, {
        name: e.key,
        loc,
        builtin: false,
        args,
        repeatable: repeatable?.kind === "scalar" && repeatable.value === true,
        locations: new Set(isArray(locs) ? locs.items.map((n) => str(n) ?? "") : []),
      });
    }
  }
  for (const d of BUILTIN_DIRECTIVES) {
    if (directives.has(d.name)) continue;
    const args = new Map<string, InputValue>();
    for (const [name, type] of d.args) {
      args.set(name, { name, type, typeLoc: undefined as unknown as Loc, directives: [], loc: undefined as unknown as Loc });
    }
    directives.set(d.name, { name: d.name, builtin: true, args, repeatable: false, locations: new Set(d.locations) });
  }

  // Type definitions.
  for (const doc of docs) {
    const defs = get(doc.root, "types");
    if (isObject(defs)) {
      for (const e of defs.entries) {
        const kind = kindOf[str(get(e.value, "kind")) ?? ""] as TypeKind;
        const loc: Loc = { doc, pointer: ["types", e.key], node: e.value, key: e.key, parent: defs };
        const existing = types.get(e.key);
        if (existing !== undefined) {
          if (existing.builtin && kind === "SCALAR") {
            // Redefining a built-in scalar in SDL is allowed (and common in generated schemas).
            types.set(e.key, emptyType(e.key, kind, loc, false));
            applyBody(types.get(e.key) as TypeDef, doc, e.value as ObjectNode, loc.pointer, written, dup);
            continue;
          }
          dup(loc, `Type "${e.key}" is defined more than once`);
          applyBody(emptyType(e.key, kind, loc, false), doc, e.value as ObjectNode, loc.pointer, written, dup);
          continue;
        }
        const t = emptyType(e.key, kind, loc, false, str(get(e.value, "description")));
        types.set(e.key, t);
        applyBody(t, doc, e.value as ObjectNode, loc.pointer, written, dup);
      }
    }
    const exts = get(doc.root, "typeExtensions");
    if (isArray(exts)) exts.items.forEach((n, index) => extensionsLater.push({ doc, node: n as ObjectNode, index }));
    const schemas = get(doc.root, "schema");
    if (isArray(schemas)) {
      schemas.items.forEach((n, index) => {
        const loc: Loc = { doc, pointer: ["schema", index], node: n };
        if (schemaLocs.length > 0) dup(loc, "The schema is defined more than once; use `extend schema` to add to it");
        schemaLocs.push(loc);
        applySchema(doc, n, loc.pointer, operations, schemaDirectives, dup, written);
      });
    }
    const sExts = get(doc.root, "schemaExtensions");
    if (isArray(sExts)) sExts.items.forEach((n, index) => schemaExtensions.push({ doc, node: n, index }));
  }

  // Extensions, after every definition is known (they may come first in file order).
  for (const { doc, node, index } of extensionsLater) {
    const name = str(get(node, "name")) ?? "";
    const kind = kindOf[str(get(node, "kind")) ?? ""] as TypeKind;
    const pointer = ["typeExtensions", index];
    const nameNode = get(node, "name") as Node;
    const loc: Loc = { doc, pointer: [...pointer, "name"], node: nameNode };
    if (extended && !types.has(name)) types.set(name, emptyType(name, kind, loc, false));
    const target = types.get(name);
    if (target === undefined || target.kind !== kind || target.builtin) applyBody(emptyType(name, kind, loc, false), doc, node, pointer, written, dup);
    if (target === undefined) {
      problems.push({ rule: "extension-targets", loc, message: `Can't extend ${KIND_WORD[kind]} "${name}": no type with that name is defined`, unknown: { name, kind } });
      continue;
    }
    if (target.kind !== kind) {
      problems.push({
        rule: "extension-targets",
        loc,
        message: `Can't extend "${name}" as ${article(KIND_WORD[kind])}: it is ${article(KIND_WORD[target.kind])}`,
      });
      continue;
    }
    if (target.builtin) {
      problems.push({ rule: "extension-targets", loc, message: `Built-in scalar "${name}" can't be extended` });
      continue;
    }
    applyBody(target, doc, node, pointer, written, dup);
  }
  for (const { doc, node, index } of schemaExtensions) {
    const loc: Loc = { doc, pointer: ["schemaExtensions", index], node };
    if (schemaLocs.length === 0) {
      problems.push({ rule: "extension-targets", loc, message: "`extend schema` needs a `schema { … }` definition to extend" });
    }
    applySchema(doc, node, loc.pointer, operations, schemaDirectives, dup, written);
  }

  // Default root operation type names when there is no schema definition (§3.3.1).
  const ops: Map<string, NamedRef | { name: string }> = new Map(operations);
  if (schemaLocs.length === 0) {
    for (const [op, name] of [["query", "Query"], ["mutation", "Mutation"], ["subscription", "Subscription"]] as const) {
      if (types.has(name)) ops.set(op, { name });
    }
  }

  return {
    types,
    directives,
    operations: ops,
    explicitSchema: schemaLocs.length > 0,
    schemaLocs,
    schemaDirectives,
    problems,
    ...written,
  };
}

function article(word: string): string {
  return /^[aeiou]/.test(word) ? `an ${word}` : `a ${word}`;
}

function emptyType(name: string, kind: TypeKind, loc: Loc | undefined, builtin: boolean, description?: string): TypeDef {
  return {
    name,
    kind,
    ...(loc && { loc }),
    builtin,
    interfaces: [],
    members: [],
    fields: new Map(),
    inputFields: new Map(),
    values: new Map(),
    directives: [],
    ...(description !== undefined && { description }),
  };
}

/** What rules check wherever it is written. */
interface Written {
  readonly typeRefs: SchemaModel["typeRefs"][number][];
  readonly directiveUses: DirectiveUse[];
  readonly inputValues: SchemaModel["inputValues"][number][];
}

type Dup = (loc: Loc, message: string) => void;

const TYPE_LOCATION: Record<TypeKind, string> = {
  SCALAR: "SCALAR",
  OBJECT: "OBJECT",
  INTERFACE: "INTERFACE",
  UNION: "UNION",
  ENUM: "ENUM",
  INPUT_OBJECT: "INPUT_OBJECT",
};

function applyBody(
  t: TypeDef,
  doc: Document,
  node: ObjectNode,
  pointer: readonly PointerSegment[],
  written: Written,
  dup: Dup,
): void {
  t.directives.push(...readDirectives(doc, get(node, "directives"), [...pointer, "directives"], TYPE_LOCATION[t.kind], written));
  const refs = (key: "interfaces" | "members", into: NamedRef[], what: string) => {
    const list = get(node, key);
    if (!isArray(list)) return;
    list.items.forEach((n, i) => {
      const name = str(n) ?? "";
      const loc: Loc = { doc, pointer: [...pointer, key, i], node: n };
      if (into.some((r) => r.name === name)) dup(loc, `${t.name} lists ${what} "${name}" more than once`);
      else into.push({ name, loc });
    });
  };
  refs("interfaces", t.interfaces, "interface");
  refs("members", t.members, "member");

  const fields = get(node, "fields");
  if (isObject(fields)) {
    for (const e of fields.entries) {
      const fp = [...pointer, "fields", e.key];
      const loc: Loc = { doc, pointer: fp, node: e.value, key: e.key, parent: fields };
      const typeNode = get(e.value, "type") as Node;
      const typeLoc: Loc = { doc, pointer: [...fp, "type"], node: typeNode };
      const type = str(typeNode) ?? "";
      written.typeRefs.push({ type, loc: typeLoc, position: "output", owner: `${t.name}.${e.key}` });
      const description = str(get(e.value, "description"));
      const field: Field = {
        name: e.key,
        type,
        typeLoc,
        args: readInputValues(doc, get(e.value, "args"), [...fp, "args"], written, `${t.name}.${e.key}`, "ARGUMENT_DEFINITION", dup, `field "${t.name}.${e.key}"`),
        directives: readDirectives(doc, get(e.value, "directives"), [...fp, "directives"], "FIELD_DEFINITION", written),
        loc,
        ...(description !== undefined && { description }),
      };
      if (t.fields.has(e.key)) dup(loc, `Field "${t.name}.${e.key}" is defined more than once`);
      else t.fields.set(e.key, field);
    }
  }
  const inputFields = get(node, "inputFields");
  if (isObject(inputFields)) {
    const read = readInputValues(doc, inputFields, [...pointer, "inputFields"], written, t.name, "INPUT_FIELD_DEFINITION", dup, `input "${t.name}"`);
    for (const [k, v] of read) {
      if (t.inputFields.has(k)) dup(v.loc, `Input field "${t.name}.${k}" is defined more than once`);
      else t.inputFields.set(k, v);
    }
  }
  const values = get(node, "values");
  if (isObject(values)) {
    for (const e of values.entries) {
      const vp = [...pointer, "values", e.key];
      const loc: Loc = { doc, pointer: vp, node: e.value, key: e.key, parent: values };
      const value: EnumValue = { name: e.key, loc, directives: readDirectives(doc, get(e.value, "directives"), [...vp, "directives"], "ENUM_VALUE", written) };
      if (t.values.has(e.key)) dup(loc, `Enum value "${t.name}.${e.key}" is defined more than once`);
      else t.values.set(e.key, value);
    }
  }
}

function readInputValues(
  doc: Document,
  node: Node | undefined,
  pointer: readonly PointerSegment[],
  written: Written,
  owner: string,
  location: string,
  dup: Dup,
  where: string,
): Map<string, InputValue> {
  const out = new Map<string, InputValue>();
  if (!isObject(node)) return out;
  for (const e of node.entries) {
    const p = [...pointer, e.key];
    const loc: Loc = { doc, pointer: p, node: e.value, key: e.key, parent: node };
    const typeNode = get(e.value, "type") as Node;
    const typeLoc: Loc = { doc, pointer: [...p, "type"], node: typeNode };
    const type = str(typeNode) ?? "";
    written.typeRefs.push({ type, loc: typeLoc, position: "input", owner: `${owner}(${e.key})` });
    const def = get(e.value, "default");
    const description = str(get(e.value, "description"));
    const value: InputValue = {
      name: e.key,
      type,
      typeLoc,
      ...(def !== undefined && { default: def }),
      directives: readDirectives(doc, get(e.value, "directives"), [...p, "directives"], location, written),
      loc,
      ...(description !== undefined && { description }),
    };
    const isField = location === "INPUT_FIELD_DEFINITION";
    written.inputValues.push({ value, label: isField ? `${owner}.${e.key}` : `${owner}(${e.key})`, kind: isField ? "input field" : "argument" });
    if (out.has(e.key)) dup(loc, `"${e.key}" is defined more than once on ${where}`);
    else out.set(e.key, value);
  }
  return out;
}

function readDirectives(doc: Document, node: Node | undefined, pointer: readonly PointerSegment[], location: string, written: Written): DirectiveUse[] {
  if (!isArray(node)) return [];
  const uses = node.items.map((n, i): DirectiveUse => {
    const p = [...pointer, i];
    const args = new Map<string, { node: Node; loc: Loc }>();
    const a = get(n, "args");
    if (isObject(a)) {
      for (const e of a.entries) args.set(e.key, { node: e.value, loc: { doc, pointer: [...p, "args", e.key], node: e.value, key: e.key, parent: a } });
    }
    return { name: str(get(n, "name")) ?? "", loc: { doc, pointer: p, node: n }, args, location, list: node.range.start };
  });
  written.directiveUses.push(...uses);
  return uses;
}

function applySchema(
  doc: Document,
  node: Node,
  pointer: readonly PointerSegment[],
  operations: Map<string, NamedRef>,
  schemaDirectives: DirectiveUse[],
  dup: Dup,
  written: Written,
): void {
  schemaDirectives.push(...readDirectives(doc, get(node, "directives"), [...pointer, "directives"], "SCHEMA", written));
  const ops = get(node, "operationTypes");
  if (!isObject(ops)) return;
  for (const e of ops.entries) {
    const loc: Loc = { doc, pointer: [...pointer, "operationTypes", e.key], node: e.value, key: e.key, parent: ops };
    if (operations.has(e.key)) {
      dup(loc, `The ${e.key} root type is defined more than once`);
      continue;
    }
    operations.set(e.key, { name: str(e.value) ?? "", loc });
  }
}

/** Deprecation reason, if the element has @deprecated. */
export function deprecation(directives: readonly DirectiveUse[]): string | undefined {
  const d = directives.find((x) => x.name === "deprecated");
  if (d === undefined) return undefined;
  return str(d.args.get("reason")?.node) ?? "No longer supported";
}
