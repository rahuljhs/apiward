import {
  FUNCTIONS,
  isSingular,
  type Comparable,
  type ComparisonOp,
  type FunctionArg,
  type FunctionCall,
  type FunctionName,
  type JsonPathQuery,
  type JsonPathType,
  type Literal,
  type LogicalExpr,
  type Segment,
  type Selector,
} from "./ast.ts";

export interface JsonPathSyntaxError {
  readonly message: string;
  /** UTF-16 offset in the expression. */
  readonly offset: number;
}

export type ParseJsonPathResult = { readonly ast: JsonPathQuery } | { readonly error: JsonPathSyntaxError };

/** Parse an RFC 9535 JSONPath query. Never throws. */
export function parseJsonPath(expr: string): ParseJsonPathResult {
  const p = new Parser(expr);
  try {
    if (p.peek() !== 0x24 /* $ */) {
      const what = isBlank(p.peek()) ? "Whitespace" : "A query";
      throw p.fail(p.pos, p.peek() === -1 ? "Empty query: a JSONPath query starts with '$'" : `${what} must start with '$'`);
    }
    const ast = p.parseQuery();
    if (p.pos < expr.length) {
      throw p.fail(
        p.pos,
        isBlank(p.peek()) && p.restIsBlank()
          ? "Trailing whitespace is not allowed"
          : `Unexpected ${p.describe(p.pos)}; expected '.', '..' or '['`,
      );
    }
    return { ast };
  } catch (err) {
    if (err instanceof JsonPathParseFailure) return { error: { message: err.message, offset: err.offset } };
    throw err;
  }
}

class JsonPathParseFailure extends Error {
  readonly offset: number;
  constructor(message: string, offset: number) {
    super(message);
    this.offset = offset;
  }
}

const MAX_INT = 2 ** 53 - 1;

function isBlank(c: number): boolean {
  return c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d;
}
function isDigit(c: number): boolean {
  return c >= 0x30 && c <= 0x39;
}
function isAlpha(c: number): boolean {
  return (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a);
}
function isLower(c: number): boolean {
  return c >= 0x61 && c <= 0x7a;
}
function isHex(c: number): boolean {
  return isDigit(c) || (c >= 0x41 && c <= 0x46) || (c >= 0x61 && c <= 0x66);
}

class Parser {
  readonly src: string;
  pos = 0;

  constructor(src: string) {
    this.src = src;
  }

  peek(offset = 0): number {
    const i = this.pos + offset;
    return i < this.src.length ? this.src.charCodeAt(i) : -1;
  }

  fail(offset: number, message: string): JsonPathParseFailure {
    return new JsonPathParseFailure(message, offset);
  }

  describe(at: number): string {
    if (at >= this.src.length) return "end of query";
    const c = this.src.codePointAt(at) ?? 0;
    if (c < 0x20) return `control character U+${c.toString(16).toUpperCase().padStart(4, "0")}`;
    return `'${String.fromCodePoint(c)}'`;
  }

  restIsBlank(): boolean {
    for (let i = this.pos; i < this.src.length; i++) if (!isBlank(this.src.charCodeAt(i))) return false;
    return true;
  }

  skipBlank(): void {
    while (isBlank(this.peek())) this.pos++;
  }

  expect(c: number, what: string): void {
    if (this.peek() !== c) throw this.fail(this.pos, `Expected ${what}, found ${this.describe(this.pos)}`);
    this.pos++;
  }

  // -------------------------------------------------------------------------
  // Queries and segments

  /** `$` or `@` followed by segments. Current char must be `$` or `@`. */
  parseQuery(): JsonPathQuery {
    const offset = this.pos;
    const root = this.peek() === 0x24 ? "$" : "@";
    this.pos++;
    const segments: Segment[] = [];
    for (;;) {
      const save = this.pos;
      this.skipBlank();
      const c = this.peek();
      if (c === 0x5b /* [ */) {
        const open = this.pos;
        const selectors = this.parseBracketed();
        const spaced = isBlank(this.src.charCodeAt(open + 1)) || isBlank(this.src.charCodeAt(this.pos - 2));
        segments.push({ descendant: false, selectors, ...(spaced && { spaced: true as const }) });
      } else if (c === 0x2e /* . */) {
        if (this.peek(1) === 0x2e) {
          this.pos += 2;
          segments.push({ descendant: true, selectors: this.parseAfterDescendant() });
        } else {
          this.pos++;
          segments.push({ descendant: false, selectors: [this.parseShorthand()] });
        }
      } else {
        this.pos = save;
        break;
      }
    }
    return { kind: "query", root, segments, offset };
  }

