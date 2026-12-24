/**
 * Changed texts: what an AI agent chooses an operation by, and fills it in by. Only on request, as most teams don't
 * review them. The comparison says which parts belong together; schemas are followed here, as it leaves their texts out.
 */
import { get, getString, isArray, isObject, isString, toValue, type ApiGraph, type Located, type Node, type RawChange } from "@apiward/engine";
import { refOf } from "./schema.ts";

/** One version. In OpenAPI 3.1 and later, a description next to a `$ref` counts instead of the one it leads to. */
export interface Version {
  readonly graph: ApiGraph;
  readonly besideRef: boolean;
}

/** What to call a part, such as `the 200 response of GET /orders`. */
export interface Named {
  readonly what: string;
  readonly subject: string;
  readonly group: string;
}

interface Pair {
  readonly b: Located;
  readonly a: Located;
  readonly named: Named;
  /** From the named part to this one. References start anew, so it is no longer than the schemas are deep. */
  readonly path: readonly string[];
  /** Only what is in them: their own description was compared elsewhere. */
  readonly inside?: boolean;
}

/** Schemas, what is in them, and changes, all together. */
const MOST_STEPS = 5_000_000;
/** A change takes much more room than a schema that is looked at. */
const CHANGE_STEPS = 200;
/** One long text can have been replaced in thousands of places, so not all of them come with the whole texts. */
const MOST_TEXT = 10_000;
const MOST_TEXTS = 10_000_000;
const MOST_MESSAGES = 50_000_000;
const MOST_REFS = 50;
const SHOWN = 120;

/** The keywords with schemas in them, and how. */
const KEYWORDS: ReadonlyMap<string, "map" | "one" | "places"> = new Map([
  ...["properties", "patternProperties", "dependentSchemas"].map((k) => [k, "map"] as const),
  ...["items", "additionalProperties", "additionalItems", "unevaluatedItems", "unevaluatedProperties", "contains", "propertyNames", "contentSchema", "not", "if", "then", "else"].map((k) => [k, "one"] as const),
  ["prefixItems", "places"],
]);
const STEP_NAMES: Readonly<Record<string, string>> = { items: "[]", additionalProperties: "*" };

const child = (parent: Located, segments: readonly (string | number)[], node: Node): Located => ({ doc: parent.doc, pointer: [...parent.pointer, ...segments], node });
const step = (parent: Located, key: string): Located | undefined => {
  const node = get(parent.node, key);
  return node === undefined ? undefined : child(parent, [key], node);
};
const members = (parent: Located, key: string): Located[] => {
  const node = get(parent.node, key);
  return isArray(node) ? node.items.map((item, i) => child(parent, [key, i], item)) : [];
};
const valueOf = (l: Located | undefined) => (l !== undefined && isString(l.node) ? l.node.value : "");

export class DescriptionDiffer {
  private readonly before: Version;
  private readonly after: Version;
  private readonly out: RawChange[] = [];
  private readonly told = new Map<Node, Set<Node>>();
  private readonly compared = new Map<Node, Set<Node>>();
  private readonly seen = new Map<Node, Set<Node>>();
  private readonly words = new Map<Node, string>();
  private readonly signatures = new Map<Node, readonly string[]>();
  private readonly left: Pair[] = [];
  private steps = 0;
  private texts = 0;
  private messages = 0;

  constructor(before: Version, after: Version) {
    this.before = before;
    this.after = after;
  }

  operation(b: Located, a: Located, named: Named): void {
    for (const key of ["summary", "description"]) this.text(key, b, a, named);
  }

  /** A parameter, body, response or header, as it is written where it is used: that can be a `$ref`. */
  part(b: Located | undefined, a: Located | undefined, named: Named): void {
    if (b === undefined || a === undefined || this.stopped) return; // added or removed: there is another change for that
    this.spend(1);
    this.text("description", b, a, named);
    const [x, y] = [this.end(this.before, b), this.end(this.after, a)];
    if (x.node !== b.node || y.node !== a.node) this.text("description", x, y, y.node === a.node ? named : (nameOf(y, false) ?? named));
  }

  /** `inside`: its own description was compared as that of the parameter. */
  schema(b: Located, a: Located, named: Named, inside = false): void {
    this.left.push({ b, a, named, path: [], inside });
  }

