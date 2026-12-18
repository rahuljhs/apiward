import { closest, get, getEntry, type Fix, type Node, type Rule } from "@apiward/engine";
import { isNonNull, KIND_WORD, namedType, schemaModel as schemaModelOf, type DirectiveUse, type Field, type InputValue, type Loc, type SchemaModel, type TypeDef, type TypeKind } from "../model.ts";
import { isSubtype, parseTypeRef } from "../typeref.ts";
import { addArgument, addField, makeOptional, renames, replace } from "./fixes.ts";
import { meta, schemaRule, type Report } from "./meta.ts";
import { defaultValueCycle, valueProblems, type ValueProblem } from "./values.ts";

const OUTPUT_KINDS = new Set<TypeKind>(["SCALAR", "OBJECT", "INTERFACE", "UNION", "ENUM"]);
const INPUT_KINDS = new Set<TypeKind>(["SCALAR", "ENUM", "INPUT_OBJECT"]);

const named = (m: SchemaModel, kinds: Iterable<TypeKind>): string[] => {
  const wanted = new Set(kinds);
  return [...m.types.values()].filter((t) => wanted.has(t.kind)).map((t) => t.name);
};

/** A field that is there under a name like the one an interface asks for. */
function misspelled(t: TypeDef, iface: TypeDef, want: Field): Fix[] {
  const [name, ...more] = closest(want.name, [...t.fields.keys()].filter((k) => !iface.fields.has(k)));
  const have = name === undefined || more.length > 0 ? undefined : t.fields.get(name);
  const key = have?.loc.parent?.kind === "object" ? getEntry(have.loc.parent, have.name)?.keyRange : undefined;
  return have && key ? [replace(`Rename "${have.name}" to "${want.name}"`, have.loc, key.start, key.end, want.name)] : [];
}

/** `value` is the whole value that the problem is in. */
function valueFixes(p: ValueProblem, loc: Loc, value: Node): Fix[] {
  const { start, end } = p.node.range;
  if (p.instead !== undefined) return [replace(`Change to ${p.instead}`, loc, start, end, p.instead, { safe: true })];
  if (p.known === undefined) return [];
  // An unknown field of an input object: the problem is on its value, the name before it
  const parent = p.path.slice(0, -1).reduce<Node | undefined>((n, seg) => (n?.kind === "array" ? n.items[seg as number] : n && get(n, String(seg))), value);
  const isField = parent?.kind === "object" && p.path.at(-1) === p.known.name && getEntry(parent, p.known.name)?.value === p.node;
  const names = isField ? [...p.known.names].filter((k) => getEntry(parent, k) === undefined) : p.known.names;
  return renames(p.known.name, names, isField ? { ...loc, key: p.known.name, parent } : loc);
}

const isRequired = (v: InputValue) => isNonNull(v.type) && v.default === undefined;
const userTypes = (m: SchemaModel) => [...m.types.values()].filter((t) => !t.builtin && t.loc !== undefined);

/** Every directive use in the schema. */
function allDirectiveUses(m: SchemaModel): DirectiveUse[] {
  const uses: DirectiveUse[] = [...m.schemaDirectives];
  for (const t of userTypes(m)) {
    uses.push(...t.directives);
    for (const f of t.fields.values()) {
      uses.push(...f.directives);
      for (const a of f.args.values()) uses.push(...a.directives);
    }
    for (const f of t.inputFields.values()) uses.push(...f.directives);
    for (const v of t.values.values()) uses.push(...v.directives);
  }
  for (const d of m.directives.values()) for (const a of d.args.values()) uses.push(...a.directives);
  return uses;
}

/** Every argument and input field, with a label for messages. */
function allInputValues(m: SchemaModel): { value: InputValue; label: string; kind: "argument" | "input field" }[] {
  const out: { value: InputValue; label: string; kind: "argument" | "input field" }[] = [];
  for (const t of userTypes(m)) {
    for (const f of t.fields.values()) for (const a of f.args.values()) out.push({ value: a, label: `${t.name}.${f.name}(${a.name})`, kind: "argument" });
    for (const f of t.inputFields.values()) out.push({ value: f, label: `${t.name}.${f.name}`, kind: "input field" });
  }
  for (const d of m.directives.values()) {
    if (d.builtin) continue;
    for (const a of d.args.values()) out.push({ value: a, label: `@${d.name}(${a.name})`, kind: "argument" });
  }
  return out;
}

