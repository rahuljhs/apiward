/**
 * The shared document model (architecture §3.2). Every format pack parses into
 * this tree; nothing later in the pipeline sees a "plain object" copy.
 */

/**
 * Source range as UTF-16 code-unit offsets into `Document.text` (end exclusive).
 * Line/column are computed on demand with `positionAt`.
 */
export interface Range {
  readonly file: string;
  readonly start: number;
  readonly end: number;
}

export interface Entry {
  readonly key: string;
  readonly keyRange: Range;
  readonly value: Node;
}

export interface ObjectNode {
  readonly kind: "object";
  readonly entries: readonly Entry[];
  readonly range: Range;
}

export interface ArrayNode {
  readonly kind: "array";
  readonly items: readonly Node[];
  readonly range: Range;
}

export type ScalarValue = string | number | boolean | null;

export interface ScalarNode {
  readonly kind: "scalar";
  readonly value: ScalarValue;
  readonly range: Range;
  /** How the scalar was written. Set by the YAML parser; used by FR-CP-3 (ambiguous YAML 1.1 values). */
  readonly style?: "plain" | "single" | "double" | "literal" | "folded";
}

export type Node = ObjectNode | ArrayNode | ScalarNode;

export interface Position {
  /** 1-based line. */
  readonly line: number;
  /** 1-based column, counted in UTF-16 code units. */
  readonly column: number;
}

/** A parsed source file. */
export interface Document {
  readonly uri: string;
  readonly text: string;
  readonly root: Node;
}

export type PointerSegment = string | number;

// ---------------------------------------------------------------------------
// Object access

const INDEX_THRESHOLD = 16;
const indexCache = new WeakMap<ObjectNode, Map<string, Entry>>();

/** Look up a key on an object node. Large objects get a cached index. */
export function getEntry(node: Node | undefined, key: string): Entry | undefined {
  if (node === undefined || node.kind !== "object") return undefined;
  const entries = node.entries;
  if (entries.length < INDEX_THRESHOLD) {
    for (const e of entries) if (e.key === key) return e;
    return undefined;
  }
  let index = indexCache.get(node);
  if (index === undefined) {
    index = new Map();
    // First occurrence wins, matching the linear search above.
    for (const e of entries) if (!index.has(e.key)) index.set(e.key, e);
    indexCache.set(node, index);
  }
  return index.get(key);
}

export function get(node: Node | undefined, key: string): Node | undefined {
  return getEntry(node, key)?.value;
}

export function getString(node: Node | undefined, key: string): string | undefined {
  const v = get(node, key);
  return v?.kind === "scalar" && typeof v.value === "string" ? v.value : undefined;
}

export function isObject(node: Node | undefined): node is ObjectNode {
  return node?.kind === "object";
}

export function isArray(node: Node | undefined): node is ArrayNode {
  return node?.kind === "array";
}

export function isString(node: Node | undefined): node is ScalarNode & { value: string } {
  return node?.kind === "scalar" && typeof node.value === "string";
}

/** Follow a JSON pointer's segments from a node. */
export function at(node: Node | undefined, segments: readonly PointerSegment[]): Node | undefined {
  let current = node;
  for (const seg of segments) {
    if (current === undefined) return undefined;
    if (current.kind === "object") current = get(current, String(seg));
    else if (current.kind === "array") {
      const i = typeof seg === "number" ? seg : /^(0|[1-9]\d*)$/.test(seg) ? Number(seg) : -1;
      current = i >= 0 ? current.items[i] : undefined;
    } else return undefined;
  }
  return current;
}

/** Convert a node to a plain JS value (for tests, examples and fix previews). */
export function toValue(node: Node): unknown {
  switch (node.kind) {
    case "scalar":
      return node.value;
    case "array":
      return node.items.map(toValue);
    case "object": {
      const out: Record<string, unknown> = {};
      for (const e of node.entries) {
        // First occurrence wins. Own-property checks only: inherited names such as
        // "constructor" are ordinary keys, and "__proto__" must not set the prototype.
        if (Object.hasOwn(out, e.key)) continue;
        if (e.key === "__proto__") {
          Object.defineProperty(out, e.key, { value: toValue(e.value), enumerable: true, writable: true, configurable: true });
        } else {
          out[e.key] = toValue(e.value);
        }
      }
      return out;
    }
  }
}

/**
 * Build a node tree from a plain JS value. Ranges are empty, so this is meant
 * for tests and generated content, not for parsed source.
 */
export function fromValue(value: unknown, file = "mem:///value.json"): Node {
  const range: Range = { file, start: 0, end: 0 };
  if (Array.isArray(value)) return { kind: "array", items: value.map((v) => fromValue(v, file)), range };
  if (value !== null && typeof value === "object") {
    const entries: Entry[] = Object.entries(value).map(([key, v]) => ({
      key,
      keyRange: range,
      value: fromValue(v, file),
    }));
    return { kind: "object", entries, range };
  }
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return { kind: "scalar", value, range };
  }
  throw new TypeError(`fromValue: unsupported value of type ${typeof value}`);
}

// ---------------------------------------------------------------------------
// JSON pointers (RFC 6901)

export function encodePointer(segments: readonly PointerSegment[]): string {
  if (segments.length === 0) return "";
  return "/" + segments.map((s) => String(s).replaceAll("~", "~0").replaceAll("/", "~1")).join("/");
}

export function decodePointer(pointer: string): string[] | undefined {
  if (pointer === "") return [];
  if (!pointer.startsWith("/")) return undefined;
  return pointer
    .slice(1)
    .split("/")
    .map((s) => s.replaceAll("~1", "/").replaceAll("~0", "~"));
}

// ---------------------------------------------------------------------------
// Line/column lookup

const lineStarts = new WeakMap<Document, number[]>();

function getLineStarts(doc: Document): number[] {
  let starts = lineStarts.get(doc);
  if (starts === undefined) {
    starts = [0];
    const text = doc.text;
    // A search is many times faster than reading each character. \r\n counts at its \n, a \r alone counts too
    let lf = text.indexOf("\n");
    let cr = text.indexOf("\r");
    while (lf !== -1 || cr !== -1) {
      if (cr !== -1 && (lf === -1 || cr < lf)) {
        if (cr + 1 !== lf) starts.push(cr + 1);
        cr = text.indexOf("\r", cr + 1);
      } else {
        starts.push(lf + 1);
        lf = text.indexOf("\n", lf + 1);
      }
    }
    lineStarts.set(doc, starts);
  }
  return starts;
}

/** Convert an offset (UTF-16 index into doc.text) to a 1-based line and column. */
export function positionAt(doc: Document, offset: number): Position {
  const starts = getLineStarts(doc);
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if ((starts[mid] ?? 0) <= offset) lo = mid;
    else hi = mid - 1;
  }
  return { line: lo + 1, column: offset - (starts[lo] ?? 0) + 1 };
}
