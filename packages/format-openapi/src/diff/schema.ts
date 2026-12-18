import { get, PairGuard, PairMemo, toValue, type ApiGraph, type Located, type Node } from "@apiward/engine";

export type Dir = "input" | "output";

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
}

const UPPER = ["maxLength", "maxItems", "maximum", "maxProperties", "maxContains"] as const;
const LOWER = ["minLength", "minItems", "minimum", "minProperties", "minContains"] as const;
const ANNOTATION_KEYS = new Set(["$ref", "description", "summary", "title", "example", "examples", "externalDocs"]);
const MAX_LAYERS = 64;
const NULLABILITY: ReadonlySet<string> = new Set(["nullable-added", "nullable-removed"]);
/** Keywords compared as a whole: adding restricts, removing relaxes, changing may do either. */
const GENERIC_KEYWORDS = [
  "not", "if", "then", "else", "dependentRequired", "dependentSchemas", "patternProperties", "propertyNames",
  "contains", "unevaluatedProperties", "unevaluatedItems", "prefixItems", "contentSchema", "contentMediaType", "contentEncoding",
] as const;

export function refOf(node: Node | undefined): string | undefined {
  const r = get(node, "$ref");
  return r?.kind === "scalar" && typeof r.value === "string" ? r.value : undefined;
}

/** Follow `$ref`s whose object has nothing else that matters (a "pure" reference). */
export function derefPure(graph: ApiGraph, loc: Located): Located {
  let current = loc;
  for (let hops = 0; hops < 64; hops++) {
    const node = current.node;
    const ref = refOf(node);
    if (ref === undefined || node.kind !== "object") return current;
    if (node.entries.some((e) => !ANNOTATION_KEYS.has(e.key))) return current;
    const target = graph.resolve(current.doc, ref);
    if (target === undefined) return current;
    current = target;
  }
  return current;
}

/**
 * The schema's effective shape: the schema itself, then its `$ref` target
 * (OAS 3.1 allows siblings), then its `allOf` members. The first layer that
 * sets a keyword wins; properties and `required` are merged.
 */
interface View {
  readonly layers: readonly Located[];
  readonly properties: Map<string, Located>;
  readonly required: Set<string>;
}

function layersOf(graph: ApiGraph, loc: Located, out: Located[], seen: Set<Node>): void {
  if (out.length >= MAX_LAYERS || seen.has(loc.node) || loc.node.kind !== "object") return;
  seen.add(loc.node);
  out.push(loc);
  const ref = refOf(loc.node);
  if (ref !== undefined) {
    const t = graph.resolve(loc.doc, ref);
    if (t !== undefined) layersOf(graph, t, out, seen);
  }
  const allOf = get(loc.node, "allOf");
  if (allOf?.kind === "array") {
    allOf.items.forEach((item, i) => layersOf(graph, child(loc, ["allOf", i], item), out, seen));
  }
}

function child(loc: Located, segs: readonly (string | number)[], node: Node): Located {
  return { doc: loc.doc, pointer: [...loc.pointer, ...segs], node };
}

function viewOf(graph: ApiGraph, loc: Located): View {
  const layers: Located[] = [];
  layersOf(graph, loc, layers, new Set());
  const properties = new Map<string, Located>();
  const required = new Set<string>();
  for (const l of layers) {
    const props = get(l.node, "properties");
    if (props?.kind === "object") {
      for (const e of props.entries) {
        if (!properties.has(e.key)) properties.set(e.key, child(l, ["properties", e.key], e.value));
      }
    }
    const req = get(l.node, "required");
    if (req?.kind === "array") for (const r of req.items) if (r.kind === "scalar" && typeof r.value === "string") required.add(r.value);
  }
  return { layers, properties, required };
}

/** First layer that sets `key`. */
function first(view: View, key: string): { node: Node; loc: Located } | undefined {
  for (const l of view.layers) {
    const n = get(l.node, key);
    if (n !== undefined) return { node: n, loc: child(l, [key], n) };
  }
  return undefined;
}

function scalar(view: View, key: string): unknown {
  const f = first(view, key);
  return f?.node.kind === "scalar" ? f.node.value : f === undefined ? undefined : toValue(f.node);
}

/** Declared types without "null"; undefined means any type. */
function typesOf(view: View): { types: Set<string> | undefined; nullable: boolean } {
  const t = first(view, "type")?.node;
  let types: Set<string> | undefined;
  if (t?.kind === "scalar" && typeof t.value === "string") types = new Set([t.value]);
  else if (t?.kind === "array") types = new Set(t.items.flatMap((i) => (i.kind === "scalar" && typeof i.value === "string" ? [i.value] : [])));
  let nullable = scalar(view, "nullable") === true;
  if (types?.has("null")) {
    nullable = true;
    types.delete("null");
  }
  if (types !== undefined && types.size === 0) types = undefined;
  return { types, nullable };
}

