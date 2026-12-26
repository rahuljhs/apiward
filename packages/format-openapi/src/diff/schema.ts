import { at, detailsOf, DiffProblem, encodePointer, get, matchBy, MOST_DETAIL, PairGuard, PairMemo, toValue, type ApiGraph, type ArrayNode, type ChangeDetails, type Located, type Node, type ObjectNode } from "@apiward/engine";

import { isOpenApiGraph, isUnchecked, splitRef } from "../assemble.ts";

/** `answer`: what receivers of a webhook or callback answer. The API accepts it like a request, but it is a response. */
export type Dir = "input" | "output" | "answer";

/** A schema change relative to the schema being compared (memoized per pair). */
export interface SchemaChange {
  readonly kind: string;
  /** Property path below the compared schema: names, "[]" for array items, "*" for additionalProperties. */
  readonly path: readonly string[];
  /** Completes a sentence whose subject is the value at `path`, e.g. "was removed". */
  readonly detail: string;
  readonly before?: Located;
  readonly after?: Located;
  /**
   * Set when the change is inside a shared component reached from another schema
   * (e.g. Stripe's expandable `customer`): `path` is then relative to that component,
   * and the change is reported once for the whole API instead of once per operation.
   */
  readonly anchor?: string;
  /** The shared component being compared itself: the same edit shows up wherever it is used. */
  readonly component?: string;
  /** The old and the new value, where both are clear. */
  readonly details?: ChangeDetails;
}

const UPPER = ["maxLength", "maxItems", "maximum", "maxProperties", "maxContains"] as const;
const LOWER = ["minLength", "minItems", "minimum", "minProperties", "minContains"] as const;
const UPPER_KEYS: ReadonlySet<string> = new Set([...UPPER, "exclusiveMaximum"]);
const LOWER_KEYS: ReadonlySet<string> = new Set([...LOWER, "exclusiveMinimum"]);
const ANNOTATION_KEYS = new Set(["$ref", "description", "summary", "title", "example", "examples", "externalDocs"]);
/** More parts than this in one schema aren't compared, and the result says so. */
const MAX_LAYERS = 2000;
/** So many parts a schema may have on average, and so many more all schemas together: thousands can share a long chain. */
const USUAL_LAYERS = 64;
const SPARE_LAYERS = 2_000_000;
/** Pairs of schemas to look at. To match variants and `allOf` members, each can be compared with every other one.
 * More for a large description: Microsoft Graph (26 MB) needs 300,000. */
const MIN_STEPS = 400_000;
const STEPS_PER_CHARACTER = 0.1;
/** A pair that was compared before. */
const CHEAP_STEP = 0.02;
/** The same, on the way through all parts of a schema to report their changes. */
const WALK_STEP = 0.3;
/** A place that a `$dynamicRef` can lead to. */
const DYNAMIC_STEP = 1;
/** A variant of a `oneOf` or `anyOf`: thousands of schemas can share a long list of them. */
const VARIANT_STEP = 1;
/** A change to report: thousands of operations can have the same thousands. */
const CHANGE_STEP = 0.3;
/** Another schema with the same list. */
const SHARED_VARIANT_STEP = 0.1;
/** Lengths and counts: a minimum of zero is no limit. */
const AT_LEAST_ZERO: ReadonlySet<string> = new Set(["minLength", "minItems", "minProperties"]);
const NULLABILITY: ReadonlySet<string> = new Set(["nullable-added", "nullable-removed"]);
/**
 * Keywords without a change kind of their own: adding one restricts, removing
 * one relaxes. What a change inside one means depends on what it holds:
 * - `value`: plain data, compared as a whole;
 * - `schema`, `map`, `list`: schemas that values must match, compared like any other schema;
 * - `condition`, `conditions`: schemas whose effect isn't direct (`not` inverts it),
 *   so any change inside may go either way.
 */
const GENERIC_KEYWORDS = {
  not: "condition", if: "condition", then: "condition", else: "condition", dependentSchemas: "conditions",
  dependentRequired: "value", contentMediaType: "value", contentEncoding: "value",
  patternProperties: "map", prefixItems: "list",
  propertyNames: "schema", contains: "schema", unevaluatedProperties: "schema", unevaluatedItems: "schema", contentSchema: "schema",
} as const;

export function refOf(node: Node | undefined): string | undefined {
  const r = get(node, "$ref");
  return r?.kind === "scalar" && typeof r.value === "string" ? r.value : undefined;
}

/** The `$ref` of `loc` if it leads nowhere, or to a remote file that wasn't loaded. What is behind it can't be compared. */
export function lostRef(graph: ApiGraph, loc: Located): { loc: Located; detail: string } | undefined {
  const ref = refOf(loc.node);
  const key = ref !== undefined && graph.resolve(loc.doc, ref, loc.node) === undefined ? "$ref" : dynamicOf(graph, loc)?.targets.length === 0 ? "$dynamicRef" : undefined;
  if (key === undefined) return undefined;
  const node = get(loc.node, key) as Node;
  const text = String(toValue(node));
  const remote = isUnchecked(graph, loc.doc, splitRef(text).uriPart, node);
  return { loc: child(loc, [key], node), detail: `can't be compared: its ${key} "${text}" ${remote ? "is remote and wasn't loaded" : "doesn't lead anywhere"}` };
}

interface Dynamic {
  /** The same for references that lead to the same places. */
  readonly key: string;
  /** Which of them it is depends on how a validator got there. */
  readonly targets: readonly Located[];
  /** One of the two versions has several, so that none of them is a part of the schema: they are compared one by one. */
  readonly several: boolean;
}

/** Where the `$dynamicRef` of a schema can lead. */
function dynamicOf(graph: ApiGraph, loc: Located): Dynamic | undefined {
  const ref = get(loc.node, "$dynamicRef");
  if (ref?.kind !== "scalar" || typeof ref.value !== "string" || !isOpenApiGraph(graph)) return undefined;
  const name = splitRef(ref.value).fragment;
  const anchors = graph.dynamicAnchors(name);
  if (anchors === undefined) return undefined;
  const state = stateOf(graph);
  state.dynamic = true;
  const other = state.other !== undefined && isOpenApiGraph(state.other) ? state.other.dynamicAnchors(name) : undefined;
  const several = anchors.length > 1 || (other !== undefined && other.length > 1);
  const target = graph.resolve(loc.doc, ref.value, ref);
  // To a pointer or an `$anchor` it is the same as `$ref`
  const dynamic = target === undefined ? splitRef(ref.value).uriPart === "" : toValue(get(target.node, "$dynamicAnchor") ?? target.node) === name;
  if (dynamic && anchors.length > 0) return { key: name, targets: anchors, several };
  return { key: target === undefined ? `${loc.doc.uri} ${ref.value}` : `${target.doc.uri}#${encodePointer(target.pointer)}`, targets: target === undefined ? [] : [target], several };
}

const followed = new WeakMap<ApiGraph, WeakMap<Node, Located>>();

/** Follow `$ref`s whose object has nothing else that matters (a "pure" reference). */
export function derefPure(graph: ApiGraph, loc: Located): Located {
  let known = followed.get(graph);
  if (known === undefined) followed.set(graph, (known = new WeakMap()));
  const passed = new Set<Node>();
  let current = loc;
  while (!passed.has(current.node)) {
    const { node } = current;
    const end = known.get(node);
    if (end !== undefined) {
      current = end;
      break;
    }
    const ref = refOf(node);
    if (ref === undefined || node.kind !== "object" || node.entries.some((e) => !ANNOTATION_KEYS.has(e.key))) break;
    const target = graph.resolve(current.doc, ref, node);
    if (target === undefined) break;
    passed.add(node);
    current = target;
  }
  for (const node of passed) known.set(node, current);
  return current;
}

/**
 * The schema's effective shape: the schema itself, then its `$ref` target
 * (OAS 3.1 allows siblings), then its `allOf` members. A value has to satisfy
 * every layer, so limits are combined: the lowest maximum, the values that all
 * enums share. For keywords that can't be combined, the first layer wins.
 */
interface View {
  readonly layers: readonly Located[];
  /** The layers that set a keyword, by keyword. */
  readonly setting: ReadonlyMap<string, readonly { readonly node: Node; readonly layer: Located }[]>;
  readonly properties: Map<string, Located>;
  /** Further definitions of a property by other `allOf` members; they apply as well. */
  readonly more: Map<string, Located[]>;
  readonly required: Set<string>;
  readonly nullable: boolean;
  /** The first of its references that can't be followed. */
  readonly lost: ReturnType<typeof lostRef>;
}

/** Definitions of one property by several `allOf` members, as one schema that all of them apply to. */
const combined = new WeakMap<Node, readonly Located[]>();
interface Combination {
  node?: Node;
  readonly next: WeakMap<Node, Combination>;
}
const combinations: Combination = { next: new WeakMap() };

/** The same parts always give the same node, so that comparing a recursive schema ends. */
function combine(parts: readonly Located[]): Located {
  const first = parts[0] as Located;
  let at = combinations;
  for (const p of parts) {
    let next = at.next.get(p.node);
    if (next === undefined) at.next.set(p.node, (next = { next: new WeakMap() }));
    at = next;
  }
  if (at.node === undefined) {
    at.node = { kind: "object", entries: [], range: first.node.range };
    combined.set(at.node, parts);
  }
  return { ...first, node: at.node };
}

/** A schema that only allows null. */
function isNull(node: Node): boolean {
  if (node.kind !== "object" || node.entries.some((e) => e.key !== "type" && !ANNOTATION_KEYS.has(e.key))) return false;
  const type = get(node, "type");
  const only = type?.kind === "array" && type.items.length === 1 ? type.items[0] : type;
  return only?.kind === "scalar" && only.value === "null";
}

const nullUnions = new WeakMap<Node, { readonly keyword: string; readonly rest: ObjectNode; readonly value: number | undefined } | null>();

/**
 * `anyOf: [X, { type: "null" }]` is how 3.1 says that X is nullable. `rest` is the schema with
 * `nullable: true` instead of the null variant, and `value` is X if that is the only variant left.
 */
function withoutNull(loc: Located): { readonly rest: Located; readonly value: Located | undefined } | undefined {
  const { node } = loc;
  let known = nullUnions.get(node);
  if (known === undefined) {
    known = null;
    for (const keyword of ["anyOf", "oneOf"]) {
      const list = get(node, keyword);
      if (node.kind !== "object" || list?.kind !== "array") continue;
      const values = list.items.flatMap((x, i) => (isNull(x) ? [] : [i]));
      // With several variants left, they need to keep their places
      if (values.length === 0 || values.length === list.items.length || (values.length > 1 && values.at(-1) !== values.length - 1)) continue;
      const nullable = list.items.find(isNull) as ObjectNode;
      const entries = node.entries.flatMap((e) => (e.key !== keyword ? [e] : values.length === 1 ? [] : [{ ...e, value: { ...list, items: list.items.slice(0, values.length) } }]));
      const rest: ObjectNode = { ...node, entries: [...entries, { key: "nullable", keyRange: nullable.range, value: { kind: "scalar", value: true, range: nullable.range } }] };
      known = { keyword, rest, value: values.length === 1 ? values[0] : undefined };
      break;
    }
    nullUnions.set(node, known);
  }
  if (known === null) return undefined;
  const { keyword, rest, value } = known;
  const list = get(node, keyword);
  return { rest: { ...loc, node: rest }, value: value === undefined || list?.kind !== "array" ? undefined : child(loc, [keyword, value], list.items[value] as Node) };
}

