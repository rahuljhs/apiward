/**
 * Spectral's JSONPath (JSONPath-Plus: JavaScript filters, `@property`, `^`,
 * unquoted names) → RFC 9535 with Apiward's `key()` and `type()`.
 * Throws `Unsupported` rather than translate something to a different meaning.
 */
import { translateIRegexp } from "@apiward/engine";

export class Unsupported extends Error {}

export interface Translated {
  readonly path: string;
  /** Ends in `~`: selects keys. */
  readonly keys: boolean;
  /** Small differences worth telling the user. */
  readonly notes: readonly string[];
}

type Selector = { readonly kind: "name"; readonly name: string } | { readonly kind: "raw"; readonly text: string } | { readonly kind: "filter"; readonly text: string };
interface Segment {
  readonly deep: boolean;
  readonly selectors: readonly Selector[];
}

export function translatePath(source: string): Translated {
  const s = source.trim();
  if (!s.startsWith("$")) throw new Unsupported(`"${source}" doesn't start with $`);
  const segments: Segment[] = [];
  const notes: string[] = [];
  let keys = false;
  let i = 1;
  while (i < s.length) {
    const c = s[i] as string;
    if (keys) throw new Unsupported('"~" in the middle of a path');
    if (c === "~") {
      keys = true;
      i++;
      continue;
    }
    if (c === "^") {
      parent(segments, notes);
      i++;
      continue;
    }
    let deep = false;
    if (c === ".") {
      // JSONPath-Plus reads `.[` as `..[`, and rulesets depend on it: $.paths.[*].requestBody
      deep = s[i + 1] === "." || s[i + 1] === "[";
      i += s[i + 1] === "." ? 2 : 1;
    } else if (c !== "[") throw new Unsupported(`unexpected "${c}" in "${source}"`);
    if (s[i] === "[") {
      const end = closing(s, i);
      segments.push({ deep, selectors: bracket(s.slice(i + 1, end)) });
      i = end + 1;
    } else {
      const m = /^(?:\*|[^.[\]~^\s()'"`]+)/.exec(s.slice(i));
      if (m === null) throw new Unsupported(`can't read "${source}" at character ${i + 1}`);
      segments.push({ deep, selectors: [m[0] === "*" ? { kind: "raw", text: "*" } : { kind: "name", name: m[0] }] });
      i += m[0].length;
    }
  }
  return { path: `$${segments.map(segmentText).join("")}`, keys, notes };
}

/** `X.S^` selects the X that have an S: move S into a filter on X. */
function parent(segments: Segment[], notes: string[]): void {
  const last = segments.pop();
  if (last === undefined) throw new Unsupported('"^" above the document root');
  if (last.deep) {
    notes.push("the document root itself is not checked");
    segments.push({ deep: true, selectors: [{ kind: "filter", text: `@${segmentText({ ...last, deep: false })}` }] });
    return;
  }
  const up = segments.pop();
  if (up === undefined) throw new Unsupported('"^" that selects the document root');
  const has = `@${segmentText(last)}`;
  const own = up.selectors.map((x) => (x.kind === "name" ? `key(@) == ${quote(x.name)}` : x.kind === "filter" ? x.text : x.text === "*" ? "" : undefined));
  if (own.includes(undefined)) throw new Unsupported('"^" above an array index');
  const text = own.includes("") ? has : own.length === 1 ? `${group(own[0] as string)} && ${has}` : `(${own.map((o) => group(o as string)).join(" || ")}) && ${has}`;
  segments.push({ deep: up.deep, selectors: [{ kind: "filter", text }] });
}

/** Whether `test` finds its match outside quotes, parentheses and brackets. */
function topLevel(text: string, test: (rest: string) => boolean): boolean {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string;
    if (c === "'") i = skip(text, i, c);
    else if (c === "(" || c === "[") depth++;
    else if (c === ")" || c === "]") depth--;
    else if (depth === 0 && test(text.slice(i))) return true;
  }
  return false;
}

function group(text: string): string {
  return topLevel(text, (r) => r.startsWith("||")) ? `(${text})` : text;
}

function segmentText(seg: Segment): string {
  const [one] = seg.selectors;
  if (seg.selectors.length === 1 && one !== undefined) {
    if (one.kind === "name" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(one.name)) return `${seg.deep ? ".." : "."}${one.name}`;
    if (one.kind === "raw" && one.text === "*" && !seg.deep) return "[*]";
  }
  return `${seg.deep ? ".." : ""}[${seg.selectors.map((x) => (x.kind === "name" ? quote(x.name) : x.kind === "filter" ? `?${x.text}` : x.text)).join(", ")}]`;
}

export function quote(s: string): string {
  return `'${s.replace(/[\\']/g, "\\$&").replace(/\n/g, "\\n").replace(/\r/g, "\\r").replace(/\t/g, "\\t")}'`;
}

/** Index of the `]` that closes the `[` at `open`, skipping strings and regular expressions. */
function closing(s: string, open: number): number {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    const c = s[i] as string;
    if (c === "'" || c === '"') i = skip(s, i, c);
    else if (c === "/" && /[(,=!&|]\s*$/.test(s.slice(open, i))) i = skipRegex(s, i);
    else if (c === "[") depth++;
    else if (c === "]" && --depth === 0) return i;
  }
  throw new Unsupported(`missing "]" in "${s}"`);
}

function skip(s: string, from: number, end: string): number {
  for (let i = from + 1; i < s.length; i++) {
    if (s[i] === "\\") i++;
    else if (s[i] === end) return i;
  }
  throw new Unsupported(`missing ${end} in "${s}"`);
}

function skipRegex(s: string, from: number): number {
  let inClass = false;
  for (let i = from + 1; i < s.length; i++) {
    if (s[i] === "\\") i++;
    else if (s[i] === "[") inClass = true;
    else if (s[i] === "]") inClass = false;
    else if (s[i] === "/" && !inClass) return i;
  }
  throw new Unsupported(`missing / in "${s}"`);
}

function bracket(inner: string): Selector[] {
  const t = inner.trim();
  if (t.startsWith("?")) {
    const text = translateFilter(t.slice(1).trim());
    return [text === true ? { kind: "raw", text: "*" } : { kind: "filter", text }];
  }
  if (t.startsWith("(")) throw new Unsupported(`computed index "[${t}]"`);
  const out: Selector[] = [];
  let rest = t;
  while (rest !== "") {
    const m = /^(?:'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"|([^,'"]+))\s*(?:,\s*|$)/.exec(rest);
    if (m === null) throw new Unsupported(`can't read "[${inner}]"`);
    const quoted = m[1] ?? m[2];
    const bare = m[3]?.trim();
    if (quoted !== undefined) out.push({ kind: "name", name: quoted.replace(/\\(.)/g, "$1") });
    else if (bare === "*") out.push({ kind: "raw", text: "*" });
    else if (/^-?\d{1,2}$/.test(bare as string) || /^-?\d*:-?\d*(?::-?\d*)?$/.test(bare as string)) out.push({ kind: "raw", text: bare as string });
    else if (/^[\w$@-]+$/.test(bare as string)) out.push({ kind: "name", name: bare as string }); // also status codes: [404]
    else throw new Unsupported(`can't read "[${inner}]"`);
    rest = rest.slice(m[0].length);
  }
  if (out.length === 0) throw new Unsupported("empty []");
  return out;
}

// ---------------------------------------------------------------------------
// Filters: a small JavaScript expression parser

type Expr =
  | { readonly k: "or" | "and"; readonly a: Expr; readonly b: Expr }
  | { readonly k: "not"; readonly a: Expr }
  | { readonly k: "cmp"; readonly op: string; readonly a: Expr; readonly b: Expr }
  | { readonly k: "lit"; readonly v: string | number | boolean | null | undefined }
  | { readonly k: "regex"; readonly source: string; readonly flags: string }
  | { readonly k: "at" | "root" | "property" }
  | { readonly k: "member"; readonly of: Expr; readonly name: string | number }
  | { readonly k: "call"; readonly fn: Expr; readonly args: readonly Expr[] }
  | { readonly k: "typeof"; readonly a: Expr }
  | { readonly k: "is"; readonly type: string };

interface Token {
  readonly t: "op" | "str" | "num" | "regex" | "id" | "at";
  readonly v: string;
  readonly flags?: string;
}

function tokenize(s: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  while (i < s.length) {
    const rest = s.slice(i);
    let m: RegExpExecArray | null;
    if ((m = /^\s+/.exec(rest))) i += m[0].length;
    else if (s[i] === "'" || s[i] === '"') {
      const end = skip(s, i, s[i] as string);
      out.push({ t: "str", v: s.slice(i + 1, end).replace(/\\(.)/g, (_, c: string) => (c === "n" ? "\n" : c === "t" ? "\t" : c)) });
      i = end + 1;
    } else if (s[i] === "/") {
      const end = skipRegex(s, i);
      const flags = /^[a-z]*/.exec(s.slice(end + 1))![0];
      out.push({ t: "regex", v: s.slice(i + 1, end), flags });
      i = end + 1 + flags.length;
    } else if ((m = /^@[A-Za-z]+/.exec(rest))) (out.push({ t: "at", v: m[0] }), (i += m[0].length));
    else if (s[i] === "@") (out.push({ t: "at", v: "@" }), i++);
    else if ((m = /^\d+(?:\.\d+)?/.exec(rest))) (out.push({ t: "num", v: m[0] }), (i += m[0].length));
    else if ((m = /^(?:===|!==|==|!=|<=|>=|&&|\|\||\?\.|[<>!().[\],-])/.exec(rest))) (out.push({ t: "op", v: m[0] === "?." ? "." : m[0] }), (i += m[0].length));
    else if ((m = /^[A-Za-z_$][\w$]*/.exec(rest))) {
      let id = m[0];
      const prev = out.at(-1);
      // JSONPath-Plus accepts @.x-foo as one name
      if (prev?.t === "op" && prev.v === ".") id = /^[A-Za-z_$][\w$]*(?:-[A-Za-z_][\w$]*)*/.exec(rest)![0];
      out.push({ t: "id", v: id });
      i += id.length;
    } else throw new Unsupported(`"${rest.slice(0, 20)}" in the filter (${s})`);
  }
  return out;
}

function parse(source: string): Expr {
  const toks = tokenize(source);
  let p = 0;
  const isOp = (v: string) => toks[p]?.t === "op" && toks[p]?.v === v;
  const take = (v: string) => (isOp(v) ? (p++, true) : false);
  const need = (v: string) => {
    if (!take(v)) throw new Unsupported(`the filter (${source})`);
  };
  const or = (): Expr => {
    let a = and();
    while (take("||")) a = { k: "or", a, b: and() };
    return a;
  };
  const and = (): Expr => {
    let a = cmp();
    while (take("&&")) a = { k: "and", a, b: cmp() };
    return a;
  };
  const cmp = (): Expr => {
    let a = unary();
    while (toks[p]?.t === "op" && /^(?:[=!]==?|[<>]=?)$/.test(toks[p]!.v)) a = { k: "cmp", op: toks[p++]!.v, a, b: unary() };
    return a;
  };
  const unary = (): Expr => {
    if (take("!")) return { k: "not", a: unary() };
    if (take("-")) {
      const n = toks[p++];
      if (n?.t !== "num") throw new Unsupported(`the filter (${source})`);
      return { k: "lit", v: -Number(n.v) };
    }
    if (toks[p]?.t === "id" && toks[p]?.v === "typeof") return (p++, { k: "typeof", a: unary() });
    if (toks[p]?.t === "id" && toks[p]?.v === "void") return (p++, unary(), { k: "lit", v: undefined });
    return postfix();
  };
  const postfix = (): Expr => {
    let e = primary();
    for (;;) {
      if (take(".")) {
        const n = toks[p++];
        if (n?.t !== "id") throw new Unsupported(`the filter (${source})`);
        e = { k: "member", of: e, name: n.v };
      } else if (take("[")) {
        const n = toks[p++];
        if (n === undefined || (n.t !== "str" && n.t !== "num")) throw new Unsupported(`computed member access in (${source})`);
        need("]");
        e = { k: "member", of: e, name: n.t === "num" ? Number(n.v) : n.v };
      } else if (take("(")) {
        const args: Expr[] = [];
        if (!take(")")) {
          do args.push(or());
          while (take(","));
          need(")");
        }
        e = { k: "call", fn: e, args };
      } else return e;
    }
  };
  const primary = (): Expr => {
    const t = toks[p++];
    if (t === undefined) throw new Unsupported(`the filter (${source})`);
    if (t.t === "op" && t.v === "(") {
      const e = or();
      need(")");
      return e;
    }
    if (t.t === "str") return { k: "lit", v: t.v };
    if (t.t === "num") return { k: "lit", v: Number(t.v) };
    if (t.t === "regex") return { k: "regex", source: t.v, flags: t.flags ?? "" };
    if (t.t === "at") {
      if (t.v === "@") return { k: "at" };
      if (t.v === "@property") return { k: "property" };
      if (t.v === "@root") return { k: "root" };
      const type = /^@(string|number|integer|boolean|null|array|object|scalar)$/.exec(t.v)?.[1];
      if (type !== undefined && isOp("(") && toks[p + 1]?.v === ")") return ((p += 2), { k: "is", type });
      throw new Unsupported(`${t.v} has no RFC 9535 equivalent`);
    }
    if (t.t === "id") {
      const lits: Record<string, boolean | null | undefined> = { true: true, false: false, null: null, undefined };
      if (Object.hasOwn(lits, t.v)) return { k: "lit", v: lits[t.v] };
    }
    throw new Unsupported(`"${t.v}" in the filter (${source})`);
  };
  const e = or();
  if (p < toks.length) throw new Unsupported(`"${toks[p]!.v}" in the filter (${source})`);
  return e;
}

/** `true` when the filter lets everything through (`@`, `@ != null`). */
export function translateFilter(source: string): string | true {
  const r = logical(parse(source));
  if (r === false) throw new Unsupported(`a filter that never matches (${source})`);
  return r;
}

type Logical = string | boolean;

function not(x: Logical): Logical {
  if (typeof x === "boolean") return !x;
  if (topLevel(x, (r) => r.startsWith(" "))) return `!(${x})`;
  return x.startsWith("!") ? x.slice(1) : `!${x}`;
}

function logical(e: Expr): Logical {
  switch (e.k) {
    case "and": {
      const a = logical(e.a);
      const b = logical(e.b);
      if (a === false || b === false) return false;
      if (a === true) return b;
      if (b === true) return a;
      const right = a.includes(IS_CODE) ? b.replace(`${IS_CODE} && `, "") : b;
      return `${group(a)} && ${group(right)}`;
    }
    case "or": {
      const a = logical(e.a);
      const b = logical(e.b);
      if (a === true || b === true) return true;
      if (a === false) return b;
      if (b === false) return a;
      return `${a} || ${b}`;
    }
    case "not":
      return not(logical(e.a));
    case "cmp":
      return comparison(e.op, e.a, e.b);
    case "lit":
      return Boolean(e.v);
    case "at":
    case "property":
      return true; // null, "" and 0 aside; every rule function handles those values itself
    case "member":
      if (e.name === "length") return `${value(e)} > 0`;
      return truthy(value(e), String(e.name));
    case "is":
      if (e.type === "scalar") return "type(@) != 'object' && type(@) != 'array'";
      return `type(@) == ${quote(e.type === "integer" ? "number" : e.type)}`;
    case "call":
      return call(e);
    default:
      throw new Unsupported("this filter");
  }
}

/** Members that are never false, 0, "" or null in a valid description: existence is enough. */
const PLAIN = new Set(
  "$ref allOf anyOf oneOf not items properties patternProperties enum type schema content parameters responses requestBody headers examples in name get put post delete options head patch trace query additionalOperations servers security tags discriminator callbacks links components paths".split(" "),
);

const FLAGS = new Set(["deprecated", "nullable", "readOnly", "writeOnly", "uniqueItems", "explode", "allowReserved", "allowEmptyValue"]);
const TEXTS = new Set(["description", "summary", "title", "operationId", "url", "version", "termsOfService", "externalValue", "format", "pattern"]);

function truthy(v: string, name: string): string {
  if (FLAGS.has(name)) return `${v} == true`;
  if (TEXTS.has(name)) return `${v} && ${v} != '' && ${v} != null`;
  return PLAIN.has(name) ? v : `${v} && ${v} != false && ${v} != null && ${v} != '' && ${v} != 0`;
}

function call(e: Expr & { k: "call" }): Logical {
  const fn = e.fn;
  const [arg] = e.args;
  if (fn.k === "member" && e.args.length === 1 && arg !== undefined) {
    if (fn.name === "match" && arg.k === "regex") return regex(fn.of, arg.source, arg.flags);
    if (fn.name === "match" && arg.k === "lit" && typeof arg.v === "string") return regex(fn.of, arg.v, "");
    if (fn.name === "test" && fn.of.k === "regex") return regex(arg, fn.of.source, fn.of.flags);
    if (arg.k === "lit" && typeof arg.v === "string") {
      if (fn.name === "includes") return contains(fn.of, arg.v);
      if (fn.name === "startsWith") return `match(${value(fn.of)}, ${quote(`${escapeRegex(arg.v)}.*`)})`;
      if (fn.name === "endsWith") return `match(${value(fn.of)}, ${quote(`.*${escapeRegex(arg.v)}`)})`;
    }
  }
  throw new Unsupported(`the call ${fn.k === "member" ? `.${fn.name}()` : "()"} in a filter`);
}

/** String or array containment: the value decides in JavaScript, so both are written out. */
function contains(of: Expr, what: string): string {
  const v = value(of);
  const inString = `search(${v}, ${quote(escapeRegex(what))})`;
  return of.k === "property" ? inString : `(${inString} || ${v}[?@ == ${quote(what)}])`;
}

function escapeRegex(s: string): string {
  return s.replace(/[\\^.*+?()[\]{}|]/g, "\\$&");
}

const FLIP: Record<string, string> = { "<": ">", "<=": ">=", ">": "<", ">=": "<=" };

function comparison(op0: string, a: Expr, b: Expr): Logical {
  if (a.k === "lit" && b.k !== "lit") return comparison(FLIP[op0] ?? op0, b, a);
  const strict = op0.length === 3;
  const op = strict ? op0.slice(0, 2) : op0;
  const eq = op === "==" || op === "!=";
  const sign = (x: Logical): Logical => (op === "!=" ? not(x) : x);

  // x.indexOf("…") compared with -1 or 0
  if (a.k === "call" && a.fn.k === "member" && a.fn.name === "indexOf" && b.k === "lit" && a.args.length === 1) {
    const [arg] = a.args;
    if (arg?.k === "lit" && typeof arg.v === "string") {
      const has = contains(a.fn.of, arg.v);
      if ((op === "==" && b.v === -1) || (op === "<" && b.v === 0)) return not(has);
      if ((op === "!=" && b.v === -1) || (op === ">" && b.v === -1) || (op === ">=" && b.v === 0)) return has;
      if (eq && b.v === 0 && a.fn.of.k === "property") return sign(`match(${value(a.fn.of)}, ${quote(`${escapeRegex(arg.v)}.*`)})`);
    }
    throw new Unsupported("this use of indexOf()");
  }
  // typeof x / x.constructor.name
  const typed = a.k === "typeof" ? a.a : a.k === "member" && a.name === "name" && a.of.k === "member" && a.of.name === "constructor" ? a.of.of : undefined;
  if (typed !== undefined) {
    if (!eq || b.k !== "lit" || typeof b.v !== "string") throw new Unsupported("this type check");
    const name = b.v.toLowerCase();
    if (name === "undefined") return sign(not(value(typed)));
    if (!["string", "number", "boolean", "object", "array"].includes(name)) throw new Unsupported(`a check for the type ${b.v}`);
    // typeof says "object" for arrays too; constructor.name doesn't
    if (a.k === "typeof" && name === "object") return sign(`(type(${value(typed)}) == 'object' || type(${value(typed)}) == 'array')`);
    return sign(`type(${value(typed)}) == ${quote(name)}`);
  }
  if (b.k === "lit" && (b.v === undefined || b.v === null)) {
    if (!eq) throw new Unsupported("an ordering comparison with null");
    if (a.k === "at") {
      if (b.v === null && strict) return sign("type(@) == 'null'");
      return sign(false);
    }
    const v = value(a);
    if (b.v === null && strict) return sign(`${v} == null`);
    return sign(b.v === null || !strict ? (op === "==" ? `(!${v} || ${v} == null)` : `!${v} || ${v} == null`) : `!${v}`);
  }
  if (a.k === "property" && b.k === "lit" && typeof b.v === "number") return codes(op, b.v, strict);
  const left = value(a);
  const right = b.k === "lit" ? literal(b.v as string | number | boolean) : value(b);
  // Precise for both: RFC 9535 and JavaScript agree that a missing value differs from any literal
  return `${left} ${op} ${right}`;
}

const IS_CODE = "match(key(@), '[0-9]{3}')";

/** Names are strings: JavaScript turns "404" into a number, RFC 9535 doesn't. Exact for status codes. */
function codes(op: string, n: number, strict: boolean): Logical {
  if (op === "==" || op === "!=") {
    if (strict) return op === "!="; // a name is never === a number
    return `key(@) ${op} '${n}'`;
  }
  if (!Number.isInteger(n) || n < 100 || n > 999) throw new Unsupported(`comparing a name with the number ${n}`);
  return `${IS_CODE} && key(@) ${op} '${n}'`;
}

function literal(v: string | number | boolean): string {
  return typeof v === "string" ? quote(v) : String(v);
}

/** A value: a query relative to the node, or a function of one. */
function value(e: Expr): string {
  switch (e.k) {
    case "at":
      return "@";
    case "root":
      return "$";
    case "property":
      return "key(@)";
    case "member": {
      if (e.name === "length") return `length(${value(e.of)})`;
      const of = value(e.of);
      if (of.endsWith(")")) throw new Unsupported(`.${e.name} of a name`);
      if (typeof e.name === "number") return `${of}[${e.name}]`;
      return /^[A-Za-z_][A-Za-z0-9_]*$/.test(e.name) ? `${of}.${e.name}` : `${of}[${quote(e.name)}]`;
    }
    case "lit":
      return literal(e.v as string);
    default:
      throw new Unsupported("this comparison in a filter");
  }
}

function regex(of: Expr, source: string, flags: string): string {
  if (/[^gu]/.test(flags)) throw new Unsupported(`the regular expression flag in /${source}/${flags}`);
  let body = source;
  const start = body.startsWith("^");
  const end = /(?:^|[^\\])(?:\\\\)*\$$/.test(body);
  if (start) body = body.slice(1);
  if (end) body = body.slice(0, -1);
  if ((start || end) && topLevelAlternation(body)) throw new Unsupported(`anchors with alternatives in /${source}/`);
  const ire = toIRegexp(body, source);
  const v = value(of);
  if (!start && !end) return `search(${v}, ${quote(ire)})`;
  return `match(${v}, ${quote(`${start ? "" : ".*"}${ire}${end ? "" : ".*"}`)})`;
}

function topLevelAlternation(s: string): boolean {
  let depth = 0;
  let inClass = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "\\") i++;
    else if (inClass) inClass = c !== "]";
    else if (c === "[") inClass = true;
    else if (c === "(") depth++;
    else if (c === ")") depth--;
    else if (c === "|" && depth === 0) return true;
  }
  return false;
}