const uniqueNames = schemaRule(
  meta("unique-names", "sec-Schema", "Every type, field, argument, enum value and directive needs a unique name; with duplicates, tools silently keep one and drop the other."),
  (m, report) => {
    for (const p of m.problems) if (p.rule === "unique-names") report(p.loc, p.message);
  },
);

const extensionTargets = schemaRule(
  meta("extension-targets", "sec-Type-Extensions", "An `extend` must add to an existing definition of the same kind; otherwise the additions are lost."),
  (m, report) => {
    for (const p of m.problems) if (p.rule === "extension-targets") report(p.loc, p.message, () => (p.unknown ? renames(p.unknown.name, named(m, [p.unknown.kind]), p.loc) : []));
  },
);

const reservedNames = schemaRule(
  meta("reserved-names", "sec-Names.Reserved-Names", "Names starting with \"__\" are reserved for GraphQL introspection."),
  (m, report) => {
    const check = (name: string, loc: Loc | undefined, what: string) => {
      if (loc !== undefined && name.startsWith("__")) report(loc, `${what} "${name}" starts with "__", which is reserved for introspection`);
    };
    for (const t of userTypes(m)) {
      check(t.name, t.loc, "Type");
      for (const f of t.fields.values()) {
        check(f.name, f.loc, "Field");
        for (const a of f.args.values()) check(a.name, a.loc, "Argument");
      }
      for (const f of t.inputFields.values()) check(f.name, f.loc, "Input field");
      for (const v of t.values.values()) check(v.name, v.loc, "Enum value");
    }
    for (const d of m.directives.values()) {
      check(d.name, d.loc, "Directive");
      if (!d.builtin) for (const a of d.args.values()) check(a.name, a.loc, "Argument");
    }
  },
);

const knownTypes = schemaRule(
  meta("known-types", "sec-Schema", "A type that is referenced but never defined makes the schema impossible to build."),
  (m, report) => {
    const unknown = (name: string) => !m.types.has(name);
    for (const r of m.typeRefs) {
      const name = namedType(r.type);
      if (unknown(name)) report(r.loc, `Unknown type "${name}" (used by ${r.owner})`, () => renames(name, named(m, r.position === "input" ? INPUT_KINDS : OUTPUT_KINDS), r.loc));
    }
    for (const t of userTypes(m)) {
      for (const i of t.interfaces) if (unknown(i.name)) report(i.loc, `${t.name} implements unknown interface "${i.name}"`, () => renames(i.name, named(m, ["INTERFACE"]), i.loc));
      for (const u of t.members) if (unknown(u.name)) report(u.loc, `Union ${t.name} includes unknown type "${u.name}"`, () => renames(u.name, named(m, ["OBJECT"]), u.loc));
    }
    for (const [op, ref] of m.operations) {
      if (ref.loc !== undefined && unknown(ref.name)) {
        const { loc } = ref;
        report(loc, `The ${op} root type "${ref.name}" is not defined`, () => renames(ref.name, named(m, ["OBJECT"]), loc));
      }
    }
  },
);

const typePositions = schemaRule(
  meta("type-positions", "sec-Input-and-Output-Types", "Fields return output types; arguments and input fields accept input types. Mixing them up makes the schema invalid."),
  (m, report) => {
    for (const r of m.typeRefs) {
      const t = m.types.get(namedType(r.type));
      if (t === undefined) continue;
      if (r.position === "output" && !OUTPUT_KINDS.has(t.kind)) {
        report(r.loc, `${r.owner} returns input type "${t.name}"; fields can only return output types (types, interfaces, unions, enums, scalars)`);
      } else if (r.position === "input" && !INPUT_KINDS.has(t.kind)) {
        report(r.loc, `${r.owner} uses ${KIND_WORD[t.kind] === "type" ? "object" : KIND_WORD[t.kind]} type "${t.name}"; arguments and input fields can only use input types, enums and scalars`);
      }
    }
  },
);