/** The parts of a schema, in the order in which they are written. */
function layersOf(graph: ApiGraph, start: Located): Located[] {
  const out: Located[] = [];
  const seen = new Set<Node>();
  const left = [start];
  for (let loc = left.pop(); loc !== undefined; loc = left.pop()) {
    if (seen.has(loc.node) || loc.node.kind !== "object") continue;
    seen.add(loc.node);
    const parts = combined.get(loc.node);
    const next: Located[] = [];
    if (parts !== undefined) next.push(...parts);
    else {
      if (out.length === MAX_LAYERS) throw new DiffProblem(`the schema at ${start.doc.uri.split("/").pop()}#${encodePointer(start.pointer)} has more than ${MAX_LAYERS} parts (allOf and $ref), which is too many to compare`);
      const orNull = withoutNull(loc);
      if (orNull?.value !== undefined) next.push(orNull.value);
      const own: Located = orNull?.rest ?? loc;
      out.push(own);
      const ref = refOf(own.node);
      const target = ref === undefined ? undefined : graph.resolve(own.doc, ref, own.node);
      if (target !== undefined) next.push(target);
      const dynamic = dynamicOf(graph, own);
      if (dynamic?.several === false) next.push(...dynamic.targets);
      const allOf = get(own.node, "allOf");
      if (allOf?.kind === "array") allOf.items.forEach((item, i) => next.push(child(own, ["allOf", i], item)));
    }
    for (const n of next.reverse()) left.push(n);
  }
  return out;
}

function child(loc: Located, segs: readonly (string | number)[], node: Node): Located {
  return { doc: loc.doc, pointer: [...loc.pointer, ...segs], node };
}

interface Details {
  readonly details?: ChangeDetails;
}

/** The values that a keyword has in the two versions, as they are written: a `minLength` of 0 is 0, also if it is no limit. */
function valuesOf(b: View, a: View, key: string): Details {
  // Two patterns that both apply aren't one value, and neither are two divisors
  if ((TEXT.has(key) || key === "multipleOf") && [b, a].some((v) => new Set((v.setting.get(key) ?? []).map((x) => toValue(x.node))).size > 1)) return {};
  return detailsOf(key, scalar(b, key), scalar(a, key));
}

/** Lists with `.inf` or 1e400 in them, which JSON writes as null. */
const infinite = new WeakMap<Node, boolean>();

function hasInfinite(node: Node): boolean {
  let known = infinite.get(node);
  if (known === undefined) {
    known = false;
    const left = [node];
    for (let n = left.pop(); n !== undefined && !known; n = left.pop()) {
      if (n.kind === "scalar") known = typeof n.value === "number" && !Number.isFinite(n.value);
      else for (const child of n.kind === "array" ? n.items : n.entries.map((e) => e.value)) left.push(child);
    }
    infinite.set(node, known);
  }
  return known;
}

/** What is known about the schemas of an API. */
interface State {
  readonly views: WeakMap<Node, View>;
  readonly nullable: WeakMap<Node, { readonly value: boolean | undefined }>;
  spareParts: number;
  /** The version it is compared with. */
  other?: ApiGraph;
  /** There is a `$dynamicRef`, and what it means depends on `other`. */
  dynamic: boolean;
}
const states = new WeakMap<ApiGraph, State>();

function stateOf(graph: ApiGraph): State {
  let state = states.get(graph);
  if (state === undefined) states.set(graph, (state = { views: new WeakMap(), nullable: new WeakMap(), spareParts: SPARE_LAYERS, dynamic: false }));
  return state;
}

function compareWith(graph: ApiGraph, other: ApiGraph): void {
  if (stateOf(graph).other !== other && stateOf(graph).dynamic) states.delete(graph);
  stateOf(graph).other = other;
}

/** The view of a schema. Each is made once, as thousands of places can use the same schema. */
function viewOf(graph: ApiGraph, loc: Located): View {
  const state = stateOf(graph);
  let v = state.views.get(loc.node);
  if (v === undefined) {
    v = makeView(graph, loc);
    state.spareParts += USUAL_LAYERS - v.layers.length;
    if (state.spareParts < 0) throw new DiffProblem("the schemas have too many parts (allOf and $ref) in common to compare them all");
    state.views.set(loc.node, v);
  }
  return v;
}

function makeView(graph: ApiGraph, loc: Located): View {
  const layers = layersOf(graph, loc);
  const properties = new Map<string, Located>();
  const more = new Map<string, Located[]>();
  const required = new Set<string>();
  const setting = new Map<string, { node: Node; layer: Located }[]>();
  for (const l of layers) {
    for (const e of l.node.kind === "object" ? l.node.entries : []) {
      const others = setting.get(e.key);
      if (others === undefined) setting.set(e.key, [{ node: e.value, layer: l }]);
      else if (others.at(-1)?.layer !== l) others.push({ node: e.value, layer: l }); // the first of a repeated key counts
    }
    const props = get(l.node, "properties");
    if (props?.kind === "object") {
      for (const e of props.entries) {
        const loc = child(l, ["properties", e.key], e.value);
        if (!properties.has(e.key)) properties.set(e.key, loc);
        else {
          const others = more.get(e.key);
          if (others === undefined) more.set(e.key, [loc]);
          else others.push(loc);
        }
      }
    }
    const req = get(l.node, "required");
    if (req?.kind === "array") for (const r of req.items) if (r.kind === "scalar" && typeof r.value === "string") required.add(r.value);
  }
  let lost: View["lost"];
  for (const l of layers) lost ??= lostRef(graph, l);
  return { layers, setting, properties, more, required, nullable: allowsNull(graph, loc) === true, lost };
}

const says = (node: Node, key: string) => {
  const flag = get(node, key);
  return flag?.kind === "scalar" && flag.value === true;
};
const saysNullable = (node: Node) => says(node, "nullable") || says(node, "x-nullable");

/**
 * Whether null is allowed; undefined if nothing is said about it. `nullable: true` counts for
 * everything inside its schema, as tools read it, also when it is an `allOf` member of its own.
 * Otherwise all parts have to allow null.
 */
function allowsNull(graph: ApiGraph, start: Located): boolean | undefined {
  const known = stateOf(graph).nullable;
  /** What this call found. In a circle it can depend on where the call started, so only the rest is kept for others. */
  const found = new Map<Node, boolean | undefined>();
  const open = new Set<Node>();
  const frames: NullFrame[] = [];
  const answer = (value: boolean | undefined) => frames.at(-1)?.answers.push(value);
  let result: boolean | undefined;
  const look = (loc: Located) => {
    const { node } = loc;
    const earlier = known.get(node);
    if (earlier !== undefined) return void answer(earlier.value);
    if (found.has(node) || open.has(node)) {
      for (const f of frames) f.circular = true;
      return void answer(found.get(node));
    }
    open.add(node);
    frames.push({ node, ...nullParts(graph, loc), answers: [], circular: false });
  };
  look(start);
  if (frames.length === 0) return known.get(start.node)?.value;
  for (let f = frames.at(-1); f !== undefined; f = frames.at(-1)) {
    const part = f.parts[f.answers.length];
    if (part !== undefined) {
      look(part);
      continue;
    }
    frames.pop();
    // Exactly one variant of a `oneOf` may match, so null is out when two allow it
    result = f.eitherOr ? f.answers[0] !== true : f.answers.includes(false) ? false : f.answers.includes(true) ? true : f.own;
    open.delete(f.node);
    found.set(f.node, result);
    if (!f.circular) known.set(f.node, { value: result });
    answer(result);
  }
  return result;
}

interface NullParts {
  readonly own: boolean | undefined;
  readonly parts: readonly Located[];
  /** The only part is the other variant next to null in a `oneOf`. */
  readonly eitherOr?: true;
}

interface NullFrame extends NullParts {
  readonly node: Node;
  readonly answers: (boolean | undefined)[];
  circular: boolean;
}

/** What a schema says about null itself, and the parts that have a say as well. */
function nullParts(graph: ApiGraph, loc: Located): NullParts {
  const { node } = loc;
  const only = (own: boolean | undefined): NullParts => ({ own, parts: [] });
  if (node.kind !== "object") return only(undefined);
  if (saysNullable(node)) return only(true);
  const union = withoutNull(loc);
  if (union !== undefined) return get(node, "oneOf") !== undefined && union.value !== undefined ? { own: undefined, parts: [union.value], eitherOr: true } : only(true);
  const combination = combined.get(node);
  if (combination !== undefined) return { own: undefined, parts: combination };
  const type = get(node, "type");
  const names = type?.kind === "array" ? type.items : type === undefined ? [] : [type];
  const own = names.length > 0 ? names.some((t) => t.kind === "scalar" && t.value === "null") : undefined;
  if (own === false) return only(false);
  const ref = refOf(node);
  const target = ref === undefined ? undefined : graph.resolve(loc.doc, ref, node);
  const allOf = get(node, "allOf");
  const members = allOf?.kind === "array" ? allOf.items.map((item, i) => child(loc, ["allOf", i], item)) : [];
  if (members.some((m) => saysNullable(m.node) && ["type", "$ref", "allOf", "oneOf", "anyOf"].every((k) => get(m.node, k) === undefined))) return only(true);
  const dynamic = dynamicOf(graph, loc);
  return { own, parts: [...(target === undefined ? [] : [target]), ...(dynamic?.several === false ? dynamic.targets : []), ...members] };
}

export type Shape = "primitive" | "array" | "object";

/** What kind of value a schema describes; undefined when it isn't clear, or for arrays of anything but primitives. */
export function shapeOf(graph: ApiGraph, loc: Located): Shape | undefined {
  const view = viewOf(graph, derefPure(graph, loc));
  const { types } = typesOf(view);
  if (types === undefined) return undefined;
  if (types.size === 1 && types.has("object")) return "object";
  if (types.size === 1 && types.has("array")) {
    const items = first(view, "items");
    const inside = items && typesOf(viewOf(graph, derefPure(graph, items.loc))).types;
    return inside !== undefined && !inside.has("object") && !inside.has("array") ? "array" : undefined;
  }
  return types.has("object") || types.has("array") ? undefined : "primitive";
}

/** The types that a schema allows, without null; undefined when it allows any, or doesn't say. */
export function typesAt(graph: ApiGraph, loc: Located): ReadonlySet<string> | undefined {
  return typesOf(viewOf(graph, derefPure(graph, loc))).types;
}

/** Whether a value can have a text in it, as far as the schema says: also when it isn't clear. */
export function canHaveText(graph: ApiGraph, loc: Located): boolean {
  const view = viewOf(graph, derefPure(graph, loc));
  const { types } = typesOf(view);
  if (types === undefined || types.has("string")) return true;
  /** Deeper than that nobody writes a parameter. */
  const inside = (l: Located | undefined) => {
    const t = l === undefined ? undefined : typesAt(graph, l);
    return t === undefined || ["string", "array", "object"].some((x) => t.has(x));
  };
  if (types.has("array") && inside(first(view, "items")?.loc)) return true;
  if (!types.has("object")) return false;
  const more = first(view, "additionalProperties");
  return view.properties.size === 0 || [...view.properties.values()].some(inside) || (more !== undefined && !isFalseNode(more.node) && inside(more.loc));
}

const PLAIN_OBJECT = new Set([...ANNOTATION_KEYS, "type", "properties", "required", "allOf", "additionalProperties", "deprecated", "xml", "$comment"]);

/** Properties of a schema that says nothing else about its object; undefined if it has other constraints. */
export function plainProperties(graph: ApiGraph, loc: Located): { properties: ReadonlyMap<string, Located>; required: ReadonlySet<string> } | undefined {
  const view = viewOf(graph, derefPure(graph, loc));
  for (const { node } of view.layers) {
    if (node.kind !== "object" || node.entries.some((e) => !PLAIN_OBJECT.has(e.key) && !e.key.startsWith("x-"))) return undefined;
    const more = get(node, "additionalProperties");
    if (more !== undefined && more.kind !== "scalar") return undefined;
  }
  const { types } = typesOf(view);
  // An `allOf` that defines a property twice can't be shown as one schema
  if ((types !== undefined && !types.has("object")) || view.more.size > 0 || [...view.required].some((r) => !view.properties.has(r))) return undefined;
  return view;
}