  parseAfterDescendant(): Selector[] {
    const c = this.peek();
    if (c === 0x5b) return this.parseBracketed();
    if (c === 0x2a /* * */) {
      this.pos++;
      return [{ kind: "wildcard" }];
    }
    if (isBlank(c)) throw this.fail(this.pos, "Whitespace is not allowed after '..'");
    return [{ kind: "name", name: this.parseMemberName("..") }];
  }

  parseShorthand(): Selector {
    const c = this.peek();
    if (c === 0x2a) {
      this.pos++;
      return { kind: "wildcard" };
    }
    if (isBlank(c)) throw this.fail(this.pos, "Whitespace is not allowed after '.'");
    return { kind: "name", name: this.parseMemberName(".") };
  }

  /** member-name-shorthand: name-first *name-char (§2.5.1.1). */
  parseMemberName(after: string): string {
    const start = this.pos;
    let first = true;
    while (this.pos < this.src.length) {
      const cp = this.src.codePointAt(this.pos) ?? 0;
      const ok =
        isAlpha(cp) ||
        cp === 0x5f ||
        (cp >= 0x80 && cp <= 0xd7ff) ||
        (cp >= 0xe000 && cp <= 0x10ffff) ||
        (!first && isDigit(cp));
      if (!ok) break;
      first = false;
      this.pos += cp > 0xffff ? 2 : 1;
    }
    if (this.pos === start) {
      const hint = isDigit(this.peek())
        ? `; member names can't start with a digit, use bracket notation like ['${this.src[this.pos]}']`
        : "";
      throw this.fail(start, `Expected a member name or '*' after '${after}', found ${this.describe(start)}${hint}`);
    }
    return this.src.slice(start, this.pos);
  }

  /** `[` S selector *(S "," S selector) S `]` */
  parseBracketed(): Selector[] {
    const open = this.pos;
    this.pos++; // [
    const selectors: Selector[] = [];
    this.skipBlank();
    if (this.peek() === 0x5d) throw this.fail(this.pos, "Empty brackets: expected a selector inside '[ ]'");
    for (;;) {
      selectors.push(this.parseSelector());
      this.skipBlank();
      const c = this.peek();
      if (c === 0x2c /* , */) {
        this.pos++;
        this.skipBlank();
        continue;
      }
      if (c === 0x5d /* ] */) {
        this.pos++;
        return selectors;
      }
      if (c === -1) throw this.fail(open, "Unclosed '[': missing ']'");
      throw this.fail(this.pos, `Expected ',' or ']' after selector, found ${this.describe(this.pos)}`);
    }
  }

  parseSelector(): Selector {
    const c = this.peek();
    if (c === 0x27 || c === 0x22) return { kind: "name", name: this.parseString() };
    if (c === 0x2a) {
      this.pos++;
      return { kind: "wildcard" };
    }
    if (c === 0x3f /* ? */) {
      this.pos++;
      this.skipBlank();
      return { kind: "filter", expr: this.parseLogicalOr() };
    }
    if (c === 0x2d || isDigit(c) || c === 0x3a /* : */) return this.parseIndexOrSlice();
    throw this.fail(this.pos, `Expected a selector (name in quotes, '*', index, slice or '?' filter), found ${this.describe(this.pos)}`);
  }

  parseIndexOrSlice(): Selector {
    let start: number | undefined;
    if (this.peek() !== 0x3a) {
      start = this.parseInt();
      const save = this.pos;
      this.skipBlank();
      if (this.peek() !== 0x3a) {
        this.pos = save;
        return { kind: "index", index: start };
      }
    }
    this.pos++; // first ':'
    this.skipBlank();
    let end: number | undefined;
    if (this.peek() === 0x2d || isDigit(this.peek())) {
      end = this.parseInt();
      this.skipBlank();
    }
    let step: number | undefined;
    if (this.peek() === 0x3a) {
      this.pos++;
      const save = this.pos;
      this.skipBlank();
      if (this.peek() === 0x2d || isDigit(this.peek())) step = this.parseInt();
      else this.pos = save;
    }
    return {
      kind: "slice",
      ...(start !== undefined && { start }),
      ...(end !== undefined && { end }),
      ...(step !== undefined && { step }),
    };
  }

