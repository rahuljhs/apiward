/** Whether something holds: known already, or decided by any or all of other ones. */
export type Claim<N> = boolean | { readonly need: "any" | "all"; readonly of: readonly N[] };

/**
 * Whether `start` holds, where schemas decide it for each other through references. Each is looked at once,
 * however they are connected, and what is found is kept in `known`. What only a circle would decide doesn't hold.
 */
export function holds<N>(start: N, known: Map<N, boolean>, look: (n: N) => Claim<N>): boolean {
  const earlier = known.get(start);
  if (earlier !== undefined) return earlier;
  /** How many of its parts a node still waits for, and who waits for a node. */
  const waits = new Map<N, number>();
  const waiting = new Map<N, N[]>();
  const settled: N[] = [];
  const left = [start];
  for (let n = left.pop(); n !== undefined; n = left.pop()) {
    if (waits.has(n)) continue;
    const claim = known.get(n) ?? look(n);
    if (typeof claim === "boolean") {
      waits.set(n, claim ? 0 : Infinity);
      if (claim) settled.push(n);
      continue;
    }
    const count = claim.need === "all" ? claim.of.length : claim.of.length === 0 ? Infinity : 1;
    waits.set(n, count);
    if (count === 0) settled.push(n);
    for (const part of claim.of) {
      const others = waiting.get(part);
      if (others === undefined) waiting.set(part, [n]);
      else others.push(n);
      left.push(part);
    }
  }
  for (let n = settled.pop(); n !== undefined; n = settled.pop()) {
    known.set(n, true);
    for (const w of waiting.get(n) ?? []) {
      const count = (waits.get(w) as number) - 1;
      waits.set(w, count);
      if (count === 0) settled.push(w);
    }
  }
  for (const n of waits.keys()) if (!known.has(n)) known.set(n, false);
  return known.get(start) as boolean;
}