  changes(): readonly RawChange[] {
    for (let pair = this.left.pop(); pair !== undefined && !this.stopped; pair = this.left.pop()) this.compare(pair);
    if (!this.stopped) return this.out;
    // The other changes are still told
    const message = "Too many summaries and descriptions changed, or can be compared with each other, so none of them are listed";
    return [{ kind: "description-changed", direction: "none", message, subject: "descriptions", text: {} }];
  }

  get stopped(): boolean {
    return this.steps > MOST_STEPS || this.messages > MOST_MESSAGES;
  }

  private spend(n: number): void {
    this.steps += n;
  }

  private isNew(known: Map<Node, Set<Node>>, b: Node, a: Node): boolean {
    const others = known.get(b);
    if (others === undefined) known.set(b, new Set([a]));
    else if (others.has(a)) return false;
    else others.add(a);
    return true;
  }

  /** What the `$ref`s of a place lead to. */
  private end({ graph }: Version, from: Located): Located {
    let at = from;
    for (let i = 0; i < MOST_REFS; i++) {
      const ref = refOf(at.node);
      const target = ref === undefined ? undefined : graph.resolve(at.doc, ref, at.node);
      if (target === undefined) break;
      at = target;
    }
    return at;
  }

  private textAt(version: Version, from: Located, key: string): Located | undefined {
    let at = from;
    for (let i = 0; i < MOST_REFS; i++) {
      const ref = refOf(at.node);
      const found = step(at, key);
      if (found !== undefined && isString(found.node) && (ref === undefined || version.besideRef)) return found;
      const target = ref === undefined ? undefined : version.graph.resolve(at.doc, ref, at.node);
      if (target === undefined) return undefined;
      at = target;
    }
    return undefined;
  }

  /** Other line breaks don't make another text. */
  private plain(l: Located | undefined): string {
    if (l === undefined) return "";
    let known = this.words.get(l.node);
    if (known === undefined) this.words.set(l.node, (known = valueOf(l).split(/\s+/).filter(Boolean).join(" ")));
    return known;
  }

  private text(key: string, b: Located, a: Located, named: Named, path: readonly string[] = []): void {
    const own = (v: Version, l: Located) => refOf(l.node) === undefined || (v.besideRef && isString(get(l.node, key)));
    if (!own(this.before, b) && !own(this.after, a)) return; // that of what it refers to is looked at there
    const [was, is] = [this.textAt(this.before, b, key), this.textAt(this.after, a, key)];
    if (this.stopped || (was === undefined && is === undefined)) return;
    // One that was added or removed is told once: what had none can be another part each time
    if (!this.isNew(this.told, (was ?? NONE).node, (is ?? NONE).node)) return;
    const [x, y] = [this.plain(was), this.plain(is)];
    if (x === y) return;
    this.spend(Math.min(x.length, y.length) / 1000);
    const [from, to] = excerpts(x, y);
    const how = x === "" ? `was added: ${to}` : y === "" ? `was removed. It was ${from}` : `changed from ${from} to ${to}`;
    const { group } = named;
    const message = `The ${key} of ${path.length === 0 ? named.what : `property "${readable(path)}" of ${named.what}`} ${how}`;
    const subject = path.length === 0 ? named.subject : `${named.subject} ${path.join("/")}`;
    this.messages += message.length + subject.length;
    this.spend(CHANGE_STEPS);
    const text = { ...(x !== "" ? { before: this.whole(was) } : {}), ...(y !== "" ? { after: this.whole(is) } : {}) };
    this.out.push({ kind: "description-changed", direction: "none", message, subject, group, before: was ?? b, after: is ?? a, text });
  }

  private whole(l: Located | undefined): string {
    const value = valueOf(l);
    const most = this.texts > MOST_TEXTS ? SHOWN : MOST_TEXT;
    this.texts += Math.min(value.length, most);
    return value.length > most ? `${value.slice(0, most).toWellFormed()}…` : value;
  }