/** JavaScript regular expression → I-Regexp (RFC 9485), the dialect of match() and search(). */
function toIRegexp(s: string, source: string): string {
  const fail = (what: string) => new Unsupported(`${what} in the regular expression /${source}/`);
  const sets: Record<string, string> = { d: "0-9", w: "A-Za-z0-9_", s: " \\t\\r\\n" };
  let out = "";
  let inClass = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i] as string;
    if (c === "\\") {
      const n = s[++i] as string;
      const set = sets[n.toLowerCase()];
      if (set !== undefined) {
        const negated = n !== n.toLowerCase();
        if (inClass && negated) throw fail(`\\${n} in brackets`);
        out += inClass ? set : `[${negated ? "^" : ""}${set}]`;
      } else if (/[ntr]/.test(n)) out += `\\${n}`;
      else if (/[A-Za-z0-9]/.test(n)) throw fail(`\\${n}`);
      else out += /[()*+\-.?[\\\]^{|}]/.test(n) ? `\\${n}` : n;
    } else if (inClass) {
      if (c === "]") inClass = false;
      out += c === "[" ? "\\[" : c;
    } else if (c === "[") {
      inClass = true;
      out += c;
      if (s[i + 1] === "^") out += s[++i];
    } else if (c === "^" || c === "$") throw fail(`"${c}" in the middle`);
    else if (c === "(" && s[i + 1] === "?") {
      if (s[i + 2] !== ":") throw fail("a lookaround or named group");
      out += "(";
      i += 2;
    } else if (c === "?" && /[*+?}]$/.test(out) && !/\\[*+?}]$/.test(out)) continue; // lazy: same result in a test
    else if (c === "{" && !/^\{\d+(?:,\d*)?\}/.test(s.slice(i))) out += "\\{";
    else if (c === "}" && !/\{\d+(?:,\d*)?$/.test(out)) out += "\\}";
    else out += c;
  }
  if (translateIRegexp(out) === undefined) throw fail("something outside the portable syntax (RFC 9485)");
  return out;
}