/** Every property of a schema, also those that its `allOf` members describe. */
export function propertiesOf(graph: ApiGraph, loc: Located): ReadonlyMap<string, Located> {
  return viewOf(graph, derefPure(graph, loc)).properties;
}

/** First layer that sets `key`. */
function first(view: View, key: string): { node: Node; loc: Located } | undefined {
  const f = view.setting.get(key)?.[0];
  return f && { node: f.node, loc: child(f.layer, [key], f.node) };
}

/** Every layer that sets `key`. */
function all(view: View, key: string): { node: Node; loc: Located; layer: Located }[] {
  return (view.setting.get(key) ?? []).map(({ node, layer }) => ({ node, layer, loc: child(layer, [key], node) }));
}

const FLAGS = new Set(["nullable", "readOnly", "writeOnly", "deprecated", "uniqueItems"]);
const TEXT = new Set(["pattern", "format"]);

/** The value of a keyword for the whole schema: what all its layers mean together. */
function scalar(view: View, key: string): unknown {
  const set = view.setting.get(key);
  if (set === undefined) return undefined; // most keywords of most schemas
  const values = set.map((x) => toValue(x.node));
  if (values.length < 2) return values[0];
  if (FLAGS.has(key)) return values.includes(true) ? true : values[0];
  const numbers = values.filter((v) => typeof v === "number");
  if (numbers.length === values.length && UPPER_KEYS.has(key)) return Math.min(...numbers);
  if (numbers.length === values.length && LOWER_KEYS.has(key)) return Math.max(...numbers);
  if (TEXT.has(key)) {
    const texts = [...new Set(values.filter((v) => typeof v === "string" && v !== ""))].sort();
    return texts.length > 1 ? texts.join(" and ") : texts[0];
  }
  return firstValue(view, key);
}

const IF_THEN: ReadonlySet<string> = new Set(["if", "then", "else"]);

function valueAt(loc: Located, key: string): unknown {
  const n = get(loc.node, key);
  return n === undefined ? null : toValue(n);
}

/**
 * Pairs what several `allOf` members say with the same keyword: equal ones first, as members can
 * be in another order; then ones of the same `group`, in order; then the rest, in order.
 */
function pairUp<T>(b: readonly T[], a: readonly T[], key: (x: T) => string | undefined, group: (x: T) => string = () => ""): { pairs: [T, T][]; removed: T[]; added: T[] } {
  if (b.length === 0 || a.length === 0) return { pairs: [], removed: [...b], added: [...a] };
  if (b.length === 1 && a.length === 1) return { pairs: [[b[0] as T, a[0] as T]], removed: [], added: [] };
  const pairs: [T, T][] = [];
  let removed = [...b];
  let added = [...a];
  for (const sort of [key, group, () => ""]) {
    // In reverse, so that the next one is at the end
    const there = new Map<string | undefined, T[]>();
    for (const y of [...added].reverse()) {
      const k = sort(y);
      const same = there.get(k);
      if (same === undefined) there.set(k, [y]);
      else same.push(y);
    }
    const taken = new Set<T>();
    removed = removed.filter((x) => {
      const y = there.get(sort(x))?.pop();
      if (y === undefined) return true;
      pairs.push([x, y]);
      taken.add(y);
      return false;
    });
    added = added.filter((y) => !taken.has(y));
  }
  return { pairs, removed, added };
}

/** The layer whose value for `key` the other version doesn't have; otherwise the first that sets it. */
function changedLayer(view: View, other: View, key: string): Located | undefined {
  const here = all(view, key);
  if (here.length < 2) return here[0]?.layer;
  const there = new Set(all(other, key).map((x) => json(toValue(x.node))));
  return (here.find((x) => !there.has(json(toValue(x.node)))) ?? here[0])?.layer;
}

function firstValue(view: View, key: string): unknown {
  const f = first(view, key);
  return f?.node.kind === "scalar" ? f.node.value : f === undefined ? undefined : toValue(f.node);
}

/** The lowest or highest number that is allowed, in whichever way it is written. */
function limitOf(view: View, upper: boolean): { readonly value: number; readonly exclusive: boolean } | undefined {
  const [inclusive, exclusive] = upper ? ["maximum", "exclusiveMaximum"] : ["minimum", "exclusiveMinimum"];
  const limit = scalar(view, inclusive as string);
  const other = scalar(view, exclusive as string);
  const a = typeof limit === "number" ? { value: limit, exclusive: other === true } : undefined;
  const b = typeof other === "number" ? { value: other, exclusive: true } : undefined;
  if (a === undefined || b === undefined) return a ?? b;
  return (upper ? b.value <= a.value : b.value >= a.value) ? b : a;
}

/** The limits of a 64-bit integer, written down (as numbers, 2^63 - 1 and 2^63 are the same). */
function beyondInteger(view: View, key: string, limit: number): boolean {
  const { types } = typesOf(view);
  if (types?.size !== 1 || !types.has("integer")) return false;
  return (/^(?:exclusiveM|m)aximum$/.test(key) && limit >= 2 ** 63) || (/^(?:exclusiveM|m)inimum$/.test(key) && limit <= -(2 ** 63));
}

/** How many values a number format leaves. No format says nothing new over the widest one. */
const NUMBER_FORMATS: Readonly<Record<string, Readonly<Record<string, number>>>> = {
  integer: { int8: 8, int16: 16, int32: 32, int64: 64 },
  number: { float: 32, double: 64 },
};

/** Compares two formats of the same number type; undefined if a format was only added or removed, or isn't about size. */
function numberRange(bt: ReadonlySet<string> | undefined, at: ReadonlySet<string> | undefined, bf: unknown, af: unknown): "same" | "number-format-widened" | "number-format-narrowed" | undefined {
  const type = bt?.size === 1 ? [...bt][0] : undefined;
  const sizes = type !== undefined && at?.size === 1 && at.has(type) ? NUMBER_FORMATS[type] : undefined;
  const size = (f: unknown) => (f === undefined ? 64 : typeof f === "string" ? sizes?.[f] : undefined);
  const b = size(bf);
  const a = size(af);
  if (b === undefined || a === undefined) return undefined;
  if (b === a) return "same";
  return bf === undefined || af === undefined ? undefined : a > b ? "number-format-widened" : "number-format-narrowed";
}

interface Types {
  readonly types: Set<string> | undefined;
  readonly nullable: boolean;
}

/** Declared types without "null"; undefined means any type, none that the layers contradict each other. */
function typesOf(view: View): Types {
  let types = declaredTypes.get(view);
  if (types === undefined) declaredTypes.set(view, (types = combineTypes(view)));
  return types;
}

const declaredTypes = new WeakMap<View, Types>();

/** There are seven types. Of names that are none, a file can have any number, and thousands of schemas can share them. */
const MOST_UNKNOWN_TYPES = 100;
const typeNames = new WeakMap<Node, readonly string[]>();

function namesIn(type: Node): readonly string[] {
  let names = typeNames.get(type);
  if (names === undefined) {
    const all = new Set((type.kind === "array" ? type.items : [type]).flatMap((i) => (i.kind === "scalar" && typeof i.value === "string" ? [i.value] : [])));
    let unknown = 0;
    names = [...all].filter((t) => ALL_TYPES.has(t) || t === "integer" || ++unknown <= MOST_UNKNOWN_TYPES);
    typeNames.set(type, names);
  }
  return names;
}

const enumValues = new WeakMap<Node, readonly string[]>();

/** The values of an `enum`, as JSON text. */
function valuesIn(list: ArrayNode): readonly string[] {
  let values = enumValues.get(list);
  if (values === undefined) enumValues.set(list, (values = list.items.map((i) => json(toValue(i)))));
  return values;
}

function combineTypes(view: View): Types {
  let types: Set<string> | undefined;
  for (const { node: t } of all(view, "type")) {
    const own = new Set(namesIn(t));
    if (own.size === 0) continue;
    own.delete("null");
    if (own.size === 0) continue; // only null
    const before = types;
    types = before === undefined ? own : new Set([...[...before].filter((x) => covered(x, own)), ...[...own].filter((x) => covered(x, before))]);
  }
  return { types, nullable: view.nullable };
}

function covered(type: string, by: ReadonlySet<string>): boolean {
  return by.has(type) || (type === "integer" && by.has("number"));
}

/** Without a copy: thousands of variants can share a long list. */
function allCovered(types: ReadonlySet<string>, by: ReadonlySet<string>): boolean {
  for (const t of types) if (!covered(t, by)) return false;
  return true;
}

const ALL_TYPES: ReadonlySet<string> = new Set(["object", "array", "string", "number", "boolean", "null"]);
const wholeTypes = new WeakMap<View, ReadonlySet<string>>();

/** The types of which a schema accepts every value: it says nothing else about them. The size of a number doesn't count. */
function wholeOf(view: View): ReadonlySet<string> {
  let whole = wholeTypes.get(view);
  if (whole === undefined) {
    const { types, nullable } = typesOf(view);
    const numbers = types !== undefined && [...types].every((t) => covered(t, new Set(["number"])));
    const open = view.lost === undefined && [...view.setting.keys()].every((k) => k === "type" || k === "allOf" || k === "nullable" || k === "default" || k === "deprecated" || (k === "format" && numbers) || k.startsWith("x-") || ANNOTATION_KEYS.has(k));
    // `type: "null"` has no type but null
    const onlyNull = types === undefined && view.setting.has("type");
    whole = !open || view.layers.length === 0 ? new Set() : onlyNull ? new Set(["null"]) : types === undefined ? ALL_TYPES : new Set([...types, ...(nullable ? ["null"] : [])]);
    wholeTypes.set(view, whole);
  }
  return whole;
}

/** The types that both have: an integer is a number too. */
function shared(x: ReadonlySet<string>, y: ReadonlySet<string>): string[] {
  return ["integer", ...ALL_TYPES].filter((t) => covered(t, x) && covered(t, y)); // whatever else a file has for a type
}

const REFUSED = "that more than one variant of its oneOf allows";

function ambiguous(types: ReadonlySet<string>, before: Located, after: Located): SchemaChange {
  // An integer is a number: naming both says nothing more
  const names = [...types].filter((t) => t !== "integer" || !types.has("number")).map((t) => (/^[aeiou]/.test(t) ? `an ${t}` : t === "null" ? t : `a ${t}`));
  return { kind: "constraint-tightened", path: [], detail: `no longer accepts ${names.join(" or ")} ${REFUSED}`, before, after };
}

/** JSON text that is the same whatever order an object's keys are written in. */
export const json = (v: unknown) =>
  typeof v !== "object" || v === null ? JSON.stringify(v) : JSON.stringify(v, (_key, x: unknown) =>
    typeof x === "object" && x !== null && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : x,
  );

/** Compares two schemas structurally, following references on both sides. */
interface Edge {
  readonly prefix: readonly string[];
  readonly b: Located;
  readonly a: Located;
  /** Change kinds to leave out for this pair itself (not its descendants). */
  readonly ignore?: ReadonlySet<string>;
}

