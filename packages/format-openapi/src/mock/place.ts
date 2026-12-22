import { encodePointer, Schemas, toValue, type ApiGraph, type Document, type PointerSegment, type SchemaAt } from "@apiward/engine";
import { isOpenApiGraph } from "../assemble.ts";
import { asThree, NAMED } from "../rules/util.ts";
import type { Family } from "../types.ts";

export type Obj = Readonly<Record<string, unknown>>;
export const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/** A place in the API's files, with the plain value that is there. */
export type Place = SchemaAt;

/** The API's files as plain values. */
export class Places {
  readonly schemas: Schemas;
  readonly root: Place;
  private readonly graph: ApiGraph;
  private readonly family: Family;
  private readonly values = new Map<string, unknown>();
  private readonly targets = new Map<string, Place | undefined>();

  constructor(graph: ApiGraph, family: Family) {
    this.graph = graph;
    this.family = family;
    const retrieve = (uri: string) => {
      const doc = this.document(uri);
      return doc === undefined ? undefined : this.valueOf(doc);
    };
    const uri = graph.entry?.uri ?? "";
    this.root = { uri, pointer: [], value: retrieve(uri) };
    this.schemas = new Schemas({ dialect: family === "2.0" || family === "3.0" ? "oas3.0" : "2020-12", retrieve, resolve: (from, ref) => this.resolve(from, ref) });
  }

  private document(uri: string): Document | undefined {
    return this.graph.documents.get(uri) ?? (isOpenApiGraph(this.graph) ? this.graph.bySelf.get(uri) : undefined);
  }

  private valueOf(doc: Document): unknown {
    if (!this.values.has(doc.uri)) this.values.set(doc.uri, this.family === "2.0" ? asThree(toValue(doc.root)) : toValue(doc.root));
    return this.values.get(doc.uri);
  }

  resolve(from: string, ref: string): Place | undefined {
    const key = `${from} ${ref}`;
    if (this.targets.has(key)) return this.targets.get(key);
    const doc = this.document(from);
    const target = doc === undefined ? undefined : this.graph.resolve(doc, ref);
    let place: Place | undefined = target === undefined ? undefined : { uri: target.doc.uri, pointer: [], value: this.valueOf(target.doc) };
    for (const key of target?.pointer ?? []) place = place && step(place, key);
    this.targets.set(key, place);
    return place;
  }

  /** What is below, after its `$ref`. Undefined when there is nothing, or it can't be found. */
  at(from: Place | undefined, ...keys: PointerSegment[]): Place | undefined {
    let place = from;
    for (const key of keys) place = place && step(place, key);
    for (let hops = 0; place !== undefined && hops < 32; hops++) {
      const ref = isObj(place.value) ? place.value["$ref"] : undefined;
      if (typeof ref !== "string") return place;
      place = this.resolve(place.uri, ref);
    }
    return undefined;
  }

  /** References that lead nowhere. Those in examples are data. */
  lost(): { readonly uri: string; readonly message: string }[] {
    const out = new Map<string, { uri: string; message: string }>();
    const data = new Set(["example", "default", "enum", "const", "value", "dataValue"]);
    const left = [...this.graph.documents.values()].map((doc) => ({ uri: doc.uri, value: this.valueOf(doc), named: false }));
    for (let next = left.pop(); next !== undefined; next = left.pop()) {
      const { uri, value, named } = next;
      if (Array.isArray(value)) for (const v of value) left.push({ uri, value: v, named: false });
      if (!isObj(value)) continue;
      const ref = named ? undefined : value["$ref"];
      if (typeof ref === "string" && this.resolve(uri, ref) === undefined) out.set(`${uri} ${ref}`, { uri, message: `"$ref": ${JSON.stringify(ref)} leads nowhere, so the mock doesn't have what it stands for` });
      for (const [key, v] of Object.entries(value)) {
        if (typeof v !== "object" || v === null) continue;
        if (!named && (data.has(key) || key.startsWith("x-") || (key === "examples" && (this.family === "2.0" || Array.isArray(v))))) continue;
        left.push({ uri, value: v, named: !named && NAMED.has(key) });
      }
    }
    return [...out.values()].reverse();
  }

  list(from: Place | undefined, key: string): Place[] {
    const list = this.at(from, key);
    return Array.isArray(list?.value) ? list.value.flatMap((_, i) => this.at(list, i) ?? []) : [];
  }

  /** The entries of a map, without extensions. */
  entries(from: Place | undefined, key: string): (readonly [string, Place])[] {
    const map = this.at(from, key);
    if (!isObj(map?.value)) return [];
    return Object.keys(map.value).flatMap((name) => {
      const place = name.startsWith("x-") && key !== "headers" ? undefined : this.at(map, name);
      return place === undefined ? [] : [[name, place] as const];
    });
  }
}

/** One level down, without following a `$ref`: a schema keeps it, as what is next to it can count. */
export function step(from: Place, key: PointerSegment): Place | undefined {
  const { value } = from;
  if (typeof value !== "object" || value === null || !Object.hasOwn(value, key)) return undefined;
  return { uri: from.uri, pointer: [...from.pointer, key], value: (value as Record<PointerSegment, unknown>)[key] };
}

export const text = (from: Place | undefined, key: string): string | undefined => {
  const v = isObj(from?.value) ? from.value[key] : undefined;
  return typeof v === "string" ? v : undefined;
};
export const flag = (from: Place | undefined, key: string): boolean => isObj(from?.value) && from.value[key] === true;
export const pointerText = (pointer: readonly PointerSegment[]) => encodePointer(pointer);