  /** int = "0" / (["-"] DIGIT1 *DIGIT), within ±(2^53−1). */
  parseInt(): number {
    const start = this.pos;
    if (this.peek() === 0x2d) this.pos++;
    if (!isDigit(this.peek())) throw this.fail(this.pos, `Expected a digit, found ${this.describe(this.pos)}`);
    if (this.peek() === 0x30) {
      if (this.src.charCodeAt(start) === 0x2d) throw this.fail(start, "'-0' is not a valid index");
      if (isDigit(this.peek(1))) throw this.fail(start, "Leading zeros are not allowed in integers");
      this.pos++;
    } else {
      while (isDigit(this.peek())) this.pos++;
    }
    const n = Number(this.src.slice(start, this.pos));
    if (!Number.isSafeInteger(n) || Math.abs(n) > MAX_INT) {
      throw this.fail(start, `Integer ${this.src.slice(start, this.pos)} is out of range (±${MAX_INT})`);
    }
    return n;
  }

  /** string-literal in single or double quotes (§2.3.1.1). */
  parseString(): string {
    const quote = this.peek();
    const open = this.pos;
    this.pos++;
    let out = "";
    for (;;) {
      if (this.pos >= this.src.length) throw this.fail(open, "Unterminated string: missing closing quote");
      const c = this.src.charCodeAt(this.pos);
      if (c === quote) {
        this.pos++;
        return out;
      }
      if (c === 0x5c /* \ */) {
        out += this.parseEscape(quote);
        continue;
      }
      if (c < 0x20) throw this.fail(this.pos, `Control character U+${c.toString(16).toUpperCase().padStart(4, "0")} must be escaped in a string`);
      if (c >= 0xd800 && c <= 0xdbff) {
        const d = this.src.charCodeAt(this.pos + 1);
        if (!(d >= 0xdc00 && d <= 0xdfff)) throw this.fail(this.pos, "Invalid character (lone surrogate) in string");
        out += this.src.slice(this.pos, this.pos + 2);
        this.pos += 2;
        continue;
      }
      if (c >= 0xdc00 && c <= 0xdfff) throw this.fail(this.pos, "Invalid character (lone surrogate) in string");
      out += this.src[this.pos];
      this.pos++;
    }
  }

  parseEscape(quote: number): string {
    const at = this.pos;
    this.pos++; // backslash
    const c = this.peek();
    this.pos++;
    switch (c) {
      case 0x62:
        return "\b";
      case 0x66:
        return "\f";
      case 0x6e:
        return "\n";
      case 0x72:
        return "\r";
      case 0x74:
        return "\t";
      case 0x2f:
        return "/";
      case 0x5c:
        return "\\";
      case 0x75: {
        const hi = this.parseHex4(at);
        if (hi >= 0xdc00 && hi <= 0xdfff) throw this.fail(at, "Invalid \\u escape: unpaired low surrogate");
        if (hi >= 0xd800 && hi <= 0xdbff) {
          if (this.peek() !== 0x5c || this.peek(1) !== 0x75) throw this.fail(at, "Invalid \\u escape: high surrogate must be followed by a \\u low surrogate");
          const at2 = this.pos;
          this.pos += 2;
          const lo = this.parseHex4(at2);
          if (!(lo >= 0xdc00 && lo <= 0xdfff)) throw this.fail(at2, "Invalid \\u escape: expected a low surrogate");
          return String.fromCharCode(hi, lo);
        }
        return String.fromCharCode(hi);
      }
      default:
        if (c === quote) return String.fromCharCode(quote);
        throw this.fail(at, `Invalid escape sequence '\\${c === -1 ? "" : String.fromCodePoint(this.src.codePointAt(at + 1) ?? 0)}' in string`);
    }
  }

  parseHex4(at: number): number {
    let v = 0;
    for (let i = 0; i < 4; i++) {
      const c = this.peek();
      if (!isHex(c)) throw this.fail(at, "Invalid \\u escape: expected 4 hex digits");
      v = v * 16 + Number.parseInt(String.fromCharCode(c), 16);
      this.pos++;
    }
    return v;
  }

  // -------------------------------------------------------------------------
  // Filter expressions (§2.3.5)

  parseLogicalOr(): LogicalExpr {
    const items = [this.parseLogicalAnd()];
    for (;;) {
      const save = this.pos;
      this.skipBlank();
      if (this.peek() === 0x7c && this.peek(1) === 0x7c) {
        this.pos += 2;
        this.skipBlank();
        items.push(this.parseLogicalAnd());
      } else {
        this.pos = save;
        break;
      }
    }
    return items.length === 1 ? (items[0] as LogicalExpr) : { kind: "or", items };
  }

  parseLogicalAnd(): LogicalExpr {
    const items = [this.parseBasic()];
    for (;;) {
      const save = this.pos;
      this.skipBlank();
      if (this.peek() === 0x26 && this.peek(1) === 0x26) {
        this.pos += 2;
        this.skipBlank();
        items.push(this.parseBasic());
      } else {
        this.pos = save;
        break;
      }
    }
    return items.length === 1 ? (items[0] as LogicalExpr) : { kind: "and", items };
  }

