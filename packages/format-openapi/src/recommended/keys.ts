import { get, isObject, type Node } from "@apiward/engine";

/** Whether an object has one of these keys. Goes through a small one once: most schemas have none of them. */
export function hasAny(node: Node | undefined, keys: ReadonlySet<string>): boolean {
  if (!isObject(node)) return false;
  if (node.entries.length > keys.size) {
    // Thousands of references can lead to a large one, which has an index
    for (const k of keys) if (get(node, k) !== undefined) return true;
    return false;
  }
  for (const e of node.entries) if (keys.has(e.key)) return true;
  return false;
}
