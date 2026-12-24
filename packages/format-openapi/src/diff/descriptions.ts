/** Changed texts: what an AI agent chooses an operation by, and fills it in by. Only on request, as most teams don't review them. */
import { DiffProblem, encodePointer, get, isString, type ApiGraph, type Located, type Node, type RawChange } from "@apiward/engine";
import { derefPure, refOf } from "./schema.ts";

/** What two versions of one operation have in common. */
export interface OperationPair {
  readonly group: string;
  readonly subject: string;
  readonly before: Located;
  readonly after: Located;
  readonly parameters: readonly { readonly what: string; readonly subject: string; readonly before: Located; readonly after: Located }[];
}

/** One version. In OpenAPI 3.1 and later, a description next to a `$ref` counts instead of the one it leads to. */
export interface Version {
  readonly graph: ApiGraph;
  readonly besideRef: boolean;
}

interface Place {
  /** Such as `the request body of POST /orders`. */
  readonly what: string;
  readonly subject: string;
  readonly group: string;
  readonly path: readonly string[];
}

interface Pair {
  readonly b: Located;
  readonly a: Located;
  readonly place: Place;
}

/** Schemas and what is in them, in all pairs together. */
const MOST_STEPS = 5_000_000;
/** One long text can have been replaced in thousands of places. */
const MOST_TEXT = 10_000;
const MOST_REFS = 50;
const SHOWN = 120;

const child = (parent: Located, segments: readonly (string | number)[], node: Node): Located => ({ doc: parent.doc, pointer: [...parent.pointer, ...segments], node });
const step = (parent: Located, key: string): Located | undefined => {
  const node = get(parent.node, key);
  return node === undefined ? undefined : child(parent, [key], node);
};
const entries = (parent: Located, key: string): Map<string, Located> => {
  const node = get(parent.node, key);
  return new Map(node?.kind === "object" ? node.entries.map((e) => [e.key, child(parent, [key, e.key], e.value)]) : []);
};

export function descriptionChanges(before: Version, after: Version, operations: readonly OperationPair[]): RawChange[] {
  const out: RawChange[] = [];
  const told = new Map<Node, Set<Node>>();
  const seen = new Map<Node, Set<Node>>();
  const left: Pair[] = [];
  const visited = new Map<Node, Set<Node>>();
  const words = new Map<Node, string>();
  let steps = 0;

  const spend = (n: number) => {
    steps += n;
    if (steps > MOST_STEPS) throw new DiffProblem("too many schemas would have to be compared with each other to find changed descriptions; compare the API without them");
  };
  /** Other line breaks don't make another text. */
  const plain = (l: Located | undefined): string => {
    if (l === undefined) return "";
    let known = words.get(l.node);
    if (known === undefined) words.set(l.node, (known = valueOf(l).split(/\s+/).filter(Boolean).join(" ")));
    return known;
  };

  const isNew = (known: Map<Node, Set<Node>>, b: Node, a: Node) => {
    const others = known.get(b);
    if (others === undefined) known.set(b, new Set([a]));
    else if (others.has(a)) return false;
    else others.add(a);
    return true;
  };

  const text = (key: string, b: Located, a: Located, what: string, place: Pick<Place, "subject" | "group">) => {
    const own = (v: Version, l: Located) => refOf(l.node) === undefined || (v.besideRef && isString(get(l.node, key)));
    if (!own(before, b) && !own(after, a)) return; // that of what it refers to is looked at there
    const [was, is] = [textAt(before, b, key), textAt(after, a, key)];
    if (!isNew(told, (was ?? b).node, (is ?? a).node)) return;
    const [x, y] = [plain(was), plain(is)];
    if (x === y) return;
    const [from, to] = excerpts(x, y);
    const how = x === "" ? `was added: ${to}` : y === "" ? `was removed. It was ${from}` : `changed from ${from} to ${to}`;
    out.push({
      kind: "description-changed",
      direction: "none",
      message: `The ${key} of ${what} ${how}`,
      subject: place.subject,
      group: place.group,
      before: was ?? b,
      after: is ?? a,
      text: { ...(x !== "" ? { before: whole(was) } : {}), ...(y !== "" ? { after: whole(is) } : {}) },
    });
  };

  const schema = ({ b: b0, a: a0, place }: Pair) => {
    const what = place.path.length === 0 ? place.what : `property "${readable(place.path)}" of ${place.what}`;
    text("description", b0, a0, what, { group: place.group, subject: place.path.length === 0 ? place.subject : `${place.subject} ${place.path.join("/")}` });
    const [b, a] = [derefPure(before.graph, b0), derefPure(after.graph, a0)];
    if (!isNew(seen, b.node, a.node)) return;
    for (const { node } of [b, a]) for (const key of ["properties", "allOf", "oneOf", "anyOf"]) {
      const inside = get(node, key);
      spend(1 + (inside?.kind === "object" ? inside.entries.length : inside?.kind === "array" ? inside.items.length : 0));
    }
    const name = a.node === a0.node ? undefined : /^\/components\/schemas\/([^/]+)$/.exec(encodePointer(a.pointer))?.[1];
    const at: Place = name === undefined ? place : { what: `schema "${name}"`, subject: `schema ${name}`, group: `schema ${name}`, path: [] };
    if (b.node !== b0.node || a.node !== a0.node) text("description", b, a, name === undefined ? what : at.what, at);
    const next = (x: Located | undefined, y: Located | undefined, ...path: string[]) => {
      if (x?.node.kind === "object" && y?.node.kind === "object") left.push({ b: x, a: y, place: { ...at, path: [...at.path, ...path] } });
    };
    const ys = entries(a, "properties");
    for (const [key, x] of entries(b, "properties")) next(x, ys.get(key), key);
    next(step(b, "items"), step(a, "items"), "[]");
    next(step(b, "additionalProperties"), step(a, "additionalProperties"), "*");
    for (const key of ["allOf", "oneOf", "anyOf"]) {
      const [x, y] = [parts(b, key), parts(a, key)];
      for (const [id, part] of x) next(part, y.get(id));
    }
  };

  const content = (b: Located, a: Located, place: Omit<Place, "path">) => {
    const ys = entries(a, "content");
    for (const [type, x] of entries(b, "content")) {
      const y = ys.get(type);
      const [bs, as] = y === undefined ? [] : [step(derefPure(before.graph, x), "schema"), step(derefPure(after.graph, y), "schema")];
      if (bs !== undefined && as !== undefined) left.push({ b: bs, a: as, place: { ...place, subject: `${place.subject} ${type}`, path: [] } });
    }
  };
  const part = (b: Located | undefined, a: Located | undefined, place: Omit<Place, "path">) => {
    if (b === undefined || a === undefined || !isNew(visited, b.node, a.node)) return; // added or removed: there is another change for that
    text("description", b, a, place.what, place);
    const [x, y] = [derefPure(before.graph, b), derefPure(after.graph, a)];
    const at = (y.node === a.node ? undefined : shared(y)) ?? place;
    if (x.node !== b.node || y.node !== a.node) text("description", x, y, at.what, at);
    content(x, y, at);
    const [bs, as] = [step(x, "schema"), step(y, "schema")]; // of a parameter
    if (bs !== undefined && as !== undefined) left.push({ b: bs, a: as, place: { ...at, what: `the schema of ${at.what}`, path: [] } });
  };

  for (const { group, subject, before: b, after: a, parameters } of operations) {
    for (const key of ["summary", "description"]) text(key, b, a, group, { group, subject });
    for (const p of parameters) part(p.before, p.after, { what: `${p.what} of ${group}`, subject: p.subject, group });
    if (!isNew(visited, b.node, a.node)) continue; // paths can share an operation
    part(step(b, "requestBody"), step(a, "requestBody"), { what: `the request body of ${group}`, subject: `${subject} request`, group });
    const ys = entries(a, "responses");
    for (const [status, x] of entries(b, "responses")) part(x, ys.get(status), { what: `the ${status} response of ${group}`, subject: `${subject} ${status}`, group });
  }
  for (let pair = left.pop(); pair !== undefined; pair = left.pop()) schema(pair);
  return out;
}

