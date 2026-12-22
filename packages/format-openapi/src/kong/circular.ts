import { at, decodePointer, get, isArray, isObject, isString, type Node } from "@apiward/engine";

/**
 * Where decK says "infinite circular reference detected" and stops. Whether it does depends on the way
 * its library (libopenapi, index/resolver_*.go) goes through the references: it visits each once, and
 * judges a circle only where it closes. So this goes the same way, with the same exceptions.
 */

const CHOICES = ["allOf", "oneOf", "anyOf"];
/** The library doesn't follow a longer chain of references. */
const MAX_JOURNEY = 100;
/** decK stops at the first. More than these help nobody, and each costs a search. */
const MAX_CIRCLES = 20;

const refOf = (n: Node | undefined): string | undefined => {
  const ref = get(n, "$ref");
  return isString(ref) && ref.value.startsWith("#/") ? ref.value : undefined;
};

/** Circles of references, each as the references it goes through. */
export function endlessCircles(root: Node): string[][] {
  const targets = memo((ref) => {
    const path = decodePointer(ref.slice(1));
    return path === undefined ? undefined : at(root, path);
  });
  const all = inOrder(root).filter((ref) => targets(ref) !== undefined);
  let needs: Needs | undefined; // most descriptions have no circle at all
  const found: string[][] = [];
  /** Those in a circle that was found: the same one, from another start, says nothing new. */
  const reported = new Set<string>();
  const seen = new Set<string>();
  /** Part of a circle that was looked at already, endless or not. */
  const circular = new Set<string>();

  const visit = (ref: string, journey: Set<string>) => {
    if (seen.has(ref)) return;
    journey.add(ref);
    for (const next of relatives(ref, targets(ref), undefined, journey)) {
      if (!journey.has(next)) visit(next, journey);
      else if (!circular.has(next)) {
        needs ??= new Needs(all, (r) => requiredBy(targets(r)));
        const circle = found.length < MAX_CIRCLES && !reported.has(next) ? needs.endless(next) : undefined;
        if (circle !== undefined && !(circle.length === 1 && reported.has(circle[0] as string))) {
          found.push(circle);
          for (const r of circle) reported.add(r);
        }
        circular.add(next);
        seen.add(next);
      }
    }
    journey.delete(ref);
    seen.add(ref);
  };

  /** The references in a schema that are visited after it. Those in a choice are visited at once, and one that leads back is a way out. */
  const relatives = (ref: string, node: Node | undefined, parent: Node | undefined, journey: Set<string>): string[] => {
    if (journey.size > MAX_JOURNEY) return [];
    const nested = (child: Node) => (circular.has(ref) ? [] : relatives(ref, child, node, journey));
    if (isArray(node)) return node.items.flatMap(nested);
    if (!isObject(node)) return [];
    const out: string[] = [];
    for (const { key, value } of node.entries) {
      if (key === "example" || key === "examples") continue;
      if (key === "$ref" && isString(value)) {
        if (targets(value.value) !== undefined && value.value.startsWith("#/")) out.push(value.value);
      } else if (CHOICES.includes(key) && get(parent, "properties") === undefined) {
        for (const choice of isArray(value) ? value.items : [get(value, "items") ?? value]) {
          const next = refOf(choice);
          if (next === undefined) {
            if (isArray(value)) out.push(...relatives(ref, choice, undefined, journey));
          } else if (targets(next) !== undefined && !circular.has(next)) {
            if (journey.has(next)) {
              circular.add(next);
              seen.add(next);
            } else visit(next, journey);
          }
        }
      } else out.push(...nested(value));
    }
    return out;
  };

  for (const ref of all) visit(ref, new Set());
  return found;
}

function memo<T>(make: (ref: string) => T): (ref: string) => T {
  const known = new Map<string, T>();
  return (ref) => {
    if (!known.has(ref)) known.set(ref, make(ref));
    return known.get(ref) as T;
  };
}

