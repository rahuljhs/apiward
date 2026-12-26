/** The old and new value of a change, for programs: they shouldn't have to read the message. */
export interface ChangeDetails {
  /** What has the values, such as `maximum`, `enum` or `status`. The kinds list theirs. */
  readonly field: string;
  /** A JSON value. Missing if there was none. */
  readonly before?: unknown;
  /** A JSON value. Missing if there is none any more. */
  readonly after?: unknown;
}

/** Characters of the two values together, as JSON. With more, a change has no details: half a value would be a wrong one. */
export const MOST_DETAIL = 10_000;
/** The same for all changes of one comparison: thousands of places can share a schema. */
export const MOST_DETAILS = 2_000_000;
/** Lists and objects in each other. Each level is indented in the output. */
const DEEPEST = 10;

const sizes = new WeakMap<ChangeDetails, number>();

/** The size of the values as JSON; Infinity if they are too large, too deep, or can't be written exactly in JSON. */
export function sizeOfDetails(details: ChangeDetails): number {
  let size = sizes.get(details);
  if (size === undefined) {
    size = 0;
    for (const value of [details.before, details.after]) if (value !== undefined) size = add(value, size, 0);
    sizes.set(details, size);
  }
  return size;
}

/** `size` with that of `value`. Stops when it is too much. */
function add(value: unknown, size: number, depth: number): number {
  if (typeof value === "string") return value.length > MOST_DETAIL ? Infinity : limited(size + JSON.stringify(value).length);
  // `.inf` in YAML, or a number that was rounded when it was read
  if (typeof value === "number") return !Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)) ? Infinity : limited(size + String(value).length);
  if (typeof value !== "object" || value === null) return limited(size + 5);
  if (depth === DEEPEST) return Infinity;
  let sum = size + 2;
  if (Array.isArray(value)) {
    for (const item of value) if ((sum = add(item, sum + 1, depth + 1)) === Infinity) break;
  } else {
    for (const [key, item] of Object.entries(value)) if ((sum = add(item, add(key, sum + 2, depth), depth + 1)) === Infinity) break;
  }
  return limited(sum);
}

const limited = (size: number) => (size > MOST_DETAIL ? Infinity : size);

/**
 * `details` of a change, to spread into it; undefined stands for a value that isn't set. Nothing if the
 * values are too large, or are the same in JSON, so that what changed is something else.
 */
export function detailsOf(field: string, before: unknown, after: unknown): { readonly details?: ChangeDetails } {
  const details: ChangeDetails = { field, ...(before !== undefined ? { before } : {}), ...(after !== undefined ? { after } : {}) };
  if (sizeOfDetails(details) === Infinity || JSON.stringify(before) === JSON.stringify(after)) return {};
  return { details };
}