const SHARED: Readonly<Record<string, string>> = { parameters: "parameter", requestBodies: "request body", responses: "response" };

/** What to call a part that several operations can refer to. */
function shared({ pointer }: Located): Omit<Place, "path"> | undefined {
  const [root, type, name, ...rest] = pointer;
  const kind = root === "components" && rest.length === 0 && name !== undefined ? SHARED[String(type)] : undefined;
  return kind === undefined ? undefined : { what: `the shared ${kind} "${name}"`, subject: `${kind} ${name}`, group: `${kind} ${name}` };
}

/** The members of an `allOf` and such: by where they refer to, the others by their place among those. */
function parts(owner: Located, key: string): Map<string, Located> {
  const list = get(owner.node, key);
  let others = 0;
  return new Map(list?.kind === "array" ? list.items.map((node, i) => [refOf(node) ?? `#${others++}`, child(owner, [key, i], node)]) : []);
}

function textAt({ graph, besideRef }: Version, from: Located, key: string): Located | undefined {
  let at = from;
  for (let i = 0; i < MOST_REFS; i++) {
    const ref = refOf(at.node);
    const found = step(at, key);
    if (found !== undefined && isString(found.node) && (ref === undefined || besideRef)) return found;
    const target = ref === undefined ? undefined : graph.resolve(at.doc, ref, at.node);
    if (target === undefined) return undefined;
    at = target;
  }
  return undefined;
}

const valueOf = (l: Located | undefined) => (l !== undefined && isString(l.node) ? l.node.value : "");
const whole = (l: Located | undefined) => {
  const value = valueOf(l);
  return value.length > MOST_TEXT ? `${value.slice(0, MOST_TEXT).toWellFormed()}…` : value;
};

/** The part of long texts in which they differ. */
function excerpts(was: string, is: string): [string, string] {
  let same = 0;
  while (same < was.length && was[same] === is[same]) same++;
  const start = Math.max(was.length, is.length) <= SHOWN ? 0 : Math.max(0, same - 30);
  const cut = (s: string) => JSON.stringify(`${start > 0 ? "…" : ""}${s.slice(start, start + SHOWN).toWellFormed()}${s.length > start + SHOWN ? "…" : ""}`);
  return [cut(was), cut(is)];
}

const readable = (path: readonly string[]) => path.reduce((out, s) => (s === "[]" ? `${out}[]` : out === "" ? s : `${out}.${s}`), "");
