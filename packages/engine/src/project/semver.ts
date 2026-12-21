/**
 * Minimal semver (https://semver.org) for pack and engine version ranges:
 * exact, ^, ~, comparators (>=, >, <, <=, =), x/* wildcards, space-separated
 * AND and `||` OR, hyphen ranges. Pre-release versions only match comparators
 * that name the same major.minor.patch with a pre-release (npm's rule).
 */

export interface SemVer {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly pre: readonly (string | number)[];
}

const VERSION = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export function parseVersion(text: string): SemVer | undefined {
  const m = VERSION.exec(text.trim());
  if (m === null) return undefined;
  const pre = m[4] === undefined ? [] : m[4].split(".").map((p) => (/^\d+$/.test(p) ? Number(p) : p));
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre };
}

export function compareVersions(a: SemVer, b: SemVer): number {
  for (const k of ["major", "minor", "patch"] as const) if (a[k] !== b[k]) return a[k] - b[k];
  if (a.pre.length === 0 || b.pre.length === 0) return b.pre.length - a.pre.length; // release > pre-release
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    const x = a.pre[i];
    const y = b.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    if (typeof x === "number" && typeof y === "number") return x - y;
    if (typeof x === "number") return -1;
    if (typeof y === "number") return 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

type Op = "<" | "<=" | ">" | ">=" | "=";
interface Comparator {
  readonly op: Op;
  readonly v: SemVer;
}

/** Partial version: missing or x/* parts are undefined. */
interface Partial {
  readonly major?: number;
  readonly minor?: number;
  readonly patch?: number;
  readonly pre: readonly (string | number)[];
}

function parsePartial(text: string): Partial | undefined {
  const m = /^v?(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(text);
  if (m === null) return undefined;
  const num = (s: string | undefined) => (s === undefined || /^[xX*]$/.test(s) ? undefined : Number(s));
  const major = num(m[1]);
  const minor = major === undefined ? undefined : num(m[2]);
  const patch = minor === undefined ? undefined : num(m[3]);
  const pre = m[4] === undefined ? [] : m[4].split(".").map((p) => (/^\d+$/.test(p) ? Number(p) : p));
  return { ...(major !== undefined && { major }), ...(minor !== undefined && { minor }), ...(patch !== undefined && { patch }), pre };
}

const v = (major: number, minor: number, patch: number, pre: readonly (string | number)[] = []): SemVer => ({ major, minor, patch, pre });

/** Expand one range token (e.g. "^1.2", "~1", ">=2.0.0", "1.x") into comparators. */
function expand(token: string): Comparator[] | undefined {
  const m = /^(\^|~|>=|<=|>|<|=)?(.*)$/.exec(token);
  if (m === null) return undefined;
  const op = m[1] ?? "";
  const p = parsePartial(m[2] ?? "");
  if (p === undefined) return undefined;
  const { major, minor, patch, pre } = p;
  if (major === undefined) return op === "<" || op === ">" ? [{ op: "<", v: v(0, 0, 0, [0]) }] : [];
  const lo = v(major, minor ?? 0, patch ?? 0, pre);
  switch (op) {
    case "^": {
      const hi = major > 0 || minor === undefined ? v(major + 1, 0, 0, [0]) : minor > 0 || patch === undefined ? v(0, minor + 1, 0, [0]) : v(0, 0, patch + 1, [0]);
      return [{ op: ">=", v: lo }, { op: "<", v: hi }];
    }
    case "~":
      return [{ op: ">=", v: lo }, { op: "<", v: minor === undefined ? v(major + 1, 0, 0, [0]) : v(major, minor + 1, 0, [0]) }];
    case ">":
      // >1 means >=2.0.0-0, >1.2 means >=1.3.0-0, >1.2.3 is exact
      if (minor === undefined) return [{ op: ">=", v: v(major + 1, 0, 0, [0]) }];
      if (patch === undefined) return [{ op: ">=", v: v(major, minor + 1, 0, [0]) }];
      return [{ op: ">", v: lo }];
    case "<=":
      // <=1 means <2.0.0-0, <=1.2 means <1.3.0-0, <=1.2.3 is exact
      if (minor === undefined) return [{ op: "<", v: v(major + 1, 0, 0, [0]) }];
      if (patch === undefined) return [{ op: "<", v: v(major, minor + 1, 0, [0]) }];
      return [{ op: "<=", v: lo }];
    case ">=":
    case "<":
      return [{ op, v: lo }];
    default:
      if (minor === undefined) return [{ op: ">=", v: lo }, { op: "<", v: v(major + 1, 0, 0, [0]) }];
      if (patch === undefined) return [{ op: ">=", v: lo }, { op: "<", v: v(major, minor + 1, 0, [0]) }];
      return [{ op: "=", v: lo }];
  }
}

function test(c: Comparator, x: SemVer): boolean {
  const d = compareVersions(x, c.v);
  switch (c.op) {
    case "<":
      return d < 0;
    case "<=":
      return d <= 0;
    case ">":
      return d > 0;
    case ">=":
      return d >= 0;
    case "=":
      return d === 0;
  }
}

/** Parse a range; undefined if it isn't valid semver range syntax. */
export function parseRange(range: string): Comparator[][] | undefined {
  const sets: Comparator[][] = [];
  for (const alt of range.split("||")) {
    const text = alt.trim();
    const words = text.split(/\s+/);
    const hyphen = words.length === 3 && words[1] === "-" ? [text, words[0], words[2]] : null;
    const tokens = hyphen ? [`>=${hyphen[1]}`, `<=${hyphen[2]}`] : text === "" ? ["*"] : text.replace(/(\^|~|>=|<=|>|<|=)\s+/g, "$1").split(/\s+/);
    const set: Comparator[] = [];
    for (const t of tokens) {
      const cs = expand(t);
      if (cs === undefined) return undefined;
      set.push(...cs);
    }
    sets.push(set);
  }
  return sets;
}

export function satisfies(version: string, range: string): boolean {
  const x = parseVersion(version);
  const sets = parseRange(range);
  if (x === undefined || sets === undefined) return false;
  return sets.some((set) => {
    if (!set.every((c) => test(c, x))) return false;
    if (x.pre.length === 0) return true;
    // A pre-release only matches if some comparator names the same [major, minor, patch] with a pre-release.
    return set.some((c) => c.v.pre.length > 0 && c.v.pre[0] !== 0 && c.v.major === x.major && c.v.minor === x.minor && c.v.patch === x.patch);
  });
}