  parseBasic(): LogicalExpr {
    const c = this.peek();
    if (c === 0x21 /* ! */ && this.peek(1) !== 0x3d) {
      this.pos++;
      this.skipBlank();
      if (this.peek() === 0x28) return { kind: "not", expr: this.parseParen() };
      const at = this.pos;
      const target = this.parseOperand();
      if (target.kind === "literal") throw this.fail(at, "'!' must be followed by a query, a function or a parenthesized expression");
      return { kind: "not", expr: this.asTest(target, at) };
    }
    if (c === 0x28 /* ( */) return this.parseParen();

    const at = this.pos;
    const left = this.parseOperand();
    const save = this.pos;
    this.skipBlank();
    const opAt = this.pos;
    const op = this.parseComparisonOp();
    if (op === undefined) {
      this.pos = save;
      if (left.kind === "literal") {
        throw this.fail(at, "A literal on its own is not a test; compare it with something, e.g. @.status == 'active'");
      }
      return this.asTest(left, at);
    }
    this.skipBlank();
    const rightAt = this.pos;
    if (this.peek() === -1) throw this.fail(opAt, `Missing right-hand side after '${op}'`);
    const right = this.parseOperand();
    this.checkComparable(left, at);
    this.checkComparable(right, rightAt);
    return { kind: "compare", op, left, right };
  }

  parseParen(): LogicalExpr {
    const open = this.pos;
    this.pos++; // (
    this.skipBlank();
    const expr = this.parseLogicalOr();
    this.skipBlank();
    if (this.peek() !== 0x29) {
      if (this.peek() === -1) throw this.fail(open, "Unclosed '(': missing ')'");
      throw this.fail(this.pos, `Expected ')' or a logical operator, found ${this.describe(this.pos)}`);
    }
    this.pos++;
    return expr;
  }

  parseComparisonOp(): ComparisonOp | undefined {
    const c = this.peek();
    const d = this.peek(1);
    if (c === 0x3d && d === 0x3d) return this.take(2, "==");
    if (c === 0x21 && d === 0x3d) return this.take(2, "!=");
    if (c === 0x3c) return d === 0x3d ? this.take(2, "<=") : this.take(1, "<");
    if (c === 0x3e) return d === 0x3d ? this.take(2, ">=") : this.take(1, ">");
    if (c === 0x3d) throw this.fail(this.pos, "Use '==' to compare, not '='");
    return undefined;
  }

  take<T>(n: number, v: T): T {
    this.pos += n;
    return v;
  }

  /** literal / query / function call */
  parseOperand(): Literal | JsonPathQuery | FunctionCall {
    const c = this.peek();
    if (c === 0x24 || c === 0x40) return this.parseQuery();
    if (c === 0x27 || c === 0x22) return { kind: "literal", value: this.parseString() };
    if (c === 0x2d || isDigit(c)) return { kind: "literal", value: this.parseNumber() };
    if (isLower(c)) {
      const start = this.pos;
      while (isLower(this.peek()) || isDigit(this.peek()) || this.peek() === 0x5f) this.pos++;
      const word = this.src.slice(start, this.pos);
      if (this.peek() === 0x28) return this.parseCall(word, start);
      if (word === "true") return { kind: "literal", value: true };
      if (word === "false") return { kind: "literal", value: false };
      if (word === "null") return { kind: "literal", value: null };
      throw this.fail(start, `Unknown word '${word}': expected a query (@ or $), a literal or a function call`);
    }
    if (c === -1) throw this.fail(this.pos, "Unexpected end of query inside a filter expression");
    throw this.fail(this.pos, `Expected a query (@ or $), a literal or a function call, found ${this.describe(this.pos)}`);
  }

  /** number = (int / "-0") [ frac ] [ exp ] */
  parseNumber(): number {
    const start = this.pos;
    if (this.peek() === 0x2d) this.pos++;
    if (!isDigit(this.peek())) throw this.fail(this.pos, `Expected a digit, found ${this.describe(this.pos)}`);
    if (this.peek() === 0x30) {
      this.pos++;
      if (isDigit(this.peek())) throw this.fail(start, "Leading zeros are not allowed in numbers");
    } else {
      while (isDigit(this.peek())) this.pos++;
    }
    if (this.peek() === 0x2e) {
      this.pos++;
      if (!isDigit(this.peek())) throw this.fail(this.pos, "Expected a digit after the decimal point");
      while (isDigit(this.peek())) this.pos++;
    }
    if (this.peek() === 0x65 || this.peek() === 0x45) {
      this.pos++;
      if (this.peek() === 0x2b || this.peek() === 0x2d) this.pos++;
      if (!isDigit(this.peek())) throw this.fail(this.pos, "Expected a digit in the exponent");
      while (isDigit(this.peek())) this.pos++;
    }
    return Number(this.src.slice(start, this.pos));
  }