  private compare({ b, a, named, path, inside }: Pair): void {
    if (!isObject(b.node) || !isObject(a.node)) return;
    const [x, y] = [this.end(this.before, b), this.end(this.after, a)];
    if (inside === true) return this.inside(x, y, named, path);
    this.spend(1);
    if (!this.isNew(this.compared, b.node, a.node)) return; // references and wrappers can lead in a circle
    // One side is in an `allOf`, `anyOf` or `oneOf` now, such as `anyOf: [{ $ref }, { type: "null" }]`: it is still the same schema
    const [bs, as] = [parts(b), parts(a)];
    if ((bs.length === 0) !== (as.length === 0)) {
      this.spend(bs.length + as.length);
      const [single, wrapper, all] = bs.length === 0 ? [b, a, as] : [a, b, bs];
      const same = memberFor(single, wrapper, all);
      if (same !== undefined) {
        const described = getString(wrapper.node, "description") !== undefined;
        if (described) this.text("description", b, a, named, path);
        const [p, q] = bs.length === 0 ? [b, same] : [same, a];
        const inside = described && (refOf(single.node) === undefined || refOf(same.node) === undefined); // the wrapper's description is the one that counts
        this.left.push({ b: p, a: q, named, path, ...(inside ? { inside } : {}) });
        this.inside(x, y, named, path, true);
        return;
      }
    }
    this.text("description", b, a, named, path);
    if (x.node !== b.node || y.node !== a.node) {
      const name = y.node === a.node ? undefined : nameOf(y);
      this.compare({ b: x, a: y, named: name ?? named, path: name === undefined ? path : [] });
      // What is next to a `$ref` counts too since OpenAPI 3.1
      if ((!this.before.besideRef && refOf(b.node) !== undefined) || (!this.after.besideRef && refOf(a.node) !== undefined)) return;
    }
    this.inside(b, a, named, path);
  }

  /** `own`: only what a wrapper has itself, and not its members. */
  private inside(b: Located, a: Located, named: Named, path: readonly string[], own = false): void {
    if (!own && !this.isNew(this.seen, b.node, a.node)) return;
    this.spend(1);
    const next = (x: Located | undefined, y: Located | undefined, name?: string) => {
      if (x !== undefined && y !== undefined && isObject(x.node) && isObject(y.node)) this.left.push({ b: x, a: y, named, path: name === undefined ? path : [...path, name] });
    };
    // Only what is there: most schemas have few of the many keywords
    for (const { key, value } of isObject(b.node) ? b.node.entries : []) {
      const kind = KEYWORDS.get(key);
      const other = kind === undefined ? undefined : get(a.node, key);
      if (other === undefined) continue;
      if (kind === "one") next(child(b, [key], value), child(a, [key], other), STEP_NAMES[key] ?? `(${key})`);
      else if (kind === "places") {
        const ys = members(a, key);
        this.spend(ys.length);
        members(b, key).forEach((x, i) => next(x, ys[i], `[${i}]`));
      } else if (isObject(value) && isObject(other)) {
        this.spend(value.entries.length);
        for (const e of value.entries) {
          const same = get(other, e.key);
          if (same !== undefined) next(child(b, [key, e.key], e.value), child(a, [key, e.key], same), key === "properties" ? e.key : `(${key} ${e.key})`);
        }
      }
    }
    // Together, as `oneOf` can become `anyOf`
    if (!own) for (const [x, y] of this.pairUp(parts(b), parts(a))) next(x, y);
  }

  /** Which members of an `allOf` and such are the same one: a new one can be anywhere. */
  private pairUp(b: readonly Located[], a: readonly Located[]): [Located, Located][] {
    this.spend(b.length + a.length);
    const out: [Located, Located][] = [];
    let [was, is] = [b, a];
    for (let way = 0; way < WAYS && was.length > 0 && is.length > 0; way++) {
      const by = new Map<string, Located[]>();
      for (const y of is) {
        const key = this.signature(y)[way] ?? place(y);
        const same = by.get(key);
        if (same === undefined) by.set(key, [y]);
        else same.push(y);
      }
      for (const same of by.values()) same.reverse();
      const used = new Set<Located>();
      was = was.filter((x) => {
        const y = by.get(this.signature(x)[way] ?? place(x))?.pop();
        if (y === undefined) return true;
        out.push([x, y]);
        used.add(y);
        return false;
      });
      is = is.filter((y) => !used.has(y));
    }
    return out;
  }

