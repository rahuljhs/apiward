import { get, isArray, isObject, isString, type Document, type Node, type PointerSegment, type RuleContext, type Visit } from "@apiward/engine";

/** A node with its physical location. */
export interface Located {
  readonly doc: Document;
  readonly node: Node;
  readonly pointer: readonly PointerSegment[];
}

/** Follow a `$ref` if the node is one; undefined if it can't be resolved (ref-resolvable reports that). */
export function deref(ctx: RuleContext, item: Located): Located | undefined {
  let current: Located | undefined = item;
  for (let hops = 0; current !== undefined && hops < 32; hops++) {
    if (!isString(get(current.node, "$ref"))) return current;
    current = ctx.resolve(current.doc, current.node);
  }
  return undefined;
}

export function here(visit: Visit): Located {
  return { doc: visit.doc, node: visit.node, pointer: visit.pointer };
}

export function child(owner: Located, ...path: PointerSegment[]): Located | undefined {
  let node: Node | undefined = owner.node;
  for (const seg of path) {
    if (node === undefined) return undefined;
    node = typeof seg === "number" ? (isArray(node) ? node.items[seg] : undefined) : get(node, seg);
  }
  return node === undefined ? undefined : { doc: owner.doc, node, pointer: [...owner.pointer, ...path] };
}

/** Items of an array child, dereferenced. */
export function listItems(ctx: RuleContext, owner: Located, key: string): Located[] {
  const list = child(owner, key);
  if (list === undefined || !isArray(list.node)) return [];
  const out: Located[] = [];
  list.node.items.forEach((_, i) => {
    const item = child(list, i);
    const target = item && deref(ctx, item);
    if (target !== undefined) out.push(target);
  });
  return out;
}

export function str(node: Node | undefined, key: string): string | undefined {
  const v = get(node, key);
  return isString(v) ? v.value : undefined;
}

export function keys(node: Node | undefined): string[] {
  return isObject(node) ? node.entries.map((e) => e.key) : [];
}

/** The media type a Media Type Object describes; undefined for one under components.mediaTypes, where the key is just a name. */
export function mediaTypeName(visit: Visit): string | undefined {
  const last = visit.pointer[visit.pointer.length - 1];
  return typeof last === "string" && (last.includes("/") || visit.pointer[visit.pointer.length - 2] === "content") ? last : undefined;
}

export const isJson = (mediaType: string) => /(^|[/+])json(;|$)|^\*\/\*$/i.test(mediaType.trim());

/** Keys whose value has names that people chose. */
export const NAMED: ReadonlySet<string> = new Set(["properties", "definitions", "parameters", "responses", "paths", "headers", "securityDefinitions", "patternProperties", "$defs", "dependentSchemas", "schemas", "examples", "requestBodies", "securitySchemes", "links", "callbacks", "pathItems", "mediaTypes", "content", "encoding", "webhooks", "additionalOperations"]);
const DATA: ReadonlySet<string> = new Set(["example", "examples", "default", "enum"]);

/** A Swagger 2.0 document whose schemas can be read as OpenAPI 3.0 ones: `x-nullable` is what people used before `nullable`. Examples stay as they are. */
export function asThree(value: unknown, named = false): unknown {
  if (Array.isArray(value)) return value.map((v) => asThree(v));
  if (typeof value !== "object" || value === null) return value;
  const out = Object.fromEntries(Object.entries(value).map(([k, v]) => [k, !named && DATA.has(k) ? v : asThree(v, !named && NAMED.has(k))]));
  if (!named && out["x-nullable"] === true) out["nullable"] = true;
  if (!named && out["type"] === "file") {
    out["type"] = "string";
    out["format"] ??= "binary";
  }
  return out;
}
