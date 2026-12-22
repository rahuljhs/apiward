import { at, decodePointer, get, isArray, isObject, isString, type Node } from "@apiward/engine";

/**
 * Where decK says "infinite circular reference detected" and stops. Whether it does depends on the way
 * its library (libopenapi, index/resolver_*.go) goes through the references: it visits each once, and
 * judges a circle only where it closes. So this goes the same way, with the same exceptions.
 */

const CHOICES = ["allOf", "oneOf", "anyOf"];
/** The library doesn't follow a longer chain of references. */
const MAX_JOURNEY = 100;
/** For finding the names in all circles together. Without them, a circle is still reported. */
const MAX_NAMING = 200_000;
/**
 * References can lead to parts of what others lead to, again and again, so the steps have a limit: this many, and
 * a few for each node of the description. GitHub's takes 150,000 in all.
 */
const FREE_STEPS = 400_000;
const STEPS_PER_NODE = 3;

const refOf = (n: Node | undefined): string | undefined => {
  const ref = get(n, "$ref");
  return isString(ref) && ref.value.startsWith("#/") ? ref.value : undefined;
};

export interface Circle {
  readonly refs: readonly string[];
  readonly partly?: true;
}

export interface Circles {
  /** Each as the references it goes through. `partly` when only the first is known. */
  readonly circles: readonly Circle[];
  /** There can be others: the references are too tangled to follow them all. */
  readonly tangled: boolean;
}

/**
 * What the library does with a schema, in order. `enter` is a nested object or list, which it leaves out (up to
 * `end`) when the schema has turned out to be part of a circle by then.
 */
type Step = { readonly enter: true; end: number } | { readonly enter?: false; readonly ref: string; readonly choice: boolean };

interface Frame {
  readonly ref: string;
  readonly steps: readonly Step[];
  at: number;
  /** References that are visited after the schema has been read. Those in a choice are visited at once. */
  readonly later: string[];
  next: number;
}

class Tangled extends Error {}

export function endlessCircles(root: Node): Circles {
  const circles: Circle[] = [];
  try {
    search(root, circles);
    return { circles, tangled: false };
  } catch (err) {
    if (err instanceof Tangled) return { circles, tangled: true };
    throw err;
  }
}

/** Adds the circles to `circles`. */
function search(root: Node, circles: Circle[]): void {
  const targets = memo((ref) => {
    const path = decodePointer(ref.slice(1));
    return path === undefined ? undefined : at(root, path);
  });
  const spend = (n: number) => {
    if ((left -= n) < 0) throw new Tangled();
  };
  const { refs, nodes } = inOrder(root);
  let left = FREE_STEPS + STEPS_PER_NODE * nodes;
  const all = refs.filter((ref) => targets(ref) !== undefined);
  let needs: Needs | undefined; // most descriptions have no circle at all
  /** Where a reported circle starts. */
  const reported = new Set<string>();
  const seen = new Set<string>();
  /** Part of a circle that was looked at already, endless or not. */
  const circular = new Set<string>();

  const judge = (ref: string) => {
    circular.add(ref);
    seen.add(ref);
    needs ??= new Needs(all, (r) => requiredBy(targets(r), spend));
    const circle = needs.endless(ref);
    if (circle === undefined) return;
    // Several can lead to the same schema that needs itself.
    const first = circle.refs[0] as string;
    if (reported.has(first)) return;
    reported.add(first);
    circles.push(circle);
  };

  // A list instead of calls: a chain of references through nested schemas can be longer than the stack
  const journey = new Set<string>();
  const frames: Frame[] = [];
  const visit = (ref: string) => {
    if (seen.has(ref)) return;
    journey.add(ref);
    frames.push({ ref, steps: journey.size > MAX_JOURNEY ? [] : stepsIn(targets(ref), (r) => targets(r) !== undefined, spend), at: 0, later: [], next: 0 });
  };
  for (const start of all) {
    visit(start);
    for (let f = frames.at(-1); f !== undefined; f = frames.at(-1)) {
      const step = f.steps[f.at];
      if (step !== undefined) {
        f.at++;
        if (step.enter) {
          if (circular.has(f.ref)) f.at = step.end;
        } else if (!step.choice) f.later.push(step.ref);
        else if (journey.has(step.ref)) {
          // A way out, as decK sees it
          circular.add(step.ref);
          seen.add(step.ref);
        } else visit(step.ref);
        continue;
      }
      const next = f.later[f.next++];
      if (next === undefined) {
        frames.pop();
        journey.delete(f.ref);
        seen.add(f.ref);
      } else if (!journey.has(next)) visit(next);
      else if (!circular.has(next)) judge(next);
    }
  }
}

