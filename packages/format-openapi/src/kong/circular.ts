import { at, decodePointer, get, isArray, isObject, isString, type Node } from "@apiward/engine";

/**
 * Where decK says "infinite circular reference detected" and stops. Its library goes through the
 * references in the order of the document, and looks at each circle when it closes. This does the
 * same, so that circles that decK accepts aren't reported.
 */

const CHOICES = ["allOf", "oneOf", "anyOf"];

const refOf = (n: Node | undefined): string | undefined => {
  const ref = get(n, "$ref");
  return isString(ref) && ref.value.startsWith("#/") ? ref.value : undefined;
};

/** Circles of references, each as the references it goes through. */
export function endlessCircles(root: Node): string[][] {
  const used = memo((ref) => references(target(root, ref)));
  const needed = memo((ref) => [...requiredBy(target(root, ref))]);
  const found = new Map<string, string[]>();
  const done = new Set<string>();
  /** Reached again through allOf, oneOf or anyOf: decK takes that as a way out. */
  const free = new Set<string>();

  const visit = (ref: string, journey: Set<string>) => {
    journey.add(ref);
    if (used(ref).some((u) => u.ref === ref && u.choice)) free.add(ref);
    for (const { ref: next, choice } of used(ref)) {
      if (journey.has(next)) {
        if (choice) free.add(next);
        else if (!free.has(next) && !found.has(next)) {
          const circle = shortestCircle(next, needed);
          if (circle !== undefined) found.set(next, circle);
        }
      } else if (!done.has(next)) visit(next, journey);
    }
    journey.delete(ref);
    done.add(ref);
  };
  for (const { ref } of references(root)) if (!done.has(ref)) visit(ref, new Set());
  return [...found.values()];
}

function memo<T>(make: (ref: string) => T): (ref: string) => T {
  const known = new Map<string, T>();
  return (ref) => {
    let value = known.get(ref);
    if (value === undefined) known.set(ref, (value = make(ref)));
    return value;
  };
}

function target(root: Node, ref: string): Node | undefined {
  const path = decodePointer(ref.slice(1));
  return path === undefined ? undefined : at(root, path);
}

function references(node: Node | undefined, choice = false, out: { ref: string; choice: boolean }[] = []): { ref: string; choice: boolean }[] {
  if (isArray(node)) for (const item of node.items) references(item, choice, out);
  else if (isObject(node)) {
    const ref = refOf(node);
    if (ref !== undefined) out.push({ ref, choice });
    else for (const e of node.entries) if (e.key !== "example" && e.key !== "examples") references(e.value, choice || CHOICES.includes(e.key), out);
  }
  return out;
}

/** The references without which a value isn't complete, as decK sees it: an array may not be empty, for example. */
function requiredBy(schema: Node | undefined, out = new Set<string>()): Set<string> {
  const ref = refOf(schema);
  if (ref !== undefined) out.add(ref);
  const required = get(schema, "required");
  const properties = get(schema, "properties");
  if (!isArray(required) || !isObject(properties)) return out;
  for (const { value } of properties.entries) {
    if (get(value, "properties") !== undefined) requiredBy(value, out);
    for (const key of CHOICES) {
      const choices = get(value, key);
      if (isArray(choices)) for (const c of choices.items) requiredBy(c, out);
    }
  }
  for (const name of required.items) {
    const property = isString(name) ? get(properties, name.value) : undefined;
    const needed = refOf(property) ?? refOf(get(property, "items"));
    if (needed !== undefined) out.add(needed);
  }
  return out;
}

function shortestCircle(start: string, next: (ref: string) => readonly string[]): string[] | undefined {
  const from = new Map<string, string | undefined>([[start, undefined]]);
  const queue = [start];
  for (let ref = queue.shift(); ref !== undefined; ref = queue.shift()) {
    for (const n of next(ref)) {
      if (n === start) {
        const circle: string[] = [];
        for (let r: string | undefined = ref; r !== undefined; r = from.get(r)) circle.unshift(r);
        return circle;
      }
      if (!from.has(n)) {
        from.set(n, ref);
        queue.push(n);
      }
    }
  }
  return undefined;
}
