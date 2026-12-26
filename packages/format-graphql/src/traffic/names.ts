/** Names in messages. Those of a request can be as long as someone likes. */
export const clipped = (name: string): string => (name.length > 80 ? `${name.slice(0, 79)}…` : name);

const MOST = 20;

/** The first of many. */
export function some(names: Iterable<string>): string {
  const first: string[] = [];
  for (const name of names) {
    if (first.length === MOST) return `${first.join(", ")}, …`;
    first.push(clipped(name));
  }
  return first.join(", ");
}