const rootOperationTypes: Rule = {
  meta: meta("root-operation-types", "sec-Root-Operation-Types", "Every schema needs a query root object type; root types must be distinct object types."),
  create: (ctx) => ({
    visit: {},
    end: () => {
      const m = schemaModelOf(ctx.graph);
      const entry = ctx.graph.entry;
      if (entry === undefined) return;
      const query = m.operations.get("query");
      if (query === undefined) {
        const at = m.schemaLocs[0];
        const message = m.explicitSchema
          ? "The schema has no query root type; add `query: <Type>`"
          : 'The schema has no query root type: define a type named "Query" or a `schema { query: … }` definition';
        if (at !== undefined) ctx.reportAt(at.doc, at.pointer, at.node, message);
        else ctx.reportAt(entry, [], entry.root, message);
      }
      const seen = new Map<string, string>();
      for (const [op, ref] of m.operations) {
        const t = m.types.get(ref.name);
        if (ref.loc === undefined) continue;
        if (t !== undefined && t.kind !== "OBJECT") {
          ctx.reportAt(ref.loc.doc, ref.loc.pointer, ref.loc.node, `The ${op} root type "${ref.name}" must be an object type, not ${KIND_WORD[t.kind]}`);
        }
        const other = seen.get(ref.name);
        if (other !== undefined) {
          ctx.reportAt(ref.loc.doc, ref.loc.pointer, ref.loc.node, `The ${op} and ${other} root types must be different types (both are "${ref.name}")`);
        }
        seen.set(ref.name, op);
      }
    },
  }),
};

const typeHasMembers = schemaRule(
  meta("type-has-members", "sec-Objects.Type-Validation", "Objects, interfaces and input objects need at least one field, enums at least one value and unions at least one member."),
  (m, report) => {
    for (const t of userTypes(m)) {
      const loc = t.loc as Loc;
      if ((t.kind === "OBJECT" || t.kind === "INTERFACE") && t.fields.size === 0) report(loc, `${KIND_WORD[t.kind]} ${t.name} has no fields`);
      if (t.kind === "INPUT_OBJECT" && t.inputFields.size === 0) report(loc, `input ${t.name} has no fields`);
      if (t.kind === "ENUM" && t.values.size === 0) report(loc, `enum ${t.name} has no values`);
      if (t.kind === "UNION" && t.members.length === 0) report(loc, `union ${t.name} has no member types`);
    }
  },
);

const unionMembers = schemaRule(
  meta("union-members", "sec-Unions.Type-Validation", "Union members must be object types; interfaces, scalars and other unions can't be members."),
  (m, report) => {
    for (const t of userTypes(m)) {
      for (const u of t.members) {
        const member = m.types.get(u.name);
        if (member !== undefined && member.kind !== "OBJECT") {
          report(u.loc, `Union ${t.name} can only include object types; "${u.name}" is ${KIND_WORD[member.kind] === "type" ? "an object" : `a ${KIND_WORD[member.kind]}`}`);
        }
      }
    }
  },
);

/** Does `sub` (object/interface) declare `sup` as an interface, or is it a member of union `sup`? */
export function namedSubtype(m: SchemaModel) {
  return (sub: string, sup: string): boolean => {
    const s = m.types.get(sup);
    if (s === undefined) return false;
    if (s.kind === "UNION") return s.members.some((x) => x.name === sub);
    if (s.kind === "INTERFACE") return (m.types.get(sub)?.interfaces ?? []).some((x) => x.name === sup);
    return false;
  };
}

const interfaceImplementation = schemaRule(
  meta(
    "interface-implementation",
    "sec-Interfaces.Type-Validation",
    "A type that implements an interface must provide every interface field with a compatible type and the same arguments; otherwise queries written against the interface fail.",
  ),
  (m, report) => {
    const subtype = namedSubtype(m);
    for (const t of userTypes(m)) {
      if (t.kind !== "OBJECT" && t.kind !== "INTERFACE") continue;
      const declared = new Set(t.interfaces.map((i) => i.name));
      for (const ref of t.interfaces) {
        const iface = m.types.get(ref.name);
        if (iface === undefined) continue; // known-types reports it
        if (iface.kind !== "INTERFACE") {
          report(ref.loc, `${t.name} can only implement interfaces; "${ref.name}" is ${KIND_WORD[iface.kind] === "type" ? "an object type" : `a ${KIND_WORD[iface.kind]}`}`);
          continue;
        }
        if (iface.name === t.name) {
          report(ref.loc, `Interface ${t.name} can't implement itself`);
          continue;
        }
        for (const transitive of iface.interfaces) {
          if (!declared.has(transitive.name) && transitive.name !== t.name) {
            report(ref.loc, `${t.name} implements ${iface.name}, so it must also list "${transitive.name}" (which ${iface.name} implements)`, () => [replace(`Add "${transitive.name}"`, ref.loc, ref.loc.node.range.end, ref.loc.node.range.end, ` & ${transitive.name}`)]);
          }
        }
        checkFields(t, iface, subtype, report);
      }
    }
  },
);

