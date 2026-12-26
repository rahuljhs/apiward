/** What a subgraph of Apollo Federation has without writing it: https://www.apollographql.com/docs/graphos/reference/federation/subgraph-spec */
import { get, isArray, isObject, type Node } from "@apiward/engine";
import { schemaModel, type SchemaModel, type TypeDef } from "../model.ts";
import { parseGraphql } from "../syntax/parser.ts";

const ADDED = `
scalar _Any
union _Entity
type _Service { sdl: String! }
type Query { _entities(representations: [_Any!]!): [_Entity]!, _service: _Service! }
`;
const VERSION_2 = /^https?:\/\/specs\.apollo\.dev\/federation\//;

const value = (node: Node | undefined) => (node?.kind === "scalar" ? node.value : undefined);

/** The names that `@key` can have in a schema, and whether it says that it uses federation. Version 1 has no `@link`. */
function keysOf({ schemaDirectives }: SchemaModel): { readonly names: ReadonlySet<string>; readonly linked: boolean } {
  const names = new Set(["key"]);
  let linked = false;
  for (const { name, args } of schemaDirectives) {
    const url = value(args.get("url")?.node);
    if (name !== "link" || typeof url !== "string" || !VERSION_2.test(url)) continue;
    linked = true;
    names.add(`${value(args.get("as")?.node) ?? "federation"}__key`);
    const imported = args.get("import")?.node;
    for (const item of isArray(imported) ? imported.items : []) {
      const as = isObject(item) && value(get(item, "name")) === "@key" ? value(get(item, "as")) : undefined;
      if (typeof as === "string") names.add(as.replace(/^@/, ""));
    }
  }
  return { names, linked };
}

export interface Federation {
  readonly types: ReadonlyMap<string, TypeDef>;
  /** The types that `_entities` can give. */
  readonly entities: ReadonlySet<string>;
}

/** Undefined for a schema that doesn't use it. */
export function federationOf(model: SchemaModel): Federation | undefined {
  const { names, linked } = keysOf(model);
  let used = linked;
  const entities = new Set<string>();
  for (const type of model.types.values()) {
    const keys = type.directives.filter((d) => names.has(d.name) && d.args.has("fields"));
    used ||= keys.length > 0;
    if (type.kind === "OBJECT" && keys.some((d) => value(d.args.get("resolvable")?.node) !== false)) entities.add(type.name);
  }
  if (!used) return undefined;
  const { doc } = parseGraphql(ADDED, "graphql:federation");
  const { types } = schemaModel({ ...(doc !== undefined ? { entry: doc } : {}), documents: new Map(), diagnostics: [], resolve: () => undefined });
  return { types, entities };
}
