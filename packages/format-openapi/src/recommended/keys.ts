import { isObject, type Node } from "@apiward/engine";

/** Whether an object has one of these keys. Goes through it once: most schemas have none of them. */
export function hasAny(node: Node | undefined, keys: ReadonlySet<string>): boolean {
  if (!isObject(node)) return false;
  for (const e of node.entries) if (keys.has(e.key)) return true;
  return false;
}