function checkFields(t: TypeDef, iface: TypeDef, subtype: (a: string, b: string) => boolean, report: Report): void {
  const where = t.interfaces.find((i) => i.name === iface.name)?.loc as Loc;
  for (const want of iface.fields.values()) {
    const have = t.fields.get(want.name);
    if (have === undefined) {
      report(where, `${t.name} implements ${iface.name} but has no field "${want.name}: ${want.type}"`, () => [...misspelled(t, iface, want), ...addField(t, want)]);
      continue;
    }
    if (!isSubtype(parseTypeRef(have.type), parseTypeRef(want.type), subtype)) {
      report(have.typeLoc, `${t.name}.${have.name} has type ${have.type}, which doesn't satisfy ${iface.name}.${want.name}: ${want.type}`);
    }
    for (const arg of want.args.values()) {
      const a = have.args.get(arg.name);
      if (a === undefined) report(have.loc, `${t.name}.${have.name} must accept argument "${arg.name}: ${arg.type}" from ${iface.name}.${want.name}`, () => addArgument(have, arg));
      else if (a.type !== arg.type) report(a.typeLoc, `${t.name}.${have.name}(${a.name}) has type ${a.type}, but ${iface.name}.${want.name}(${arg.name}) has ${arg.type}; argument types must match exactly`);
    }
    for (const a of have.args.values()) {
      if (!want.args.has(a.name) && isRequired(a)) {
        report(a.loc, `${t.name}.${have.name}(${a.name}) is required, but ${iface.name}.${want.name} doesn't have it; extra arguments on an implementing field must be optional`);
      }
    }
  }
}

const directivesValid = schemaRule(
  meta("directives-valid", "sec-Type-System.Directives", "Directives must be defined, used only where their definition allows, at most once unless repeatable, and with their required arguments."),
  (m, report) => {
    for (const use of allDirectiveUses(m)) {
      const def = m.directives.get(use.name);
      if (def === undefined) {
        report(use.loc, `Unknown directive "@${use.name}"`, () => renames(use.name, [...m.directives.values()].filter((d) => d.locations.has(use.location)).map((d) => d.name), use.loc, "@"));
        continue;
      }
      if (!def.locations.has(use.location)) {
        report(use.loc, `@${use.name} can't be used on ${use.location} (allowed: ${[...def.locations].join(", ")})`);
      }
      for (const [name, arg] of use.args) {
        const argDef = def.args.get(name);
        if (argDef === undefined) {
          report(arg.loc, `@${use.name} has no argument "${name}"`, () => renames(name, [...def.args.keys()].filter((k) => !use.args.has(k)), arg.loc));
          continue;
        }
        for (const p of valueProblems(m, argDef.type, arg.node, arg.loc.doc)) {
          const loc: Loc = { doc: arg.loc.doc, pointer: [...arg.loc.pointer, ...p.path], node: p.node };
          report(loc, `@${use.name}(${name}:) ${p.message}`, () => valueFixes(p, loc, arg.node));
        }
      }
      for (const a of def.args.values()) {
        if (isRequired(a) && !use.args.has(a.name)) report(use.loc, `@${use.name} needs argument "${a.name}: ${a.type}"`);
      }
    }
    // Uniqueness per location: group by the element the directives are on.
    const groups = new Map<string, DirectiveUse[]>();
    for (const use of allDirectiveUses(m)) {
      const k = `${use.loc.doc.uri}#${use.loc.pointer.slice(0, -2).join("/")}`;
      let g = groups.get(k);
      if (g === undefined) groups.set(k, (g = []));
      g.push(use);
    }
    for (const uses of groups.values()) {
      const seen = new Set<string>();
      for (const use of uses) {
        const def = m.directives.get(use.name);
        if (def === undefined || def.repeatable) continue;
        if (seen.has(use.name)) report(use.loc, `@${use.name} is used more than once here; it isn't repeatable`);
        seen.add(use.name);
      }
    }
  },
);

