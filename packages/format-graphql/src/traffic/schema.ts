/** What the comparison asks the schema, each in the same time however large it is. */
import { get, type ApiGraph, type TrafficPlace } from "@apiward/engine";
import { modelWithExtended, schemaModel, type Field, type Loc, type SchemaModel, type TypeDef } from "../model.ts";
import { parseGraphql } from "../syntax/parser.ts";
import { federationOf, type Federation } from "./federation.ts";
import { parseTypeRef, printTypeRef, type TypeRef } from "../typeref.ts";

/** The types that every API has (spec §4 "Introspection"). */
const INTROSPECTION = `
type __Root { __schema: __Schema!, __type(name: String!): __Type }
type __Schema { description: String, types: [__Type!]!, queryType: __Type!, mutationType: __Type, subscriptionType: __Type, directives: [__Directive!]! }
type __Type {
  kind: __TypeKind!, name: String, description: String, specifiedByURL: String, isOneOf: Boolean
  fields(includeDeprecated: Boolean = false): [__Field!], interfaces: [__Type!], possibleTypes: [__Type!]
  enumValues(includeDeprecated: Boolean = false): [__EnumValue!], inputFields(includeDeprecated: Boolean = false): [__InputValue!], ofType: __Type
}
enum __TypeKind { SCALAR OBJECT INTERFACE UNION ENUM INPUT_OBJECT LIST NON_NULL }
type __Field { name: String!, description: String, args(includeDeprecated: Boolean = false): [__InputValue!]!, type: __Type!, isDeprecated: Boolean!, deprecationReason: String }
type __InputValue { name: String!, description: String, type: __Type!, defaultValue: String, isDeprecated: Boolean!, deprecationReason: String }
type __EnumValue { name: String!, description: String, isDeprecated: Boolean!, deprecationReason: String }
type __Directive { name: String!, description: String, isRepeatable: Boolean!, locations: [String!]!, args(includeDeprecated: Boolean = false): [__InputValue!]! }
`;

let own: SchemaModel | undefined;

function introspection(): SchemaModel {
  if (own === undefined) {
    const { doc } = parseGraphql(INTROSPECTION, "graphql:introspection");
    own = schemaModel({ ...(doc !== undefined ? { entry: doc } : {}), documents: new Map(), diagnostics: [], resolve: () => undefined });
  }
  return own;
}

const NONE: ReadonlySet<string> = new Set();

export class Schema {
  readonly model: SchemaModel;
  /** Where to report what isn't about one field. */
  readonly home: TrafficPlace;
  private readonly graph: ApiGraph;
  private readonly federation: Federation | undefined;
  /** A subgraph can leave out `Query`, and still has it. */
  private readonly query: TypeDef | undefined;
  private readonly refs = new Map<string, TypeRef>();
  private readonly printed = new Map<TypeRef, string>();
  private readonly oneOf = new Map<TypeDef, boolean>();
  /** The object types that a value of an interface or a union can have. */
  private readonly possible = new Map<string, ReadonlySet<string>>();
  private readonly interfaces = new Map<string, ReadonlySet<string>>();
  private readonly needed = new Map<Field["args"], readonly string[]>();

  constructor(graph: ApiGraph) {
    this.graph = graph;
    const extended = modelWithExtended(graph);
    this.federation = federationOf(extended);
    this.model = this.federation !== undefined ? extended : schemaModel(graph);
    const objects = new Map<string, Set<string>>();
    for (const t of this.model.types.values()) {
      if (t.kind === "UNION") this.possible.set(t.name, new Set(t.members.map((m) => m.name)));
      if (t.interfaces.length === 0) continue;
      this.interfaces.set(t.name, new Set(t.interfaces.map((i) => i.name)));
      if (t.kind === "OBJECT") for (const { name } of t.interfaces) objects.set(name, (objects.get(name) ?? new Set()).add(t.name));
    }
    for (const [name, types] of objects) this.possible.set(name, types);
    if (this.federation !== undefined && !this.model.types.has("_Entity")) this.possible.set("_Entity", this.federation.entities);
    const added = this.federation?.types.get("Query");
    this.query = added !== undefined && !this.model.operations.has("query") ? { ...added, fields: new Map() } : undefined;
    this.home = { uri: graph.entry?.uri ?? "", pointer: [] };
    this.home = this.at(this.root("query")?.loc);
  }

  root(operation: string): TypeDef | undefined {
    const name = this.model.operations.get(operation)?.name;
    const type = name !== undefined ? this.type(name) : operation === "query" ? this.query : undefined;
    return type?.kind === "OBJECT" ? type : undefined;
  }

  type(name: string): TypeDef | undefined {
    if (name.startsWith("__")) return introspection().types.get(name);
    return this.model.types.get(name) ?? (name.startsWith("_") ? this.federation?.types.get(name) : name === this.query?.name ? this.query : undefined);
  }

  ref(type: string): TypeRef {
    let ref = this.refs.get(type);
    if (ref === undefined) this.refs.set(type, (ref = parseTypeRef(type)));
    return ref;
  }

  /** Such as "Order" for "[Order!]!". */
  named(type: string): string {
    let ref = this.ref(type);
    while (ref.kind !== "named") ref = ref.of;
    return ref.name;
  }

  print(ref: TypeRef): string {
    let text = this.printed.get(ref);
    if (text === undefined) this.printed.set(ref, (text = printTypeRef(ref)));
    return text;
  }

  isOneOf(type: TypeDef): boolean {
    let is = this.oneOf.get(type);
    if (is === undefined) this.oneOf.set(type, (is = type.directives.some((d) => d.name === "oneOf")));
    return is;
  }

  field(type: TypeDef, name: string): Field | undefined {
    const field = type.fields.get(name);
    if (field !== undefined || !name.startsWith("_") || type !== this.root("query")) return field;
    return name.startsWith("__") ? introspection().types.get("__Root")?.fields.get(name) : this.added(name);
  }

  /** A field of `Query` that federation adds: `_service`, and `_entities` if there are any. */
  private added(name: string): Field | undefined {
    return name === "_entities" && this.federation?.entities.size === 0 ? undefined : this.federation?.types.get("Query")?.fields.get(name);
  }

  isAdded(field: Field): boolean {
    return this.federation !== undefined && this.added(field.name) === field;
  }

  possibleTypes(name: string): ReadonlySet<string> {
    return this.possible.get(name) ?? NONE;
  }

  implements(name: string, other: string): boolean {
    return this.interfaces.get(name)?.has(other) === true;
  }

  /** Whether a fragment for `on` applies to an object of the type. */
  applies(on: string, object: string): boolean {
    return on === object || this.possibleTypes(on).has(object);
  }

  /** Names of what must be given: an argument or input field that can't be null and has no default. */
  required(values: Field["args"]): readonly string[] {
    let names = this.needed.get(values);
    if (names === undefined) this.needed.set(values, (names = [...values.values()].filter((v) => v.type.endsWith("!") && v.default === undefined).map((v) => v.name)));
    return names;
  }

  /** The name in the schema; the types that every API has aren't in it. */
  at(loc: Loc | undefined): TrafficPlace {
    if (loc === undefined || !this.graph.documents.has(loc.doc.uri)) return this.home;
    return { uri: loc.doc.uri, pointer: loc.pointer, ...(loc.key !== undefined ? { name: true as const } : {}) };
  }

  /** Such as the type of a field: `type` below it. */
  typeOf(loc: Loc | undefined): TrafficPlace {
    const place = this.at(loc);
    return loc === undefined || place === this.home || get(loc.node, "type") === undefined ? place : { uri: place.uri, pointer: [...place.pointer, "type"] };
  }
}