/** What comparing one pair of schemas finds: its own changes, and the sub-schema pairs to compare. */
interface PairResult {
  readonly b: Located;
  readonly a: Located;
  readonly local: SchemaChange[];
  readonly children: Edge[];
  /** Pairs that only count together, such as those in `not`: what can't be followed there has to be said too. */
  readonly inside: Edge[];
  /** After a walk through all of them: the children with a change in any part. */
  changed?: readonly Edge[];
  /** Neither of its references can be followed. */
  lost?: { readonly before: Located; readonly after: Located };
  /** False while the pair is being compared: a recursive schema can get back to it. */
  done: boolean;
}

/**
 * Compares two schemas structurally, following references on both sides.
 *
 * Each pair of schemas is compared once (memoized); a pair's result holds only
 * its own changes plus edges to sub-schema pairs. `compare` then walks that
 * pair graph breadth-first, visiting each pair once, so shared and recursive
 * schemas (Stripe's expandable fields) don't multiply work or paths.
 */
export class SchemaDiffer {
  private readonly memo = new PairMemo<PairResult>();
  /** Nested shared components already reported, per direction, across all operations. */
  private readonly anchored = new PairGuard();
  private spareSteps = MIN_STEPS;
  /** Compared components with a `discriminator`: a value can be any schema that extends them with `allOf`. */
  private readonly parents: { readonly b: Located; readonly a: Located; readonly dir: Dir }[] = [];
  /** References that lead nowhere in either version, so that what is behind them wasn't compared. */
  readonly unresolved: { readonly before: Located; readonly after: Located }[] = [];
  private readonly before: ApiGraph;
  private readonly after: ApiGraph;

  constructor(before: ApiGraph, after: ApiGraph) {
    this.before = before;
    this.after = after;
    compareWith(before, after);
    compareWith(after, before);
    for (const graph of [before, after]) for (const doc of graph.documents.values()) this.spareSteps += doc.text.length * STEPS_PER_CHARACTER;
  }

  /** All changes below this pair, each with the shortest property path that reaches it. */
  compare(b0: Located, a0: Located, dir: Dir): SchemaChange[] {
    const out: SchemaChange[] = [];
    const name = this.componentName(derefPure(this.after, a0), this.after);
    // Switching from one component to another is a change of this use only
    const component = name !== undefined && name === this.componentName(derefPure(this.before, b0), this.before) ? { component: name } : {};
    this.walk(b0, a0, dir, true, (local, prefix, anchor) => {
      this.step(local.length * CHANGE_STEP);
      for (const c of local) {
        const path = prefix.length === 0 ? c.path : [...prefix, ...c.path];
        out.push(anchor === undefined ? { ...c, path, ...component } : { ...c, path, anchor });
      }
      return true;
    });
    return out;
  }

  /**
   * Changes in schemas that extend a compared one with `allOf`, where its `discriminator` chooses
   * between them. Nothing has to refer to such a schema, so `compare` doesn't get there.
   */
  extensions(): { readonly dir: Dir; readonly changes: readonly SchemaChange[] }[] {
    const out: { dir: Dir; changes: SchemaChange[] }[] = [];
    const done = new PairGuard();
    const key = (c: SchemaChange) => JSON.stringify([c.kind, c.path, c.detail]);
    for (let parent = this.parents.pop(); parent !== undefined; parent = this.parents.pop()) {
      const { b, a, dir } = parent;
      if (!done.enter(b.node, a.node, dir)) continue;
      const after = namedNextTo(a);
      const own = this.extending(b).flatMap(({ name, loc }) => {
        const now = after.get(name);
        return now === undefined ? [] : [{ name, b: loc, a: now }];
      });
      if (own.length === 0) continue;
      // What changed in the parent has been reported there
      const known = new Set(this.compare(b, a, dir).map(key));
      for (const child of own) {
        this.parents.push({ b: child.b, a: child.a, dir }); // those that extend this one in turn
        if (!this.anchored.enter(child.b.node, child.a.node, dir)) continue;
        const changes = this.compare(child.b, child.a, dir).filter((c) => c.anchor !== undefined || !known.has(key(c)));
        if (changes.length > 0) out.push({ dir, changes: changes.map((c) => ({ ...c, anchor: c.anchor ?? child.name })) });
      }
    }
    return out;
  }

  private readonly families = new WeakMap<Node, Map<Node, { readonly name: string; readonly loc: Located }[]>>();

  /** The schemas next to a named one, in the base revision, that have it in their `allOf`. */
  private extending(parent: Located): readonly { readonly name: string; readonly loc: Located }[] {
    const container = at(parent.doc.root, parent.pointer.slice(0, -1));
    if (container === undefined || parent.pointer.length === 0) return [];
    let family = this.families.get(container);
    if (family === undefined) {
      this.families.set(container, (family = new Map()));
      for (const [name, loc] of namedNextTo(parent)) {
        const allOf = get(loc.node, "allOf");
        if (allOf?.kind !== "array") continue;
        for (const [i, item] of allOf.items.entries()) {
          if (refOf(item) === undefined) continue;
          const base = derefPure(this.before, child(loc, ["allOf", i], item)).node;
          const others = family.get(base);
          if (others === undefined) family.set(base, [{ name, loc }]);
          else others.push({ name, loc });
        }
      }
    }
    return family.get(parent.node) ?? [];
  }

  /** True if anything below this pair changed. */
  hasChanges(b0: Located, a0: Located, dir: Dir, ignore?: ReadonlySet<string>): boolean {
    let known = this.verdicts.get(ignore);
    if (known === undefined) this.verdicts.set(ignore, (known = new PairMemo()));
    /** The pairs on the way, each with the one that led to it. */
    interface Item { readonly b: Located; readonly a: Located; readonly from: Item | undefined; readonly ignore?: ReadonlySet<string> | undefined }
    const items: Item[] = [{ b: b0, a: a0, from: undefined }];
    const same: PairResult[] = [];
    const seen = new PairGuard();
    let complete = true;
    for (const item of items) {
      this.step(CHEAP_STEP);
      const r = this.pair(item.b, item.a, dir);
      const verdict = known.get(r.b.node, r.a.node, dir);
      if (verdict?.changed === false) continue;
      if (verdict?.changed === true && item.ignore === undefined) {
        this.markChanged(known, item.from, dir);
        known.set(derefPure(this.before, b0).node, derefPure(this.after, a0).node, dir, { changed: true });
        return true;
      }
      // Two addresses that can't be followed: nothing says that they are the same
      const otherPlace = r.lost !== undefined && toValue(r.lost.before.node) !== toValue(r.lost.after.node);
      if (otherPlace || r.local.some((c) => ignore?.has(c.kind) !== true && item.ignore?.has(c.kind) !== true)) {
        this.markChanged(known, item, dir);
        return true;
      }
      if (!seen.enter(r.b.node, r.a.node)) continue;
      // It is being compared at the moment: what it is made of isn't all known
      if (!r.done) complete = false;
      if (item.ignore === undefined) same.push(r);
      for (const e of r.children) items.push({ b: e.b, a: e.a, from: item, ignore: e.ignore });
    }
    if (complete) for (const r of same) known.set(r.b.node, r.a.node, dir, { changed: false });
    return false;
  }

  /** What `hasChanges` found, by the kinds that it ignored. Many schemas can lead to the same ones. */
  private readonly verdicts = new Map<ReadonlySet<string> | undefined, PairMemo<{ readonly changed: boolean }>>();

  private markChanged(known: PairMemo<{ readonly changed: boolean }>, last: { readonly b: Located; readonly a: Located; readonly from: unknown } | undefined, dir: Dir): void {
    for (let i = last; i !== undefined; i = i.from as typeof last) known.set(derefPure(this.before, i.b).node, derefPure(this.after, i.a).node, dir, { changed: true });
  }

  private step(cost: number): void {
    this.spareSteps -= cost;
    if (this.spareSteps < 0) throw new DiffProblem("the schemas have too many different variants or allOf members to compare each with each other");
  }

  private walk(
    b0: Located,
    a0: Located,
    dir: Dir,
    anchoring: boolean,
    visit: (local: readonly SchemaChange[], prefix: readonly string[], anchor: string | undefined) => boolean,
  ): void {
    const seen = new PairGuard();
    const visited: PairResult[] = [];
    /** Which pairs lead to one, also when it was seen before. */
    const from = new Map<PairResult, PairResult[]>();
    type Item = { parent?: PairResult; b: Located; a: Located; prefix: readonly string[]; anchor: string | undefined; depth: number; ignore?: ReadonlySet<string> };
    let queue: Item[] = [{ b: b0, a: a0, prefix: [], anchor: undefined, depth: 0 }];
    while (queue.length > 0) {
      const next: Item[] = [];
      for (const item of queue) {
        this.step(CHEAP_STEP);
        const r = this.pair(item.b, item.a, dir);
        if (anchoring && item.parent !== undefined) {
          const others = from.get(r);
          if (others === undefined) from.set(r, [item.parent]);
          else others.push(item.parent);
        }
        if (!seen.enter(r.b.node, r.a.node)) continue;
        if (anchoring) {
          if (this.unchanged.get(r.b.node, r.a.node, dir) === true) continue;
          this.step(WALK_STEP);
        }
        this.note(r, dir);
        if (anchoring && get(r.b.node, "discriminator") !== undefined) this.parents.push({ b: r.b, a: r.a, dir });
        let { prefix, anchor } = item;
        const name = anchoring && item.depth > 0 ? this.componentName(r.a, this.after) : undefined;
        if (name !== undefined) {
          if (!this.anchored.enter(r.b.node, r.a.node, dir)) continue; // reported from an earlier operation
          prefix = [];
          anchor = name;
        }
        const ignore = item.ignore;
        const local = ignore === undefined ? r.local : r.local.filter((c) => !ignore.has(c.kind));
        if (anchoring) visited.push(r);
        if (!visit(local, prefix, anchor)) return;
        for (const e of anchoring ? (r.changed ?? r.children) : r.children) {
          next.push({ ...(anchoring ? { parent: r } : {}), b: e.b, a: e.a, prefix: [...prefix, ...e.prefix], anchor, depth: item.depth + 1, ...(e.ignore ? { ignore: e.ignore } : {}) });
        }
      }
      queue = next;
    }
    // The next schema that shares these only has to follow the ways to a change
    const changed = new Set(visited.filter((r) => r.local.length > 0));
    for (const r of changed) for (const parent of from.get(r) ?? []) changed.add(parent); // a set goes on with what is added
    for (const r of visited) {
      if (!changed.has(r)) this.unchanged.set(r.b.node, r.a.node, dir, true);
      else r.changed ??= r.children.filter((e) => changed.has(this.pair(e.b, e.a, dir)));
    }
  }

  /** Pairs without a change in any part, or only in named schemas that were reported: thousands of schemas can share them. */
  private readonly unchanged = new PairMemo<true>();

  private readonly noted = new PairGuard();

  /** Keeps the references that lead nowhere. Only of pairs that belong together: to match variants, others are compared as well. */
  private note(pair: PairResult, dir: Dir): void {
    if (!this.noted.enter(pair.b.node, pair.a.node, dir)) return;
    if (pair.lost !== undefined) this.unresolved.push(pair.lost);
    const left = [...pair.inside];
    for (let e = left.pop(); e !== undefined; e = left.pop()) {
      this.step(CHEAP_STEP);
      const r = this.pair(e.b, e.a, dir);
      if (!this.noted.enter(r.b.node, r.a.node, `in ${dir}`)) continue;
      if (r.lost !== undefined) this.unresolved.push(r.lost);
      left.push(...r.children, ...r.inside);
    }
  }

  /** Name of a reusable schema: components/schemas/<name>, or the root (or top-level key) of another file. */
  private componentName(loc: Located, graph: ApiGraph): string | undefined {
    const p = loc.pointer;
    if (p.length === 3 && p[0] === "components" && p[1] === "schemas") return String(p[2]);
    if (loc.doc.uri !== graph.entry?.uri && p.length <= 1) {
      const file = loc.doc.uri.split("/").pop() ?? loc.doc.uri;
      return p.length === 0 ? file : `${file}#/${String(p[0])}`;
    }
    return undefined;
  }

