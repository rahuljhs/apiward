import { at, Effort, encodePointer, patternProblem, Schemas, toValue, type ApiGraph, type Document, type PointerSegment, type SchemaAt, type Target } from "@apiward/engine";
import { isOpenApiGraph, referById, splitRef } from "../assemble.ts";
import { asThree, NAMED } from "../rules/util.ts";
import type { Family } from "../types.ts";

export type Obj = Readonly<Record<string, unknown>>;
export const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/** A place in the API's files, with the plain value that is there. */
export type Place = SchemaAt;

/** The API's files as plain values. */
export class Places {
  readonly schemas: Schemas;
  /** For the examples in all forms together. */
  readonly forms = new Effort(50_000_000);
  readonly root: Place;
  private readonly graph: ApiGraph;
  private readonly family: Family;
  private readonly values = new Map<string, unknown>();
  /** By the document and the text of the reference. */
  private readonly targets = new Map<string, Map<string, Place | undefined>>();

  constructor(graph: ApiGraph, family: Family) {
    this.graph = graph;
    this.family = family;
    const retrieve = (uri: string) => {
      const doc = this.document(uri);
      return doc === undefined ? undefined : this.valueOf(doc);
    };
    const uri = graph.entry?.uri ?? "";
    this.root = { uri, pointer: [], value: retrieve(uri) };
    const refer = referById(graph);
    this.schemas = new Schemas({ dialect: family === "2.0" || family === "3.0" ? "oas3.0" : "2020-12", retrieve, resolve: (from, ref, pointer) => this.resolve(from, ref, pointer), ...(refer !== undefined ? { refer } : {}) });
  }

  /** Only then it matters where a reference is. */
  private get withIds(): boolean {
    return isOpenApiGraph(this.graph) && this.graph.ids;
  }

  private document(uri: string): Document | undefined {
    return this.graph.documents.get(uri) ?? (isOpenApiGraph(this.graph) ? this.graph.bySelf.get(uri) : undefined);
  }

  private valueOf(doc: Document): unknown {
    if (!this.values.has(doc.uri)) this.values.set(doc.uri, this.family === "2.0" ? asThree(toValue(doc.root)) : toValue(doc.root));
    return this.values.get(doc.uri);
  }

  /** `pointer` is the place of the object with the `$ref`: there can be an `$id` around it. */
  resolve(from: string, ref: string, pointer?: readonly PointerSegment[]): Place | undefined {
    const doc = this.document(from);
    const node = doc === undefined || pointer === undefined || !this.withIds ? undefined : at(doc.root, pointer);
    // Below an `$id`, the same text can mean something else in each schema
    const byId = doc !== undefined && node !== undefined && isOpenApiGraph(this.graph) && this.graph.byId(doc, splitRef(ref).uriPart, node) !== undefined;
    // Without a text for both, which would be made and compared for each of thousands of references
    const targets = this.targets.get(from) ?? new Map<string, Place | undefined>();
    this.targets.set(from, targets);
    const key = byId ? `${ref} ${encodePointer(pointer ?? [])}` : ref;
    const known = targets.get(key);
    if (known !== undefined || targets.has(key)) return known;
    const target = doc === undefined ? undefined : this.graph.resolve(doc, ref, node);
    const place = target === undefined ? undefined : this.placeOf(target);
    targets.set(key, place);
    return place;
  }

  private readonly places = new Map<string, Place | undefined>();

  /** Made once for each target: thousands of references can lead to one that is deep inside. By where it is, because a
   * YAML alias gives one node several places, and the mock takes the name of a schema from its place. */
  private placeOf({ doc, pointer }: Target): Place | undefined {
    const key = `${doc.uri} ${JSON.stringify(pointer)}`;
    if (this.places.has(key)) return this.places.get(key);
    let place: Place | undefined = { uri: doc.uri, pointer: [], value: this.valueOf(doc) };
    for (const segment of pointer) place = place && step(place, segment);
    this.places.set(key, place);
    return place;
  }

  /** What is below, after its `$ref`. Undefined when there is nothing, or it can't be found. */
  at(from: Place | undefined, ...keys: PointerSegment[]): Place | undefined {
    let place = from;
    for (const key of keys) place = place && step(place, key);
    for (let hops = 0; place !== undefined && hops < 32; hops++) {
      const ref = isObj(place.value) ? place.value["$ref"] : undefined;
      if (typeof ref !== "string") return place;
      place = this.resolve(place.uri, ref, place.pointer);
    }
    return undefined;
  }