  parseCall(word: string, start: number): FunctionCall {
    if (!Object.hasOwn(FUNCTIONS, word)) {
      throw this.fail(start, `Unknown function '${word}()'; available: ${Object.keys(FUNCTIONS).join(", ")}`);
    }
    const name = word as FunctionName;
    const def = FUNCTIONS[name];
    this.pos++; // (
    this.skipBlank();
    const args: FunctionArg[] = [];
    const argOffsets: number[] = [];
    if (this.peek() !== 0x29) {
      for (;;) {
        argOffsets.push(this.pos);
        args.push(this.parseFunctionArg());
        this.skipBlank();
        if (this.peek() === 0x2c) {
          this.pos++;
          this.skipBlank();
          continue;
        }
        break;
      }
    }
    if (this.peek() !== 0x29) {
      if (this.peek() === -1) throw this.fail(start, `Unclosed '${name}(': missing ')'`);
      throw this.fail(this.pos, `Expected ',' or ')' in ${name}(), found ${this.describe(this.pos)}`);
    }
    this.pos++;
    if (args.length !== def.params.length) {
      throw this.fail(start, `${name}() takes ${def.params.length} argument${def.params.length === 1 ? "" : "s"}, got ${args.length}`);
    }
    for (let i = 0; i < args.length; i++) {
      this.checkArg(name, def.params[i] as JsonPathType, args[i] as FunctionArg, argOffsets[i] as number);
    }
    return { kind: "call", name, args };
  }

  parseFunctionArg(): FunctionArg {
    const start = this.pos;
    const c = this.peek();
    if (c === 0x28 || (c === 0x21 && this.peek(1) !== 0x3d)) return this.parseLogicalOr();
    const operand = this.parseOperand();
    const save = this.pos;
    this.skipBlank();
    const d = this.peek();
    const e = this.peek(1);
    const continuesAsLogical =
      (d === 0x3d && e === 0x3d) ||
      (d === 0x21 && e === 0x3d) ||
      d === 0x3c ||
      d === 0x3e ||
      (d === 0x26 && e === 0x26) ||
      (d === 0x7c && e === 0x7c);
    if (continuesAsLogical) {
      this.pos = start;
      return this.parseLogicalOr();
    }
    this.pos = save;
    return operand;
  }

  checkArg(fn: FunctionName, param: JsonPathType, arg: FunctionArg, at: number): void {
    switch (param) {
      case "value":
        if (arg.kind === "literal") return;
        if (arg.kind === "query") {
          if (isSingular(arg)) return;
          throw this.fail(at, `${fn}() expects a single value here, but this query can select several nodes`);
        }
        if (arg.kind === "call") {
          if (FUNCTIONS[arg.name].result === "value") return;
          throw this.fail(at, `${fn}() expects a value here, but ${arg.name}() returns a logical result`);
        }
        throw this.fail(at, `${fn}() expects a value here, not a logical expression`);
      case "nodes":
        if (arg.kind === "query") return;
        if (arg.kind === "call" && FUNCTIONS[arg.name].result === "nodes") return;
        throw this.fail(at, `${fn}() expects a query (nodes) here`);
      case "logical":
        if (arg.kind === "literal") throw this.fail(at, `${fn}() expects a logical expression here, not a literal`);
        if (arg.kind === "call" && FUNCTIONS[arg.name].result === "value") {
          throw this.fail(at, `${fn}() expects a logical expression here, but ${arg.name}() returns a value`);
        }
        return;
    }
  }

  checkComparable(c: Comparable, at: number): void {
    if (c.kind === "query" && !isSingular(c)) {
      throw this.fail(at, "Only singular queries (names and indexes, no wildcards, filters, slices or '..') can be compared");
    }
    if (c.kind === "call" && FUNCTIONS[c.name].result !== "value") {
      throw this.fail(at, `${c.name}() returns a logical result and can't be compared; use it on its own as a test`);
    }
  }

  asTest(target: JsonPathQuery | FunctionCall, at: number): LogicalExpr {
    if (target.kind === "call" && FUNCTIONS[target.name].result === "value") {
      throw this.fail(at, `${target.name}() returns a value, not a test; compare it, e.g. ${target.name}(…) > 0`);
    }
    return { kind: "test", target };
  }
}