  private pair(b0: Located, a0: Located, dir: Dir): PairResult {
    const b = derefPure(this.before, b0);
    const a = derefPure(this.after, a0);
    const hit = this.memo.get(b.node, a.node, dir);
    if (hit !== undefined) return hit;
    this.step(1);
    const result: PairResult = { b, a, local: [], children: [], inside: [], done: false };
    this.memo.set(b.node, a.node, dir, result);
    this.fill(result, dir);
    result.done = true;
    return result;
  }

  private fill(result: PairResult, dir: Dir): void {
    const { b, a, local, children, inside } = result;
    const bFalse = b.node.kind === "scalar" && b.node.value === false;
    const aFalse = a.node.kind === "scalar" && a.node.value === false;
    if (bFalse || aFalse) {
      if (!bFalse) local.push({ kind: "type-narrowed", path: [], detail: "no longer accepts any value (schema became false)", before: b, after: a });
      else if (!aFalse) local.push({ kind: "type-widened", path: [], detail: "accepts values again (schema was false)", before: b, after: a });
      return;
    }
    const bv = viewOf(this.before, b);
    const av = viewOf(this.after, a);
    if ((bv.lost === undefined) !== (av.lost === undefined)) {
      // Comparing would report everything behind the reference as removed, or as new once it is repaired
      if (av.lost !== undefined) local.push({ kind: "reference-lost", path: [], detail: av.lost.detail, before: b, after: av.lost.loc });
      return;
    }
    if (bv.lost !== undefined && av.lost !== undefined) result.lost = { before: bv.lost.loc, after: av.lost.loc };
    this.compareViews(bv, av, b, a, dir, result);
  }

  /** Declared types; for an untyped oneOf/anyOf, the union of its variants' types. */
  private typesWithVariants(graph: ApiGraph, start: View): Types {
    /** Each view once: the variants can share schemas, and be a circle. In a circle nothing says which types there are. */
    const known = this.variantTypes;
    interface Frame { readonly view: View; readonly own: Types; readonly variants: { readonly node: ArrayNode; readonly loc: Located }; next: number; readonly types: Set<string>; nullable: boolean }
    const frames: Frame[] = [];
    const enter = (view: View): void => {
      const own = typesOf(view);
      known.set(view, own);
      if (own.types !== undefined) return;
      const variants = first(view, "oneOf") ?? first(view, "anyOf");
      if (variants?.node.kind !== "array" || variants.node.items.length === 0) return;
      const shared = this.unionTypes.get(variants.node);
      if (shared === undefined) frames.push({ view, own, variants: { node: variants.node, loc: variants.loc }, next: 0, types: new Set(), nullable: false });
      else if (shared.types !== undefined) known.set(view, { types: shared.types, nullable: own.nullable || shared.nullable });
    };
    if (!known.has(start)) enter(start);
    for (let f = frames.at(-1); f !== undefined; f = frames.at(-1)) {
      const item = f.variants.node.items[f.next];
      if (item === undefined) {
        this.unionTypes.set(f.variants.node, { types: f.types, nullable: f.nullable });
        known.set(f.view, { types: f.types, nullable: f.own.nullable || f.nullable });
        frames.pop();
        continue;
      }
      const view = viewOf(graph, derefPure(graph, child(f.variants.loc, [f.next], item)));
      const t = known.get(view);
      if (t === undefined) {
        enter(view);
        continue; // and look at it again when it is known
      }
      if (t.types === undefined) {
        this.unionTypes.set(f.variants.node, { types: undefined, nullable: false });
        frames.pop(); // an untyped variant allows anything
        continue;
      }
      for (const x of t.types) f.types.add(x);
      f.nullable ||= t.nullable;
      f.next++;
    }
    return known.get(start) as Types;
  }

  private readonly variantTypes = new WeakMap<View, Types>();
  /** By the list of variants: thousands of schemas can share it. */
  private readonly unionTypes = new WeakMap<Node, Types>();
  private readonly unions = new PairMemo<ReturnType<typeof matchVariants<Variant>>>();

  /** Whether `anyOf` or `oneOf` only says which types there are, which `type: [string, integer]` says too. With `told`, the types that a `oneOf` has twice were reported. */
  private onlyTypes(graph: ApiGraph, view: View, union: { readonly node: Node; readonly loc: Located }, told = false): boolean {
    if (view.setting.has("type") || union.node.kind !== "array" || all(view, "oneOf").length + all(view, "anyOf").length > 1) return false;
    const seen = new Set<string>();
    const exclusive = union.loc.pointer.at(-1) === "oneOf" && !told;
    return union.node.items.every((item, i) => {
      const { node } = derefPure(graph, child(union.loc, [i], item));
      if (node.kind !== "object" || node.entries.some((e) => e.key === "$ref" || (e.key !== "type" && !ANNOTATION_KEYS.has(e.key)))) return false;
      const type = toValue(get(node, "type") ?? node);
      const names = (Array.isArray(type) ? type : [type]).filter((t) => typeof t === "string");
      // A value that two variants of a `oneOf` allow isn't allowed
      const twice = exclusive && names.some((t) => seen.has(t) || (t === "integer" && seen.has("number")) || (t === "number" && seen.has("integer")));
      for (const t of names) seen.add(t);
      return names.length > 0 && !twice;
    });
  }

  /** The types whose values two variants of a `oneOf` allow. One of them has to allow every value, otherwise nobody can tell. */
  private overlap(graph: ApiGraph, x: View, y: View): string[] {
    if (x.lost !== undefined || y.lost !== undefined) return [];
    const [xs, ys] = [wholeOf(x), wholeOf(y)];
    if (xs.size === 0 && ys.size === 0) return [];
    const typesIn = (v: View, whole: ReadonlySet<string>) => (whole.size > 0 ? whole : (this.typesWithVariants(graph, v).types ?? new Set<string>()));
    return shared(typesIn(x, xs), typesIn(y, ys));
  }

  private readonly refusedBy = new WeakMap<Node, ReadonlySet<string>>();

  /** The types whose values a `oneOf` refuses, as two of its variants allow all of them. */
  private refused(graph: ApiGraph, view: View): ReadonlySet<string> {
    const out = new Set<string>();
    for (const { node, loc } of all(view, "oneOf")) {
      let refused = this.refusedBy.get(node) as Set<string> | undefined;
      if (refused === undefined) {
        this.refusedBy.set(node, (refused = new Set()));
        const seen = new Set<string>();
        for (const [i, item] of (node.kind === "array" ? node.items : []).entries()) {
          const whole = wholeOf(viewOf(graph, derefPure(graph, child(loc, [i], item))));
          if (whole.size === 0) continue;
          for (const t of shared(whole, seen)) refused.add(t);
          for (const t of whole) seen.add(t);
        }
      }
      for (const t of refused) out.add(t);
    }
    return out;
  }

  /** Whether each value that the schema allows also fits the `anyOf`: one of its variants asks for nothing that the schema doesn't. */
  private implies(view: View, own: Types, graph: ApiGraph, union: { readonly node: Node; readonly loc: Located }): boolean {
    if (union.loc.pointer.at(-1) !== "anyOf" || union.node.kind !== "array") return false;
    return union.node.items.some((item, i) => {
      const variant = viewOf(graph, derefPure(graph, child(union.loc, [i], item)));
      if (variant.lost !== undefined || variant.layers.length === 0) return false;
      if (![...variant.setting.keys()].every((k) => k === "type" || k === "required" || k === "nullable" || k.startsWith("x-") || ANNOTATION_KEYS.has(k))) return false;
      const { types, nullable } = typesOf(variant);
      const typed = types === undefined ? !variant.setting.has("type") : own.types !== undefined && [...own.types].every((t) => covered(t, types)) && (nullable || !own.nullable);
      return typed && [...variant.required].every((name) => view.required.has(name));
    });
  }

  /**
   * b → oneOf/anyOf [b, …] or the reverse. Returns true when handled: the
   * matching variant is compared with the other side and the rest are reported
   * as added or removed variants.
   */
  private wrapping(bv: View, av: View, b: Located, a: Located, dir: Dir, out: SchemaChange[], children: Edge[]): boolean {
    const variantsOf = (v: View) => first(v, "oneOf") ?? first(v, "anyOf");
    const bvars = variantsOf(bv);
    const avars = variantsOf(av);
    const bHas = bvars?.node.kind === "array";
    const aHas = avars?.node.kind === "array";
    if (bHas === aHas) return false;
    const wrapped = aHas;
    const list = (wrapped ? avars : bvars) as { node: Node; loc: Located };
    const graph = wrapped ? this.after : this.before;
    const single = wrapped ? b : a;
    if (list.node.kind !== "array") return false;
    const kw = String(list.loc.pointer[list.loc.pointer.length - 1]);
    const items = list.node.items.map((n, i) => ({ i, loc: derefPure(graph, child(list.loc, [i], n)), raw: n }));
    const samePlace = (x: Located) => x.pointer.join("/") === single.pointer.join("/") && x.pointer.length > 0;
    const match =
      items.find((x) => samePlace(x.loc)) ??
      // `nullable` often sits on the wrapper rather than the variant (Stripe's expandable fields)
      items.find((x) => (wrapped ? !this.hasChanges(single, x.loc, dir, NULLABILITY) : !this.hasChanges(x.loc, single, dir, NULLABILITY)));
    if (match === undefined) return false;
    const kept = viewOf(graph, match.loc);
    const keptFormat = first(kept, "format")?.node;
    const keptFormatValue = keptFormat === undefined ? undefined : toValue(keptFormat);
    const keptTypes = typesOf(kept).types;
    const refused = new Set<string>();
    for (const x of items) {
      if (x === match) continue;
      const variant = viewOf(graph, x.loc);
      if (wrapped && kw === "oneOf") for (const t of this.overlap(graph, kept, variant)) refused.add(t);
      // All of its values are also values of the schema that is still there, or was there before
      const { types } = this.typesWithVariants(graph, variant);
      const variantFormat = first(variant, "format")?.node;
      const variantFormatValue = variantFormat === undefined ? undefined : toValue(variantFormat);
      // Every integer is a `double` too
      const fits = keptFormatValue === undefined || keptFormatValue === variantFormatValue || ["same", "number-format-widened"].includes(numberRange(types, keptTypes, variantFormatValue, keptFormatValue) ?? "") || (keptFormatValue === "double" && types?.has("number") === false);
      if (variant.lost === undefined && types !== undefined && types.size > 0 && fits && allCovered(types, wholeOf(kept))) continue;
      const name = refName(refOf(x.raw) ?? `#${x.i}`) ?? `variant ${x.i + 1}`;
      out.push(
        wrapped
          ? { kind: "variant-added", path: [], detail: `can now also be the ${kw} ${name}`, before: b, after: x.loc }
          : { kind: "variant-removed", path: [], detail: `can no longer be the ${kw} ${name}`, before: x.loc, after: a },
      );
    }
    // Nullability is decided by the whole union (wrapper `nullable` or a null variant)
    const { types: accepted, nullable: bn } = this.typesWithVariants(this.before, bv);
    const lost = accepted === undefined ? refused : new Set(shared(refused, new Set([...accepted, ...(bn ? ["null"] : [])])));
    if (lost.size > 0) out.push(ambiguous(lost, b, list.loc));
    const an = this.typesWithVariants(this.after, av).nullable;
    if (!bn && an && !refused.has("null")) out.push({ kind: "nullable-added", path: [], detail: "can now be null", before: b, after: a });
    if (bn && !an) out.push({ kind: "nullable-removed", path: [], detail: "can no longer be null", before: b, after: a });
    children.push(wrapped ? { prefix: [], b, a: match.loc, ignore: NULLABILITY } : { prefix: [], b: match.loc, a, ignore: NULLABILITY });
    return true;
  }