  /** What tells a member from the others, from the most exact way to its place among those that are left. */
  private signature({ node }: Located): readonly string[] {
    let known = this.signatures.get(node);
    if (known === undefined) {
      const ref = refOf(node);
      const properties = get(node, "properties");
      const fields = isObject(properties) ? properties.entries.map((e) => [e.key, get(e.value, "const") ?? get(e.value, "enum")] as const).map(([name, value]) => [name, value === undefined ? null : toValue(value)]) : [];
      this.spend(fields.length);
      const base = [ref === undefined ? null : ref.slice(ref.lastIndexOf("/") + 1), getString(node, "title") ?? null, fields];
      const type = get(node, "type");
      const exact = [...base, type === undefined ? null : toValue(type), getString(node, "description") ?? null];
      this.signatures.set(node, (known = [JSON.stringify(exact), JSON.stringify(exact.slice(0, -1)), JSON.stringify(base)]));
    }
    return known;
  }
}

const WAYS = 4;
const NONE = { node: { kind: "scalar", value: null, range: { start: { line: 1, column: 1 }, end: { line: 1, column: 1 } } } as unknown as Node };

const COMPOSED = ["allOf", "anyOf", "oneOf"];
/** The members of `allOf`, `anyOf` and `oneOf` together. */
const parts = (l: Located): Located[] => COMPOSED.flatMap((key) => members(l, key));
/** For members that nothing else tells apart: an `allOf` isn't one of several. */
const place = ({ pointer }: Located) => (pointer.at(-2) === "allOf" ? "all" : "one");

/** The member that a schema became, or was: the one with the same `$ref`, or the only one except for null. */
function memberFor(single: Located, wrapper: Located, all: readonly Located[]): Located | undefined {
  const name = (l: Located) => { const ref = refOf(l.node); return ref?.slice(ref.lastIndexOf("/") + 1); };
  const mine = name(single);
  const same = mine === undefined ? undefined : all.find((m) => name(m) === mine);
  if (same !== undefined) return same;
  if (get(wrapper.node, "properties") !== undefined) return undefined; // it got one more part
  const others = all.filter((m) => getString(m.node, "type") !== "null");
  return others.length === 1 ? others[0] : undefined;
}

const SHARED: Readonly<Record<string, string>> = { schemas: "schema", parameters: "shared parameter", requestBodies: "shared request body", responses: "shared response", headers: "shared header" };

/** What to call a part that others refer to. */
function nameOf({ doc, pointer }: Located, isSchema = true): Named | undefined {
  const [root, type] = pointer;
  const last = pointer.at(-1);
  if (root === "components" && pointer.length === 3) {
    const kind = SHARED[String(type)];
    if (kind !== undefined) return { what: `${kind === "schema" ? "" : "the "}${kind} "${last}"`, subject: `${kind.replace("shared ", "")} ${last}`, group: `${kind.replace("shared ", "")} ${last}` };
  }
  if (!isSchema) return undefined;
  const name = last ?? doc.uri.slice(doc.uri.lastIndexOf("/") + 1);
  return { what: `"${name}"`, subject: `schema ${name}`, group: `schema ${name}` };
}

/** The part of long texts in which they differ. */
function excerpts(was: string, is: string): [string, string] {
  let same = 0;
  // In large steps first: texts can be very long, and the same up to their end
  while (same < was.length && was.slice(same, same + 1000) === is.slice(same, same + 1000)) same += 1000;
  while (same < was.length && was[same] === is[same]) same++;
  const start = Math.max(was.length, is.length) <= SHOWN ? 0 : Math.max(0, same - 30);
  const cut = (s: string) => JSON.stringify(`${start > 0 ? "…" : ""}${s.slice(start, start + SHOWN).toWellFormed()}${s.length > start + SHOWN ? "…" : ""}`);
  return [cut(was), cut(is)];
}

const readable = (path: readonly string[]) => path.reduce((out, s) => (s.startsWith("[") ? `${out}${s}` : s.startsWith("(") ? `${out}${out === "" ? "" : " "}${s}` : out === "" ? s : `${out}.${s}`), "");