function stepsIn(schema: Node | undefined, exists: (ref: string) => boolean, spend: (steps: number) => void): Step[] {
  const out: Step[] = [];
  const nested = (child: Node, parent: Node) => {
    if (!isArray(child) && !isObject(child)) return;
    const enter = { enter: true as const, end: 0 };
    out.push(enter);
    read(child, parent);
    enter.end = out.length;
  };
  const read = (node: Node | undefined, parent: Node | undefined) => {
    if (isArray(node)) {
      spend(node.items.length);
      for (const item of node.items) nested(item, node);
    } else if (isObject(node)) {
      spend(node.entries.length);
      for (const { key, value } of node.entries) {
        if (key === "example" || key === "examples") continue;
        if (key === "$ref" && isString(value)) {
          if (value.value.startsWith("#/") && exists(value.value)) out.push({ ref: value.value, choice: false });
        } else if (CHOICES.includes(key) && get(parent, "properties") === undefined) {
          if (isArray(value)) spend(value.items.length);
          for (const choice of isArray(value) ? value.items : [get(value, "items") ?? value]) {
            const ref = refOf(choice);
            if (ref === undefined) {
              if (isArray(value)) read(choice, undefined);
            } else if (exists(ref)) out.push({ ref, choice: true });
          }
        } else nested(value, node);
      }
    }
  };
  read(schema, undefined);
  return out;
}

function memo<T>(make: (ref: string) => T): (ref: string) => T {
  const known = new Map<string, T>();
  return (ref) => {
    if (!known.has(ref)) known.set(ref, make(ref));
    return known.get(ref) as T;
  };
}

/** Every reference once, in the order in which the library starts from them: as in the document, and then those that are only in choices, by name. */
function inOrder(root: Node): { refs: string[]; nodes: number } {
  let nodes = 0;
  const plain = new Set<string>();
  const inChoice = new Set<string>();
  const collect = (node: Node, choice: boolean) => {
    nodes++;
    if (isArray(node)) for (const item of node.items) collect(item, choice);
    else if (isObject(node)) {
      const ref = refOf(node);
      if (ref !== undefined) (choice ? inChoice : plain).add(ref);
      else {
        // Whatever comes after a choice in the same object counts as in it
        let after = choice;
        for (const e of node.entries) {
          if (CHOICES.includes(e.key) && (isArray(e.value) || isObject(e.value))) after = true;
          if (e.key !== "example" && e.key !== "examples") collect(e.value, after);
        }
      }
    }
  };
  collect(root, false);
  return { refs: [...new Set([...plain, ...[...inChoice].sort()])], nodes };
}

/** The references without which a value isn't complete, as decK sees it: an array may not be empty, for example, and each choice counts. */
function requiredBy(schema: Node | undefined, spend: (steps: number) => void, out = new Set<string>()): Set<string> {
  const add = (n: Node | undefined) => {
    const ref = refOf(n) ?? refOf(get(n, "items"));
    if (ref !== undefined) out.add(ref);
  };
  if (refOf(schema) !== undefined) add(schema);
  const required = get(schema, "required");
  const properties = get(schema, "properties");
  if (!isArray(required) || !isObject(properties)) return out;
  spend(properties.entries.length + required.items.length);
  for (const { value } of properties.entries) {
    if (get(value, "properties") !== undefined) requiredBy(value, spend, out);
    for (const key of CHOICES) {
      const choices = get(value, key);
      if (!isArray(choices)) continue;
      spend(choices.items.length);
      choices.items.forEach(add);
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
  private readonly size = new Map<number, number>();
  private steps = 0;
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
        this.size.set(i, (this.size.get(i) ?? 0) + 1);
        for (const b of before.get(top) ?? []) stack.push(b);
      }
    });
  }

  /** decK's search from a schema stops when it is back at it, or at a schema that needs itself: the shortest circle, or that schema. */
  endless(start: string): Circle | undefined {
    const self = this.selfish.get(start);
    if (self === start) return { refs: [start] };
    const group = this.group.get(start);
    // Alone in its group, it doesn't lead back to itself
    if (group === undefined || this.size.get(group) === 1) return self === undefined ? undefined : { refs: [self] };
    const from = new Map<string, string | undefined>([[start, undefined]]);
    for (const ref of from.keys()) {
      for (const n of this.next.get(ref) ?? []) {
        if (++this.steps > MAX_NAMING) return { refs: [start], partly: true };
        if (n === start) {
          const refs: string[] = [];
          for (let r: string | undefined = ref; r !== undefined; r = from.get(r)) refs.push(r);
          return { refs: refs.reverse() };
        }
        if (!from.has(n) && this.group.get(n) === group) from.set(n, ref);
      }
    }
    return undefined;
  }
}