  /** Pairs for a property that `allOf` members can define several times. */
  private definitions(name: string, b: readonly Located[], a: readonly Located[], dir: Dir): Edge[] {
    const prefix = [name];
    if (b.length === 1 && a.length === 1) return [{ prefix, b: b[0] as Located, a: a[0] as Located }];
    // One more or less: compare what they mean together
    if (b.length !== a.length) return [{ prefix, b: b.length === 1 ? (b[0] as Located) : combine(b), a: a.length === 1 ? (a[0] as Located) : combine(a) }];
    // The members can be in another order
    const left = [...a];
    const rest: Located[] = [];
    const edges: Edge[] = [];
    for (const x of b) {
      const same = left.findIndex((y) => !this.hasChanges(x, y, dir));
      if (same === -1) rest.push(x);
      // Still compared: in a recursive schema, a change may not have been found yet
      else edges.push({ prefix, b: x, a: left.splice(same, 1)[0] as Located });
    }
    return [...edges, ...rest.map((x, i) => ({ prefix, b: x, a: left[i] as Located }))];
  }

  private readonly pairsOfPlaces = new Map<string, { readonly pairs: readonly Edge[]; readonly other: boolean }>();

  /** The places that two `$dynamicRef`s can lead to: by where they are. If all of them moved, in order.
   * With `other`, some are gone and others are new, and nothing says whether one became the other. */
  private placePairs(before: readonly Dynamic[], after: readonly Dynamic[], dir: Dir): { readonly pairs: readonly Edge[]; readonly other: boolean } {
    const key = JSON.stringify([dir, ...[before, after].map((all) => all.map((d) => d.key))]);
    let known = this.pairsOfPlaces.get(key);
    if (known === undefined) {
      const place = (graph: ApiGraph) => {
        const entry = graph.entry?.uri ?? "";
        const folder = entry.slice(0, entry.lastIndexOf("/") + 1);
        return (l: Located) => ({ l, at: `${l.doc.uri === entry ? "" : l.doc.uri.startsWith(folder) ? l.doc.uri.slice(folder.length) : l.doc.uri}#${encodePointer(l.pointer)}` });
      };
      const found = matchBy(before.flatMap((d) => d.targets).map(place(this.before)), after.flatMap((d) => d.targets).map(place(this.after)), (x) => x.at);
      const matched = found.matched.map(([x, y]): [Located, Located] => [x.l, y.l]);
      const [removed, added] = [found.removed.map((x) => x.l), found.added.map((x) => x.l)];
      const moved = (matched.length > 0 ? [] : removed.slice(0, added.length)).map((x, i): [Located, Located] => [x, added[i] as Located]);
      this.pairsOfPlaces.set(key, (known = {
        pairs: [...matched, ...moved].map(([b, a]) => ({ prefix: [], b, a })),
        other: matched.length > 0 && removed.length > 0 && added.some((y) => !removed.some((x) => !this.hasChanges(x, y, dir))),
      }));
    }
    return known;
  }

  /** By the value as JSON text: thousands of schemas can share a long list. */
  private readonly oldValues = new Map<string, Details>();
  private readonly newValues = new Map<string, Details>();

  /** The value that an enum lost or got, or the whole list. */
  private enumDetails(side: "before" | "after", text: string, view: View): Details {
    if (text.length > MOST_DETAIL) return {};
    if (text.includes("null") && [...all(view, "enum"), ...all(view, "const")].some(({ node }) => hasInfinite(node))) return {};
    const known = side === "before" ? this.oldValues : this.newValues;
    let details = known.get(text);
    if (details === undefined) {
      const value: unknown = JSON.parse(text);
      known.set(text, (details = side === "before" ? detailsOf("enum", value, undefined) : detailsOf("enum", undefined, value)));
    }
    return details;
  }