/** Every reference once, in the order in which the library starts from them: as in the document, and then those that are only in choices, by name. */
function inOrder(root: Node): string[] {
  const plain = new Set<string>();
  const inChoice = new Set<string>();
  const collect = (node: Node, choice: boolean) => {
    if (isArray(node)) for (const item of node.items) collect(item, choice);
    else if (isObject(node)) {
      const ref = refOf(node);
      if (ref !== undefined) (choice ? inChoice : plain).add(ref);
      else for (const e of node.entries) if (e.key !== "example" && e.key !== "examples") collect(e.value, choice || CHOICES.includes(e.key));
    }
  };
  collect(root, false);
  return [...new Set([...plain, ...[...inChoice].sort()])];
}

/** The references without which a value isn't complete, as decK sees it: an array may not be empty, for example, and each choice counts. */
function requiredBy(schema: Node | undefined, out = new Set<string>()): Set<string> {
  const add = (n: Node | undefined) => {
    const ref = refOf(n) ?? refOf(get(n, "items"));
    if (ref !== undefined) out.add(ref);
  };
  if (refOf(schema) !== undefined) add(schema);
  const required = get(schema, "required");
  const properties = get(schema, "properties");
  if (!isArray(required) || !isObject(properties)) return out;
  for (const { value } of properties.entries) {
    if (get(value, "properties") !== undefined) requiredBy(value, out);
    for (const key of CHOICES) {
      const choices = get(value, key);
      if (isArray(choices)) choices.items.forEach(add);
    }
  }
  for (const name of required.items) if (isString(name)) add(get(properties, name.value));
  return out;
}

/** Which schemas need which, prepared so that asking about each of them stays quick. */
class Needs {
  private readonly next = new Map<string, readonly string[]>();
  /** The same number for schemas that need each other. */
  private readonly group = new Map<string, number>();
  /** For those that need, at some point, a schema that needs itself: the closest one. */
  private readonly selfish = new Map<string, string>();

  constructor(refs: readonly string[], required: (ref: string) => ReadonlySet<string>) {
    const known = new Set(refs);
    const before = new Map<string, string[]>(refs.map((r) => [r, []]));
    for (const r of refs) {
      const needed = [...required(r)].filter((n) => known.has(n));
      this.next.set(r, needed);
      for (const n of needed) before.get(n)?.push(r);
      if (needed.includes(r)) this.selfish.set(r, r);
    }
    // A Map can grow while it is read
    for (const [r, self] of this.selfish) for (const b of before.get(r) ?? []) if (!this.selfish.has(b)) this.selfish.set(b, self);
    // Kosaraju's algorithm: in the reverse order of leaving them, everything that leads to a schema is in its group
    const left: string[] = [];
    const entered = new Set<string>();
    for (const r of refs) {
      const stack: [string, number][] = entered.has(r) ? [] : [[r, 0]];
      entered.add(r);
      for (let top = stack.at(-1); top !== undefined; top = stack.at(-1)) {
        const n = this.next.get(top[0])?.[top[1]++];
        if (n === undefined) left.push((stack.pop() as [string, number])[0]);
        else if (!entered.has(n)) {
          entered.add(n);
          stack.push([n, 0]);
        }
      }
    }
    left.reverse().forEach((r, i) => {
      const stack = [r];
      for (let top = stack.pop(); top !== undefined; top = stack.pop()) {
        if (this.group.has(top)) continue;
        this.group.set(top, i);
        stack.push(...(before.get(top) ?? []));
      }
    });
  }

  /** decK's search from a schema stops when it is back at it, or at a schema that needs itself: the shortest circle, or that schema. */
  endless(start: string): string[] | undefined {
    const from = new Map<string, string | undefined>([[start, undefined]]);
    for (const ref of from.keys()) {
      for (const n of this.next.get(ref) ?? []) {
        if (n === start) {
          const circle: string[] = [];
          for (let r: string | undefined = ref; r !== undefined; r = from.get(r)) circle.unshift(r);
          return circle;
        }
        if (!from.has(n) && this.group.get(n) === this.group.get(start)) from.set(n, ref);
      }
    }
    const self = this.selfish.get(start);
    return self === undefined ? undefined : [self];
  }
}