  /** References that lead nowhere, and patterns that can't be read. Those in examples are data. */
  lost(): { readonly uri: string; readonly message: string }[] {
    const out = new Map<string, { uri: string; message: string }>();
    const data = new Set(["example", "default", "enum", "const", "value", "dataValue"]);
    /** `up` is the way back, so that deep documents don't need a pointer for each value. */
    interface Step { readonly uri: string; readonly value: unknown; readonly named: boolean; readonly key?: PointerSegment; readonly up?: Step }
    const pointerOf = (step: Step) => {
      const path: PointerSegment[] = [];
      for (let s: Step | undefined = step; s?.key !== undefined; s = s.up) path.push(s.key);
      return path.reverse();
    };
    const left: Step[] = [...this.graph.documents.values()].map((doc) => ({ uri: doc.uri, value: this.valueOf(doc), named: false }));
    for (let next = left.pop(); next !== undefined; next = left.pop()) {
      const { uri, value, named } = next;
      if (Array.isArray(value)) value.forEach((v, key) => left.push({ uri, value: v, named: false, key, up: next as Step }));
      if (!isObj(value)) continue;
      const ref = named ? undefined : value["$ref"];
      if (typeof ref === "string" && this.resolve(uri, ref, this.withIds ? pointerOf(next) : undefined) === undefined) out.set(`${uri} ${ref}`, { uri, message: `"$ref": ${JSON.stringify(ref)} leads nowhere, so the mock doesn't have what it stands for` });
      const pattern = named ? undefined : value["pattern"];
      const patterns = [...(typeof pattern === "string" ? [pattern] : []), ...(!named && this.family !== "2.0" && this.family !== "3.0" && isObj(value["patternProperties"]) ? Object.keys(value["patternProperties"]) : [])];
      for (const p of patterns) {
        const problem = patternProblem(p);
        if (problem !== undefined) out.set(`${uri} pattern ${p}`, { uri, message: `pattern ${JSON.stringify(p)} isn't a valid regular expression (${problem}), so the mock doesn't check it` });
      }
      for (const [key, v] of Object.entries(value)) {
        if (typeof v !== "object" || v === null) continue;
        if (!named && (data.has(key) || key.startsWith("x-") || (key === "examples" && (this.family === "2.0" || Array.isArray(v))))) continue;
        left.push({ uri, value: v, named: !named && NAMED.has(key), key, up: next });
      }
    }
    return [...out.values()].reverse();
  }

  list(from: Place | undefined, key: string): Place[] {
    const list = this.at(from, key);
    return Array.isArray(list?.value) ? list.value.flatMap((_, i) => this.at(list, i) ?? []) : [];
  }

  /** The entries of a map. Only some maps can have extensions: in the others, `x-` starts a name like any other. */
  entries(from: Place | undefined, key: string): (readonly [string, Place])[] {
    const map = this.at(from, key);
    if (!isObj(map?.value)) return [];
    return Object.keys(map.value).flatMap((name) => {
      const place = name.startsWith("x-") && EXTENDED.has(key) ? undefined : this.at(map, name);
      return place === undefined ? [] : [[name, place] as const];
    });
  }
}

const EXTENDED: ReadonlySet<string> = new Set(["paths", "responses"]);

const LONGEST_URL = 2000;

/** The address of a server, with the default values of its variables. Those can have braces too, which stay: what they stand for could be endless. */
export function serverUrl(places: Places, server: Place): string {
  const values = new Map(places.entries(server, "variables"));
  let url = "";
  for (const part of (text(server, "url") ?? "").slice(0, LONGEST_URL).split(/(\{[^{}]*\})/)) {
    const variable = part.startsWith("{") ? values.get(part.slice(1, -1)) : undefined;
    url += variable === undefined ? part : (written(variable, "default") ?? "").slice(0, LONGEST_URL);
    if (url.length > LONGEST_URL) return url.slice(0, LONGEST_URL);
  }
  return url;
}

/** Also numbers: a version such as 1.0 is often without quotes. */
export function written(place: Place | undefined, key: string): string | undefined {
  const v = isObj(place?.value) ? place.value[key] : undefined;
  return typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" ? String(v) : undefined;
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