  private compareViews(bv: View, av: View, b: Located, a: Located, dir: Dir, result: PairResult): void {
    const { local: out, children, inside } = result;
    /** `key` is the keyword that the change is in: the `allOf` member that sets it is the place to look. */
    const add = (kind: string, detail: string, key?: string, details: Details = {}) => {
      const at = (v: View, whole: Located, key: string | undefined) => (key === undefined ? undefined : changedLayer(v, v === bv ? av : bv, key)) ?? whole;
      out.push({ kind, path: [], detail, before: at(bv, b, key), after: at(av, a, key), ...details });
    };
    const values = (key: string) => valuesOf(bv, av, key);

    // A schema that became one of several places, or the other way round: each has to fit
    const placed = (v: View, graph: ApiGraph) => {
      const [only] = v.layers;
      const plain = v.layers.length === 1 && only?.node.kind === "object" && only.node.entries.every((e) => e.key === "$dynamicRef" || ANNOTATION_KEYS.has(e.key));
      const found = plain ? dynamicOf(graph, only as Located) : undefined;
      return found?.several === true ? found.targets : undefined;
    };
    const [from, to] = [placed(bv, this.before), placed(av, this.after)];
    if ((from === undefined) !== (to === undefined) && !(from === undefined ? bv : av).setting.has("$dynamicRef")) {
      for (const x of from ?? to ?? []) {
        this.step(DYNAMIC_STEP);
        children.push(from !== undefined ? { prefix: [], b: x, a } : { prefix: [], b, a: x });
      }
      return;
    }

    for (const v of [bv, av]) for (const { node } of [...all(v, "oneOf"), ...all(v, "anyOf")]) this.step((node.kind === "array" ? node.items.length : 0) * SHARED_VARIANT_STEP);
    // Wrapping a schema in oneOf/anyOf (or unwrapping it) is a variant change, not a rewrite
    if (this.wrapping(bv, av, b, a, dir, out, children)) return;

    // Types and null
    const bt = this.typesWithVariants(this.before, bv);
    const at = this.typesWithVariants(this.after, av);
    if (bt.types !== undefined || at.types !== undefined) {
      const list = (s: Set<string> | undefined) => (s === undefined ? "any type" : [...s].join(" or "));
      if (bt.types === undefined) add("type-narrowed", `now only allows ${list(at.types)} (was any type)`);
      else if (at.types === undefined) add("type-widened", `now allows any type (was ${list(bt.types)})`);
      else {
        const removed = [...bt.types].filter((t) => !covered(t, at.types as Set<string>));
        const added = [...at.types].filter((t) => !covered(t, bt.types as Set<string>));
        if (at.types.size === 0 && bt.types.size > 0) add("type-changed", `no longer allows any value: the parts of its allOf have different types (was ${list(bt.types)})`, "type");
        else if (removed.length > 0 && added.length > 0) add("type-changed", `changed type from ${list(bt.types)} to ${list(at.types)}`, "type");
        else if (removed.length > 0) add("type-narrowed", `no longer allows ${removed.join(" or ")}`, "type");
        else if (added.length > 0) add("type-widened", `now also allows ${added.join(" or ")}`, "type");
      }
      if (bt.types !== undefined && at.types !== undefined) {
        const key = (v: View) => ["nullable", "x-nullable"].find((k) => first(v, k) !== undefined) ?? "type";
        if (!bt.nullable && at.nullable && !this.refused(this.after, av).has("null")) add("nullable-added", "can now be null", key(av));
        else if (bt.nullable && !at.nullable) add("nullable-removed", "can no longer be null", key(bv));
      }
    }

    // A value that two variants of a `oneOf` allow isn't allowed
    const refused = this.refused(this.after, av);
    if (refused.size > 0) {
      const before = this.refused(this.before, bv);
      const accepted = bt.types === undefined ? undefined : new Set([...bt.types, ...(bt.nullable ? ["null"] : [])]);
      const lost = (accepted === undefined ? [...refused] : shared(refused, accepted)).filter((t) => !covered(t, before));
      if (lost.length > 0) out.push(ambiguous(new Set(lost), b, first(av, "oneOf")?.loc ?? a));
    }

    // Enums (3.1 `const` is a one-value enum)
    const enumOf = (v: View): string[] | undefined => {
      const lists = all(v, "enum").flatMap(({ node }) => (node.kind === "array" ? [valuesIn(node)] : []));
      for (const values of lists) this.step(values.length * CHEAP_STEP); // thousands of schemas can share a long list
      // Only null
      for (const { node } of all(v, "type")) if (namesIn(node).length === 1 && namesIn(node)[0] === "null") lists.push(["null"]);
      for (const { node } of all(v, "const")) lists.push([json(toValue(node))]);
      return lists.length === 0 ? undefined : [...lists.reduce((x, y) => { const both = new Set(y); return x.filter((value) => both.has(value)); })];
    };
    // true and false are all there is, so a list of both says nothing
    const allBooleans = (values: readonly string[], v: View, { types, nullable }: Types) =>
      types?.size === 1 && types.has("boolean") && values.includes("true") && values.includes("false") && (!nullable || values.includes("null") || scalar(v, "nullable") === true || scalar(v, "x-nullable") === true);
    let be = enumOf(bv);
    let ae = enumOf(av);
    if (ae === undefined && be !== undefined && allBooleans(be, bv, bt)) be = undefined;
    if (be === undefined && ae !== undefined && allBooleans(ae, av, at)) ae = undefined;
    // With `nullable: true`, null is meant even if the enum doesn't list it
    for (const [own, view, other] of [[be, bv, ae], [ae, av, be]] as const) {
      if (own !== undefined && other?.includes("null") === true && !own.includes("null") && (scalar(view, "nullable") === true || scalar(view, "x-nullable") === true)) own.push("null");
    }
    if (be !== undefined && ae !== undefined) {
      const as = new Set(ae);
      const bs = new Set(be);
      for (const v of be) if (!as.has(v)) add("enum-value-removed", `no longer allows the value ${v}`, "enum", this.enumDetails("before", v, bv));
      for (const v of ae) if (!bs.has(v)) add("enum-value-added", `now allows the value ${v}`, "enum", this.enumDetails("after", v, av));
    } else if (be === undefined && ae !== undefined) add("enum-added", `is now restricted to ${ae.join(", ")}`, "enum", this.enumDetails("after", `[${ae.join()}]`, av));
    else if (be !== undefined && ae === undefined) add("enum-removed", `is no longer restricted to ${be.join(", ")}`, "enum", this.enumDetails("before", `[${be.join()}]`, bv));

    // Constraints
    const counted = first(bv, "contains") !== undefined && first(av, "contains") !== undefined;
    const num = (v: View, key: string) => {
      const x = scalar(v, key);
      if (key === "minContains") return !counted ? undefined : typeof x === "number" ? x : 1; // what it is without the keyword
      if (typeof x !== "number" || beyondInteger(v, key, x)) return undefined;
      return x <= 0 && AT_LEAST_ZERO.has(key) ? undefined : x;
    };
    const bound = (key: string, upper: boolean) => {
      const x = num(bv, key);
      const y = num(av, key);
      if (x === y) return;
      const tighter = x === undefined || (y !== undefined && (upper ? y < x : y > x));
      const desc = y === undefined ? `${key} ${x} was removed` : x === undefined ? `${key} ${y} was added` : `${key} changed from ${x} to ${y}`;
      add(tighter ? "constraint-tightened" : "constraint-loosened", desc, key, values(key));
    };
    const sameLimit = (upper: boolean) => json(limitOf(bv, upper)) === json(limitOf(av, upper));
    const written = new Set([...(sameLimit(true) ? ["maximum", "exclusiveMaximum"] : []), ...(sameLimit(false) ? ["minimum", "exclusiveMinimum"] : [])]);
    for (const key of UPPER) if (!written.has(key)) bound(key, true);
    for (const key of LOWER) if (!written.has(key)) bound(key, false);
    for (const [key, upper] of [["exclusiveMaximum", true], ["exclusiveMinimum", false]] as const) {
      const x = scalar(bv, key);
      const y = scalar(av, key);
      if (x === y || written.has(key)) continue;
      if (typeof x === "number" || typeof y === "number") bound(key, upper);
      else if (y === true) add("constraint-tightened", `${key} was set`, undefined, values(key));
      else if (x === true) add("constraint-loosened", `${key} was unset`, undefined, values(key));
    }
    const bu = scalar(bv, "uniqueItems") === true;
    const au = scalar(av, "uniqueItems") === true;
    if (!bu && au) add("constraint-tightened", "now requires unique items", undefined, values("uniqueItems"));
    else if (bu && !au) add("constraint-loosened", "no longer requires unique items", undefined, values("uniqueItems"));
    const bm = num(bv, "multipleOf");
    const am = num(av, "multipleOf");
    if (bm !== am) {
      const divides = (x: number, y: number) => Math.abs(x / y - Math.round(x / y)) < 1e-9;
      // Looser when the new divisor divides the old one; tighter when the old divides the new one
      const kind =
        am === undefined || (bm !== undefined && divides(bm, am))
          ? "constraint-loosened"
          : bm === undefined || divides(am, bm)
            ? "constraint-tightened"
            : "constraint-changed";
      add(kind, `multipleOf changed from ${bm ?? "none"} to ${am ?? "none"}`, undefined, values("multipleOf"));
    }

    // Pattern, format, default, deprecated, discriminator
    const bp = scalar(bv, "pattern") || undefined; // an empty pattern matches everything
    const ap = scalar(av, "pattern") || undefined;
    if (bp !== ap) {
      if (bp === undefined) add("pattern-added", `must now match ${json(ap)}`, undefined, values("pattern"));
      else if (ap === undefined) add("pattern-removed", `no longer has to match ${json(bp)}`, undefined, values("pattern"));
      else add("pattern-changed", `pattern changed from ${json(bp)} to ${json(ap)}`, undefined, values("pattern"));
    }
    const bf = scalar(bv, "format");
    const af = scalar(av, "format");
    // The old and the new type have nothing in common: that is reported, and the format belongs to the type
    const otherType = bt.types !== undefined && at.types !== undefined && ![...bt.types].some((t) => covered(t, at.types as Set<string>)) && ![...at.types].some((t) => covered(t, bt.types as Set<string>));
    if (bf !== af && !otherType) {
      const range = numberRange(bt.types, at.types, bf, af);
      if (range === "same") add("number-format-described", bf === undefined ? `now has format ${json(af)}` : af === undefined ? `no longer has format ${json(bf)}` : `format changed from ${json(bf)} to ${json(af)}`, "format", values("format"));
      else if (range !== undefined) add(range, `format changed from ${json(bf)} to ${json(af)}`, "format", values("format"));
      else if (bf === undefined) add("format-added", `now has format ${json(af)}`, undefined, values("format"));
      else if (af === undefined) add("format-removed", `no longer has format ${json(bf)}`, undefined, values("format"));
      else add("format-changed", `format changed from ${json(bf)} to ${json(af)}`, undefined, values("format"));
    }
    for (const [kw, holds] of Object.entries(GENERIC_KEYWORDS)) {
      const m = pairUp(all(bv, kw), all(av, kw), (x) => json(IF_THEN.has(kw) ? [...IF_THEN].map((k) => valueAt(x.layer, k)) : toValue(x.node)));
      if (m.added.length > 0) add("constraint-tightened", `${kw} was added`, kw);
      if (m.removed.length > 0) add("constraint-loosened", `${kw} was removed`, kw);
      for (const [x, y] of m.pairs) {
        const changed = (detail: string) => out.push({ kind: "constraint-changed", path: [], detail, before: x.layer, after: y.layer });
        const pairs = holds === "value" ? undefined : schemaPairs(kw, x.loc, y.loc);
        if (pairs === undefined) {
          if (json(toValue(x.node)) !== json(toValue(y.node))) changed(`${kw} changed`);
        } else if (holds === "condition" || holds === "conditions") {
          if (pairs.some((e) => this.hasChanges(e.b, e.a, dir))) changed(`changed its \`${kw}\` condition`);
          inside.push(...pairs);
        } else children.push(...pairs);
      }
    }
    const bx = first(bv, "x-extensible-enum")?.node;
    const ax = first(av, "x-extensible-enum")?.node;
    if (bx?.kind === "array" && ax?.kind === "array") {
      const as = new Set(ax.items.map((i) => json(toValue(i))));
      for (const i of bx.items) {
        const v = json(toValue(i)) as string;
        if (!as.has(v)) add("enum-value-removed", `no longer allows the value ${v} (x-extensible-enum)`, undefined, v.length > MOST_DETAIL ? {} : detailsOf("x-extensible-enum", toValue(i), undefined));
      }
    }
    const bd = json(scalar(bv, "default"));
    const ad = json(scalar(av, "default"));
    if (bd !== ad) add("default-changed", `default changed from ${bd ?? "none"} to ${ad ?? "none"}`, undefined, values("default"));
    if (scalar(bv, "deprecated") !== true && scalar(av, "deprecated") === true) add("schema-deprecated", "was marked deprecated");
    // `defaultMapping` (3.2) on one side only documents what was undefined before
    const discriminator = (v: View, other: View) => {
      const { defaultMapping: fallback, mapping, ...others } = named(scalar(v, "discriminator"));
      // By name: the address is another one when a component moves to a file
      const name = (x: unknown) => (typeof x === "string" ? baseName(x) : x);
      const defaultMapping = name(fallback);
      const rest = typeof mapping === "object" && mapping !== null ? { ...others, mapping: Object.fromEntries(Object.entries(mapping).map(([k, x]) => [k, name(x)])) } : { ...others, mapping };
      const both = defaultMapping !== undefined && get(first(other, "discriminator")?.node, "defaultMapping") !== undefined;
      return first(v, "discriminator") === undefined ? undefined : json(both ? { ...rest, defaultMapping } : rest);
    };
    const bdisc = discriminator(bv, av);
    const adisc = discriminator(av, bv);
    if (bdisc !== adisc && bdisc !== undefined && adisc !== undefined) add("discriminator-changed", "discriminator changed");

    // Properties
    const visible = (v: View, name: string, loc: Located) => {
      const g = v === bv ? this.before : this.after;
      const pv = viewOf(g, derefPure(g, loc));
      if (dir === "input" && scalar(pv, "readOnly") === true) return "read-only";
      if (dir !== "input" && scalar(pv, "writeOnly") === true) return "write-only";
      void name;
      return "visible";
    };
    for (const [name, bl] of bv.properties) {
      const al = av.properties.get(name);
      const bvis = visible(bv, name, bl);
      if (al === undefined) {
        if (bvis !== "visible") continue;
        const req = bv.required.has(name);
        const deprecated = scalar(viewOf(this.before, derefPure(this.before, bl)), "deprecated") === true;
        const kind = deprecated ? "deprecated-property-removed" : req ? "required-property-removed" : "optional-property-removed";
        if (kind !== "deprecated-property-removed" && dir !== "output" && closed(av)) {
          out.push({ kind: "property-no-longer-accepted", path: [name], detail: "was removed, and other properties aren't allowed", before: bl, after: a });
          continue;
        }
        out.push({ kind, path: [name], detail: deprecated ? "was removed (it was deprecated)" : "was removed", before: bl, after: a });
        continue;
      }
      const avis = visible(av, name, al);
      if (bvis !== "visible" && avis !== "visible") continue;
      if (bvis === "visible" && avis !== "visible") {
        const optionalGone = avis === "write-only" && !bv.required.has(name);
        out.push({
          kind: avis === "read-only" ? "property-became-read-only" : dir === "answer" && closed(av) ? "property-no-longer-accepted" : dir === "answer" && !optionalGone ? "required-property-removed" : optionalGone ? "optional-property-removed" : "property-became-write-only",
          path: [name],
          detail: avis === "read-only" ? "became readOnly" : "became writeOnly",
          before: bl,
          after: al,
        });
        continue;
      }
      const breq = bv.required.has(name) && bvis === "visible";
      const areq = av.required.has(name);
      if (bvis !== "visible") {
        // readOnly/writeOnly lifted: the property appears in this direction
        if (dir === "answer" && areq) out.push({ kind: "required-property-added", path: [name], detail: "is no longer writeOnly and is required", before: bl, after: al });
        else if (bvis === "read-only" && areq) out.push({ kind: "property-became-not-read-only", path: [name], detail: "is no longer readOnly and is required", before: bl, after: al });
        else out.push({ kind: "optional-property-added", path: [name], detail: `is no longer ${bvis === "read-only" ? "readOnly" : "writeOnly"}`, before: bl, after: al });
      } else if (!breq && areq) out.push({ kind: "property-became-required", path: [name], detail: "became required", before: bl, after: al });
      else if (breq && !areq) out.push({ kind: "property-became-optional", path: [name], detail: "became optional", before: bl, after: al });
      children.push(...this.definitions(name, [bl, ...(bv.more.get(name) ?? [])], [al, ...(av.more.get(name) ?? [])], dir));
    }
    for (const [name, al] of av.properties) {
      if (bv.properties.has(name) || visible(av, name, al) !== "visible") continue;
      const req = av.required.has(name);
      out.push({ kind: req ? "required-property-added" : "optional-property-added", path: [name], detail: req ? "was added as required" : "was added", before: b, after: al });
    }
    // Names in `required` that neither version describes
    for (const name of new Set([...bv.required, ...av.required])) {
      if (name === "" || bv.properties.has(name) || av.properties.has(name) || bv.required.has(name) === av.required.has(name)) continue;
      const [kind, detail] = av.required.has(name) ? ["property-became-required", "became required"] : ["property-became-optional", "became optional"];
      const at = (v: View, whole: Located) => changedLayer(v, v === bv ? av : bv, "required") ?? whole;
      out.push({ kind, path: [name], detail, before: at(bv, b), after: at(av, a) });
    }

    // additionalProperties
    const apOf = (v: View) => all(v, "additionalProperties").find((x) => isFalseNode(x.node)) ?? first(v, "additionalProperties");
    const bap = apOf(bv);
    const aap = apOf(av);
    const isFalse = (x: { node: Node } | undefined) => x?.node.kind === "scalar" && x.node.value === false;
    if (!isFalse(bap) && isFalse(aap)) add("additional-properties-restricted", "no longer allows additional properties", "additionalProperties");
    else if (isFalse(bap) && !isFalse(aap)) add("additional-properties-allowed", "now allows additional properties", "additionalProperties");
    else if (!isFalse(bap) && (bap?.node.kind === "object" || aap?.node.kind === "object")) {
      // Without the keyword anything is allowed, like with `true`. For another type it says nothing
      const objects = (t: Types) => t.types === undefined || t.types.has("object");
      // `unevaluatedProperties: false` refuses what isn't described, too
      if (bap === undefined && closed(bv)) add("additional-properties-allowed", "now allows additional properties", "additionalProperties");
      else if (aap === undefined && closed(av)) add("additional-properties-restricted", "no longer allows additional properties", "additionalProperties");
      else if ((bap !== undefined || objects(bt)) && (aap !== undefined || objects(at))) {
        children.push({ prefix: ["*"], b: bap?.loc ?? child(b, ["additionalProperties"], trueNode(b.node)), a: aap?.loc ?? child(a, ["additionalProperties"], trueNode(a.node)) });
      }
    }

    // Array items
    const itemsOf = (v: View) => {
      const found = all(v, "items");
      return found.length > 1 && found.every((x) => x.node.kind === "object") ? { loc: combine(found.map((x) => x.loc)) } : (found.find((x) => isFalseNode(x.node)) ?? found[0]);
    };
    const bi = itemsOf(bv);
    const ai = itemsOf(av);
    if (bi !== undefined || ai !== undefined) {
      // A missing `items` allows anything, like the `true` schema
      const anyB = bi ?? { loc: child(b, ["items"], trueNode(b.node)) };
      const anyA = ai ?? { loc: child(a, ["items"], trueNode(a.node)) };
      if (bi === undefined || ai === undefined) {
        if (anyB.loc.node.kind === "object" || anyA.loc.node.kind === "object" || isFalseNode(anyB.loc.node) || isFalseNode(anyA.loc.node)) {
          children.push({ prefix: ["[]"], b: anyB.loc, a: anyA.loc });
        }
      } else children.push({ prefix: ["[]"], b: anyB.loc, a: anyA.loc });
    }

    // With several places to go to, any of them can be the one. A single one is a part of the schema
    const places = (v: View, graph: ApiGraph) => (v.setting.has("$dynamicRef") ? v.layers.flatMap((l) => dynamicOf(graph, l) ?? []).filter((d) => d.several) : []);
    const [was, is] = [places(bv, this.before), places(av, this.after)];
    if (was.length > 0 && is.length > 0) {
      const { pairs, other } = this.placePairs(was, is, dir);
      if (other) {
        const at = (v: View, whole: Located) => { const x = first(v, "$dynamicRef"); return x?.loc ?? whole; };
        result.lost ??= { before: at(bv, b), after: at(av, a) };
      }
      this.step(pairs.length * DYNAMIC_STEP);
      for (const pair of pairs) children.push(pair); // there can be too many for one call
    }

    // oneOf / anyOf variants, matched by $ref or by position
    const unions = (v: View) => [...all(v, "oneOf"), ...all(v, "anyOf")].filter((x) => x.node.kind === "array");
    const keyword = (x: { loc: Located }) => String(x.loc.pointer[x.loc.pointer.length - 1]);
    const same = pairUp(unions(bv), unions(av), (x) => `${keyword(x)} ${digest(x.node)}`, keyword);
    // When the types changed too, that has been reported
    if (!out.some((c) => c.path.length === 0 && c.kind.startsWith("type-"))) {
      const refuses = out.some((c) => c.detail.endsWith(REFUSED));
      for (const x of same.added) if (!this.onlyTypes(this.after, av, x, refuses) && !this.implies(bv, bt, this.after, x)) out.push({ kind: "constraint-tightened", path: [], detail: `must now also match its ${keyword(x)}`, before: b, after: x.layer });
      for (const x of same.removed) if (!this.onlyTypes(this.before, bv, x) && !this.implies(av, at, this.before, x)) out.push({ kind: "constraint-loosened", path: [], detail: `no longer has to match its ${keyword(x)}`, before: x.layer, after: a });
    }
    for (const [bo, ao] of same.pairs) {
      const kw = keyword(ao);
      if (bo.node.kind !== "array" || ao.node.kind !== "array") continue;
      // Thousands of schemas can extend the same one
      let m = this.unions.get(bo.node, ao.node, dir);
      if (m === undefined) {
        const keyed = (arr: readonly Node[]) =>
          arr.map((n, i) => {
            const title = get(n, "title");
            const key = refOf(n) ?? (title?.kind === "scalar" ? `title:${String(title.value)}` : `#${i}`);
            return { n, i, key };
          });
        const bl = keyed(bo.node.items).map((x) => ({ ...x, loc: child(bo.loc, [x.i], x.n) }));
        const al = keyed(ao.node.items).map((x) => ({ ...x, loc: child(ao.loc, [x.i], x.n) }));
        this.step((bl.length + al.length) * VARIANT_STEP);
        m = matchVariants(bl, al, (x, y) => !this.hasChanges(x.loc, y.loc, dir));
        this.unions.set(bo.node, ao.node, dir, m);
      }
      for (const [x, y] of m.matched) {
        const label = `${kw} ${refName(y.key) ?? `variant ${y.i + 1}`}`;
        children.push({ prefix: [`(${label})`], b: x.loc, a: y.loc });
      }
      for (const x of m.removed) {
        out.push({ kind: "variant-removed", path: [], detail: `no longer accepts the ${kw} ${refName(x.key) ?? `variant ${x.i + 1}`}`, before: x.loc, after: a });
      }
      for (const y of m.added) {
        out.push({ kind: "variant-added", path: [], detail: `now accepts the ${kw} ${refName(y.key) ?? `variant ${y.i + 1}`}`, before: b, after: y.loc });
      }
    }
  }
}