function covered(type: string, by: Set<string>): boolean {
  return by.has(type) || (type === "integer" && by.has("number"));
}

const json = (v: unknown) => JSON.stringify(v);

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
  readonly local: readonly SchemaChange[];
  readonly children: readonly Edge[];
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
  private readonly views = new WeakMap<Node, View>();
  private readonly before: ApiGraph;
  private readonly after: ApiGraph;

  constructor(before: ApiGraph, after: ApiGraph) {
    this.before = before;
    this.after = after;
  }

  /** All changes below this pair, each with the shortest property path that reaches it. */
  compare(b0: Located, a0: Located, dir: Dir): SchemaChange[] {
    const out: SchemaChange[] = [];
    this.walk(b0, a0, dir, true, (local, prefix, anchor) => {
      for (const c of local) {
        const path = prefix.length === 0 ? c.path : [...prefix, ...c.path];
        out.push(anchor === undefined ? { ...c, path } : { ...c, path, anchor });
      }
      return true;
    });
    return out;
  }

  /** True if anything below this pair changed. */
  hasChanges(b0: Located, a0: Located, dir: Dir, ignore?: ReadonlySet<string>): boolean {
    let found = false;
    this.walk(b0, a0, dir, false, (local) => {
      if (local.some((c) => ignore === undefined || !ignore.has(c.kind))) found = true;
      return !found;
    });
    return found;
  }

  private walk(
    b0: Located,
    a0: Located,
    dir: Dir,
    anchoring: boolean,
    visit: (local: readonly SchemaChange[], prefix: readonly string[], anchor: string | undefined) => boolean,
  ): void {
    const seen = new PairGuard();
    type Item = { b: Located; a: Located; prefix: readonly string[]; anchor: string | undefined; depth: number; ignore?: ReadonlySet<string> };
    let queue: Item[] = [{ b: b0, a: a0, prefix: [], anchor: undefined, depth: 0 }];
    while (queue.length > 0) {
      const next: Item[] = [];
      for (const item of queue) {
        const r = this.pair(item.b, item.a, dir);
        if (!seen.enter(r.b.node, r.a.node)) continue;
        let { prefix, anchor } = item;
        const name = anchoring && item.depth > 0 ? this.componentName(r.a) : undefined;
        if (name !== undefined) {
          if (!this.anchored.enter(r.b.node, r.a.node, dir)) continue; // reported from an earlier operation
          prefix = [];
          anchor = name;
        }
        const ignore = item.ignore;
        const local = ignore === undefined ? r.local : r.local.filter((c) => !ignore.has(c.kind));
        if (!visit(local, prefix, anchor)) return;
        for (const e of r.children) {
          next.push({ b: e.b, a: e.a, prefix: [...prefix, ...e.prefix], anchor, depth: item.depth + 1, ...(e.ignore ? { ignore: e.ignore } : {}) });
        }
      }
      queue = next;
    }
  }

  /** Name of a reusable schema: components/schemas/<name>, or the root (or top-level key) of another file. */
  private componentName(loc: Located): string | undefined {
    const p = loc.pointer;
    if (p.length === 3 && p[0] === "components" && p[1] === "schemas") return String(p[2]);
    if (loc.doc.uri !== this.after.entry?.uri && p.length <= 1) {
      const file = loc.doc.uri.split("/").pop() ?? loc.doc.uri;
      return p.length === 0 ? file : `${file}#/${String(p[0])}`;
    }
    return undefined;
  }

  private view(graph: ApiGraph, loc: Located): View {
    let v = this.views.get(loc.node);
    if (v === undefined) this.views.set(loc.node, (v = viewOf(graph, loc)));
    return v;
  }

  private pair(b0: Located, a0: Located, dir: Dir): PairResult {
    const b = derefPure(this.before, b0);
    const a = derefPure(this.after, a0);
    const hit = this.memo.get(b.node, a.node, dir);
    if (hit !== undefined) return hit;
    const local: SchemaChange[] = [];
    const children: Edge[] = [];
    const result: PairResult = { b, a, local, children };
    this.memo.set(b.node, a.node, dir, result);
    const bFalse = b.node.kind === "scalar" && b.node.value === false;
    const aFalse = a.node.kind === "scalar" && a.node.value === false;
    if (bFalse || aFalse) {
      if (!bFalse) local.push({ kind: "type-narrowed", path: [], detail: "no longer accepts any value (schema became false)", before: b, after: a });
      else if (!aFalse) local.push({ kind: "type-widened", path: [], detail: "accepts values again (schema was false)", before: b, after: a });
      return result;
    }
    this.compareViews(this.view(this.before, b), this.view(this.after, a), b, a, dir, local, children);
    return result;
  }

  /** Declared types; for an untyped oneOf/anyOf, the union of its variants' types. */
  private typesWithVariants(graph: ApiGraph, v: View, depth = 0): { types: Set<string> | undefined; nullable: boolean } {
    const own = typesOf(v);
    if (own.types !== undefined || depth > 8) return own;
    const variants = first(v, "oneOf") ?? first(v, "anyOf");
    if (variants?.node.kind !== "array" || variants.node.items.length === 0) return own;
    const types = new Set<string>();
    let nullable = own.nullable;
    for (let i = 0; i < variants.node.items.length; i++) {
      const item = variants.node.items[i] as Node;
      const loc = derefPure(graph, child(variants.loc, [i], item));
      const t = this.typesWithVariants(graph, this.view(graph, loc), depth + 1);
      if (t.types === undefined) return own; // an untyped variant allows anything
      for (const x of t.types) types.add(x);
      nullable ||= t.nullable;
    }
    return { types, nullable };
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
    for (const x of items) {
      if (x === match) continue;
      const name = refName(refOf(x.raw) ?? `#${x.i}`) ?? `variant ${x.i + 1}`;
      out.push(
        wrapped
          ? { kind: "variant-added", path: [], detail: `can now also be the ${kw} ${name}`, before: b, after: x.loc }
          : { kind: "variant-removed", path: [], detail: `can no longer be the ${kw} ${name}`, before: x.loc, after: a },
      );
    }
    // Nullability is decided by the whole union (wrapper `nullable` or a null variant)
    const bn = this.typesWithVariants(this.before, bv).nullable;
    const an = this.typesWithVariants(this.after, av).nullable;
    if (!bn && an) out.push({ kind: "nullable-added", path: [], detail: "can now be null", before: b, after: a });
    if (bn && !an) out.push({ kind: "nullable-removed", path: [], detail: "can no longer be null", before: b, after: a });
    children.push(wrapped ? { prefix: [], b, a: match.loc, ignore: NULLABILITY } : { prefix: [], b: match.loc, a, ignore: NULLABILITY });
    return true;
  }

  private compareViews(bv: View, av: View, b: Located, a: Located, dir: Dir, out: SchemaChange[], children: Edge[]): void {
    const add = (kind: string, detail: string, path: readonly string[] = []) => out.push({ kind, path, detail, before: b, after: a });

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
        if (removed.length > 0 && added.length > 0) add("type-changed", `changed type from ${list(bt.types)} to ${list(at.types)}`);
        else if (removed.length > 0) add("type-narrowed", `no longer allows ${removed.join(" or ")}`);
        else if (added.length > 0) add("type-widened", `now also allows ${added.join(" or ")}`);
      }
      if (bt.types !== undefined && at.types !== undefined) {
        if (!bt.nullable && at.nullable) add("nullable-added", "can now be null");
        else if (bt.nullable && !at.nullable) add("nullable-removed", "can no longer be null");
      }
    }

    // Enums (3.1 `const` is a one-value enum)
    const enumOf = (v: View): string[] | undefined => {
      const e = first(v, "enum")?.node;
      if (e?.kind === "array") return e.items.map((i) => json(toValue(i)));
      const c = first(v, "const")?.node;
      return c === undefined ? undefined : [json(toValue(c))];
    };
    const be = enumOf(bv);
    const ae = enumOf(av);
    if (be !== undefined && ae !== undefined) {
      const as = new Set(ae);
      const bs = new Set(be);
      for (const v of be) if (!as.has(v)) add("enum-value-removed", `no longer allows the value ${v}`);
      for (const v of ae) if (!bs.has(v)) add("enum-value-added", `now allows the value ${v}`);
    } else if (be === undefined && ae !== undefined) add("enum-added", `is now restricted to ${ae.join(", ")}`);
    else if (be !== undefined && ae === undefined) add("enum-removed", `is no longer restricted to ${be.join(", ")}`);

    // Constraints
    const num = (v: View, key: string) => {
      const x = scalar(v, key);
      return typeof x === "number" ? x : undefined;
    };
    const bound = (key: string, upper: boolean) => {
      const x = num(bv, key);
      const y = num(av, key);
      if (x === y) return;
      const tighter = x === undefined || (y !== undefined && (upper ? y < x : y > x));
      const desc = y === undefined ? `${key} ${x} was removed` : x === undefined ? `${key} ${y} was added` : `${key} changed from ${x} to ${y}`;
      add(tighter ? "constraint-tightened" : "constraint-loosened", desc);
    };
    for (const key of UPPER) bound(key, true);
    for (const key of LOWER) bound(key, false);
    for (const [key, upper] of [["exclusiveMaximum", true], ["exclusiveMinimum", false]] as const) {
      const x = scalar(bv, key);
      const y = scalar(av, key);
      if (x === y) continue;
      if (typeof x === "number" || typeof y === "number") bound(key, upper);
      else if (y === true) add("constraint-tightened", `${key} was set`);
      else if (x === true) add("constraint-loosened", `${key} was unset`);
    }
    const bu = scalar(bv, "uniqueItems") === true;
    const au = scalar(av, "uniqueItems") === true;
    if (!bu && au) add("constraint-tightened", "now requires unique items");
    else if (bu && !au) add("constraint-loosened", "no longer requires unique items");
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
      add(kind, `multipleOf changed from ${bm ?? "none"} to ${am ?? "none"}`);
    }

    // Pattern, format, default, deprecated, discriminator
    const bp = scalar(bv, "pattern") || undefined; // an empty pattern matches everything
    const ap = scalar(av, "pattern") || undefined;
    if (bp !== ap) {
      if (bp === undefined) add("pattern-added", `must now match ${json(ap)}`);
      else if (ap === undefined) add("pattern-removed", `no longer has to match ${json(bp)}`);
      else add("pattern-changed", `pattern changed from ${json(bp)} to ${json(ap)}`);
    }
    const bf = scalar(bv, "format");
    const af = scalar(av, "format");
    if (bf !== af) {
      if (bf === undefined) add("format-added", `now has format ${json(af)}`);
      else if (af === undefined) add("format-removed", `no longer has format ${json(bf)}`);
      else add("format-changed", `format changed from ${json(bf)} to ${json(af)}`);
    }
    for (const kw of GENERIC_KEYWORDS) {
      const x = json(scalar(bv, kw));
      const y = json(scalar(av, kw));
      if (x === y) continue;
      if (x === undefined) add("constraint-tightened", `${kw} was added`);
      else if (y === undefined) add("constraint-loosened", `${kw} was removed`);
      else add("constraint-changed", `${kw} changed`);
    }
    const bx = first(bv, "x-extensible-enum")?.node;
    const ax = first(av, "x-extensible-enum")?.node;
    if (bx?.kind === "array" && ax?.kind === "array") {
      const as = new Set(ax.items.map((i) => json(toValue(i))));
      for (const i of bx.items) {
        const v = json(toValue(i)) as string;
        if (!as.has(v)) add("enum-value-removed", `no longer allows the value ${v} (x-extensible-enum)`);
      }
    }
    const bd = json(scalar(bv, "default"));
    const ad = json(scalar(av, "default"));
    if (bd !== ad) add("default-changed", `default changed from ${bd ?? "none"} to ${ad ?? "none"}`);
    if (scalar(bv, "deprecated") !== true && scalar(av, "deprecated") === true) add("schema-deprecated", "was marked deprecated");
    const bdisc = json(scalar(bv, "discriminator"));
    const adisc = json(scalar(av, "discriminator"));
    if (bdisc !== adisc && bdisc !== undefined && adisc !== undefined) add("discriminator-changed", "discriminator changed");

    // Properties
    const visible = (v: View, name: string, loc: Located) => {
      const g = v === bv ? this.before : this.after;
      const pv = this.view(g, derefPure(g, loc));
      if (dir === "input" && scalar(pv, "readOnly") === true) return "read-only";
      if (dir === "output" && scalar(pv, "writeOnly") === true) return "write-only";
      void name;
      return "visible";
    };
    for (const [name, bl] of bv.properties) {
      const al = av.properties.get(name);
      const bvis = visible(bv, name, bl);
      if (al === undefined) {
        if (bvis !== "visible") continue;
        const req = bv.required.has(name);
        const deprecated = scalar(this.view(this.before, derefPure(this.before, bl)), "deprecated") === true;
        const kind = deprecated ? "deprecated-property-removed" : req ? "required-property-removed" : "optional-property-removed";
        out.push({ kind, path: [name], detail: deprecated ? "was removed (it was deprecated)" : "was removed", before: bl, after: a });
        continue;
      }
      const avis = visible(av, name, al);
      if (bvis !== "visible" && avis !== "visible") continue;
      if (bvis === "visible" && avis !== "visible") {
        const optionalGone = avis === "write-only" && !bv.required.has(name);
        out.push({
          kind: avis === "read-only" ? "property-became-read-only" : optionalGone ? "optional-property-removed" : "property-became-write-only",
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
        if (bvis === "read-only" && areq) out.push({ kind: "property-became-not-read-only", path: [name], detail: "is no longer readOnly and is required", before: bl, after: al });
        else out.push({ kind: "optional-property-added", path: [name], detail: `is no longer ${bvis === "read-only" ? "readOnly" : "writeOnly"}`, before: bl, after: al });
      } else if (!breq && areq) out.push({ kind: "property-became-required", path: [name], detail: "became required", before: bl, after: al });
      else if (breq && !areq) out.push({ kind: "property-became-optional", path: [name], detail: "became optional", before: bl, after: al });
      children.push({ prefix: [name], b: bl, a: al });
    }
    for (const [name, al] of av.properties) {
      if (bv.properties.has(name) || visible(av, name, al) !== "visible") continue;
      const req = av.required.has(name);
      out.push({ kind: req ? "required-property-added" : "optional-property-added", path: [name], detail: req ? "was added as required" : "was added", before: b, after: al });
    }

    // additionalProperties
    const apOf = (v: View) => first(v, "additionalProperties");
    const bap = apOf(bv);
    const aap = apOf(av);
    const isFalse = (x: { node: Node } | undefined) => x?.node.kind === "scalar" && x.node.value === false;
    if (!isFalse(bap) && isFalse(aap)) add("additional-properties-restricted", "no longer allows additional properties");
    else if (isFalse(bap) && !isFalse(aap)) add("additional-properties-allowed", "now allows additional properties");
    else if (bap?.node.kind === "object" && aap?.node.kind === "object") children.push({ prefix: ["*"], b: bap.loc, a: aap.loc });

    // Array items
    const bi = first(bv, "items");
    const ai = first(av, "items");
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

    // oneOf / anyOf variants, matched by $ref or by position
    for (const kw of ["oneOf", "anyOf"] as const) {
      const bo = first(bv, kw);
      const ao = first(av, kw);
      if (bo?.node.kind !== "array" || ao?.node.kind !== "array") continue;
      const keyed = (arr: readonly Node[]) =>
        arr.map((n, i) => {
          const title = get(n, "title");
          const key = refOf(n) ?? (title?.kind === "scalar" ? `title:${String(title.value)}` : `#${i}`);
          return { n, i, key };
        });
      const bl = keyed(bo.node.items).map((x) => ({ ...x, loc: child(bo.loc, [x.i], x.n) }));
      const al = keyed(ao.node.items).map((x) => ({ ...x, loc: child(ao.loc, [x.i], x.n) }));
      const m = matchVariants(bl, al, (x, y) => !this.hasChanges(x.loc, y.loc, dir));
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

interface Variant {
  readonly key: string;
  readonly i: number;
  readonly loc: Located;
}

/**
 * Match variants by $ref, title or position; then pair leftovers that are
 * structurally identical (an inline schema moved to a component).
 */
function matchVariants<T extends Variant>(bl: readonly T[], al: readonly T[], same: (x: T, y: T) => boolean) {
  const amap = new Map(al.map((y) => [y.key, y]));
  const matched: [T, T][] = [];
  const removed: T[] = [];
  const used = new Set<T>();
  for (const x of bl) {
    const y = amap.get(x.key);
    if (y !== undefined && !used.has(y)) {
      matched.push([x, y]);
      used.add(y);
    } else removed.push(x);
  }
  let added = al.filter((y) => !used.has(y));
  const stillRemoved: T[] = [];
  for (const x of removed) {
    const y = added.find((c) => same(x, c));
    if (y === undefined) stillRemoved.push(x);
    else added = added.filter((c) => c !== y);
  }
  return { matched, removed: stillRemoved, added };
}

function trueNode(at: Node): Node {
  return { kind: "scalar", value: true, range: at.range };
}

function isFalseNode(n: Node): boolean {
  return n.kind === "scalar" && n.value === false;
}

function refName(key: string): string | undefined {
  if (key.startsWith("#") && !key.startsWith("#/")) return undefined;
  const last = key.split("/").pop() ?? key;
  return `"${last.replace(/~1/g, "/").replace(/~0/g, "~")}"`;
}