const defaultValuesValid = schemaRule(
  meta(
    "default-values-valid",
    "sec-Objects.Type-Validation",
    "A default value must be valid for its type (the spec's input coercion rules); otherwise every request that relies on the default fails, or servers disagree on what it means.",
  ),
  (m, report) => {
    for (const { value, label, kind } of allInputValues(m)) {
      if (value.default === undefined) continue;
      for (const p of valueProblems(m, value.type, value.default, value.loc.doc)) {
        const loc: Loc = { doc: value.loc.doc, pointer: [...value.loc.pointer, "default", ...p.path], node: p.node };
        report(loc, `Default value of ${kind} ${label}: ${p.message}`, () => valueFixes(p, loc, value.default as Node));
      }
    }
  },
);

const deprecatedRequired = schemaRule(
  meta("deprecated-required", "sec--deprecated", "A required argument or input field can't be deprecated: clients have no way to stop sending it."),
  (m, report) => {
    for (const { value, label, kind } of allInputValues(m)) {
      if (!isRequired(value)) continue;
      const d = value.directives.find((x) => x.name === "deprecated");
      if (d !== undefined) report(d.loc, `Required ${kind} ${label} can't be deprecated; make it optional or give it a default first`, () => makeOptional(value, { decision: true }));
    }
  },
);

const inputObjects = schemaRule(
  meta(
    "input-objects-valid",
    "sec-Input-Objects.Type-Validation",
    "Input objects can't require themselves through a chain of non-null fields or of default values (no finite value could exist), and @oneOf inputs need nullable fields without defaults.",
  ),
  (m, report) => {
    const reported = new Set<string>();
    for (const t of userTypes(m)) {
      if (t.kind !== "INPUT_OBJECT") continue;
      // Cycles through non-null, non-list fields.
      const path: string[] = [];
      const visit = (name: string, seen: Set<string>): string[] | undefined => {
        const cur = m.types.get(name);
        if (cur === undefined || cur.kind !== "INPUT_OBJECT") return undefined;
        for (const f of cur.inputFields.values()) {
          if (!/^[A-Za-z_][A-Za-z0-9_]*!$/.test(f.type)) continue;
          const next = f.type.slice(0, -1);
          path.push(`${name}.${f.name}`);
          if (next === t.name) return [...path];
          if (!seen.has(next)) {
            seen.add(next);
            const found = visit(next, seen);
            if (found) return found;
          }
          path.pop();
        }
        return undefined;
      };
      const cycle = visit(t.name, new Set([t.name]));
      if (cycle !== undefined) {
        const key = [...cycle].sort().join(",");
        if (!reported.has(key)) {
          reported.add(key);
          report(t.loc as Loc, `input ${t.name} requires itself through non-null fields (${cycle.join(" → ")}); make one of them nullable or a list`);
        }
      }
      const defaults = defaultValueCycle(m, t);
      if (defaults !== undefined) {
        const key = `defaults:${[...new Set(defaults)].sort().join(",")}`;
        if (!reported.has(key)) {
          reported.add(key);
          report(t.loc as Loc, `input ${t.name}: default values never stop expanding (${defaults.join(" → ")}); remove one of these defaults`);
        }
      }
      if (t.directives.some((d) => d.name === "oneOf")) {
        for (const f of t.inputFields.values()) {
          if (isNonNull(f.type)) report(f.typeLoc, `@oneOf input ${t.name}: field "${f.name}" must be nullable`, () => makeOptional(f));
          if (f.default !== undefined) report(f.loc, `@oneOf input ${t.name}: field "${f.name}" can't have a default value`);
        }
      }
    }
  },
);

/** Locked type-system validation rules (GraphQL spec, September 2025). */
export const complianceRules: readonly Rule[] = [
  uniqueNames,
  extensionTargets,
  reservedNames,
  knownTypes,
  typePositions,
  rootOperationTypes,
  typeHasMembers,
  unionMembers,
  interfaceImplementation,
  directivesValid,
  defaultValuesValid,
  deprecatedRequired,
  inputObjects,
];