const digests = new WeakMap<Node, string>();

/**
 * The same for nodes with the same value, whatever order their keys are in. Made once for each node from those of its
 * parts, so that deep and shared ones take no more time or memory than reading them. Two that differ and have the same
 * one would only be paired worse; no change is left out for it.
 */
function digest(node: Node): string {
  let known = digests.get(node);
  if (known !== undefined) return known;
  if (node.kind === "scalar") known = hash(`${typeof node.value} ${String(node.value)}`);
  else {
    digests.set(node, ""); // for one that has itself as a part
    known = hash(node.kind === "array" ? `[${node.items.map(digest).join()}` : `{${node.entries.map((e) => `${digest(e.value)} ${e.key}`).sort().join()}`);
  }
  digests.set(node, known);
  return known;
}

/** 64 bits, as text (two rounds of FNV-1a with different starts). */
function hash(text: string): string {
  let [a, b] = [0x811c9dc5, 0x01000193];
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x5bd1e995) ^ (b >>> 15);
  }
  return `${(a >>> 0).toString(36)}.${(b >>> 0).toString(36)}`;
}

interface Variant {
  readonly key: string;
  readonly i: number;
  readonly loc: Located;
}

/**
 * Pairs of schemas below a keyword that holds one schema, a list or a map of
 * them; undefined if the two sides don't hold the same places.
 */
function schemaPairs(kw: string, b: Located, a: Located): Edge[] | undefined {
  const holds = GENERIC_KEYWORDS[kw as keyof typeof GENERIC_KEYWORDS];
  if (holds === "list") {
    if (b.node.kind !== "array" || a.node.kind !== "array" || b.node.items.length !== a.node.items.length) return undefined;
    const items = a.node.items;
    return b.node.items.map((n, i) => ({ prefix: [`(${kw} ${i + 1})`], b: child(b, [i], n), a: child(a, [i], items[i] as Node) }));
  }
  if (holds === "map" || holds === "conditions") {
    if (b.node.kind !== "object" || a.node.kind !== "object" || b.node.entries.length !== a.node.entries.length) return undefined;
    const out: Edge[] = [];
    for (const e of b.node.entries) {
      const other = get(a.node, e.key);
      if (other === undefined) return undefined;
      out.push({ prefix: [`(${kw} ${json(e.key)})`], b: child(b, [e.key], e.value), a: child(a, [e.key], other) });
    }
    return out;
  }
  return [{ prefix: [`(${kw})`], b, a }];
}

/**
 * Match variants by $ref; then those that are structurally identical (so
 * reordering, inserting one, or moving an inline schema to a component isn't a
 * change); then by title or position, in order where several share a title.
 */
function matchVariants<T extends Variant>(bl: readonly T[], al: readonly T[], same: (x: T, y: T) => boolean) {
  const matched: [T, T][] = [];
  let removed = [...bl];
  let added = [...al];
  /** Pairs each one with the first that has the same name, or none, and that `fits`. */
  const pass = (name: (x: T) => string | undefined, fits: (x: T, y: T) => boolean = () => true) => {
    const named = new Map<string, Set<T>>();
    for (const y of added) {
      const k = name(y);
      if (k === undefined) continue;
      const others = named.get(k);
      if (others === undefined) named.set(k, new Set([y]));
      else others.add(y);
    }
    const taken = new Set<T>();
    /** What was compared without success. Thousands of variants can be the same, and there are only fewer others later. */
    const alone = new Set<string>();
    removed = removed.filter((x) => {
      const k = name(x);
      const others = k === undefined ? undefined : named.get(k);
      if (others === undefined || others.size === 0) return true;
      const several = others.size > 1;
      const own = several ? `${k} ${x.loc.doc.uri} ${digest(x.loc.node)}` : undefined;
      if (own !== undefined && alone.has(own)) return true;
      const tried = new Set<string>();
      for (const y of others) {
        const text = several ? `${y.loc.doc.uri} ${digest(y.loc.node)}` : undefined;
        if (text !== undefined && tried.has(text)) continue;
        if (text !== undefined) tried.add(text);
        if (!fits(x, y)) continue;
        matched.push([x, y]);
        taken.add(y);
        others.delete(y);
        return false;
      }
      if (own !== undefined) alone.add(own);
      return true;
    });
    added = added.filter((y) => !taken.has(y));
  };
  const isRef = (v: T) => !v.key.startsWith("title:") && !/^#\d+$/.test(v.key);
  pass((x) => (isRef(x) ? x.key : undefined));
  pass((x) => x.key, same);
  pass(() => "", same);
  // The same component, moved to or from a file of its own
  pass((x) => (isRef(x) ? baseName(x.key) : undefined));
  pass((x) => x.key);
  return { matched, removed, added };
}

/** The schemas in the same place as a named one: `components/schemas`, or a file of them. */
function namedNextTo({ doc, pointer }: Located): Map<string, Located> {
  const place = pointer.slice(0, -1);
  const container = pointer.length === 0 ? undefined : at(doc.root, place);
  if (container?.kind !== "object") return new Map();
  return new Map(container.entries.map((e) => [e.key, { doc, pointer: [...place, e.key], node: e.value }]));
}

/** A discriminator as an object. Swagger 2.0 gives only the name of the property. */
function named(discriminator: unknown): Record<string, unknown> {
  return typeof discriminator === "string" ? { propertyName: discriminator } : ((discriminator ?? {}) as Record<string, unknown>);
}

const trueNodes = new WeakSet<Node>();

/** Its own items are the same node: an array of itself on the other side would go on forever. */
function trueNode(at: Node): Node {
  if (trueNodes.has(at)) return at;
  const node: Node = { kind: "scalar", value: true, range: at.range };
  trueNodes.add(node);
  return node;
}

/** Whether a property that the schema doesn't describe is refused. */
function closed(v: View): boolean {
  if (v.setting.has("patternProperties")) return false; // it can describe the property
  if (all(v, "additionalProperties").some((x) => isFalseNode(x.node))) return true;
  return all(v, "unevaluatedProperties").some((x) => isFalseNode(x.node)) && !["oneOf", "anyOf", "if", "dependentSchemas"].some((k) => v.setting.has(k));
}

function isFalseNode(n: Node): boolean {
  return n.kind === "scalar" && n.value === false;
}

/** The name a reference ends with: `Pet` for `#/components/schemas/Pet` and for `./schemas/Pet.yaml`. */
function baseName(ref: string): string {
  return (ref.replace(/#?\/?$/, "").split("/").pop() ?? ref).replace(/\.(json|ya?ml)$/i, "");
}

function refName(key: string): string | undefined {
  if (key.startsWith("#") && !key.startsWith("#/")) return undefined;
  if (key.startsWith("title:")) return `"${key.slice("title:".length)}"`;
  const last = key.split("/").pop() ?? key;
  return `"${last.replace(/~1/g, "/").replace(/~0/g, "~")}"`;
}
