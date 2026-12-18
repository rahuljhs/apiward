/**
 * GraphQL lexer (GraphQL spec, September 2025, §2.1 "Source Text").
 * Positions are UTF-16 offsets into the source text.
 */

export type TokenKind = "punct" | "name" | "int" | "float" | "string" | "block" | "eof";

export interface Token {
  readonly kind: TokenKind;
  /** Punctuator text, name, number text, or decoded string value. */
  readonly value: string;
  readonly start: number;
  readonly end: number;
}

export class SyntaxError extends Error {
  readonly start: number;
  readonly end: number;
  constructor(message: string, start: number, end: number = start) {
    super(message);
    this.start = start;
    this.end = end;
  }
}

const isNameStart = (c: number) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
const isNameContinue = (c: number) => isNameStart(c) || isDigit(c);
const isDigit = (c: number) => c >= 48 && c <= 57;
const isHex = (c: number) => isDigit(c) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);

const PUNCT = new Set(["!", "$", "&", "(", ")", ":", "=", "@", "[", "]", "{", "|", "}"]);

export class Lexer {
  private readonly text: string;
  private pos = 0;

  constructor(text: string) {
    this.text = text;
    if (text.charCodeAt(0) === 0xfeff) this.pos = 1; // Unicode BOM is ignored
  }

  next(): Token {
    this.skipIgnored();
    const text = this.text;
    const start = this.pos;
    if (start >= text.length) return { kind: "eof", value: "", start, end: start };
    const ch = text[start] as string;
    const c = text.charCodeAt(start);

    if (PUNCT.has(ch)) {
      this.pos++;
      return { kind: "punct", value: ch, start, end: this.pos };
    }
    if (ch === ".") {
      if (text.startsWith("...", start)) {
        this.pos += 3;
        return { kind: "punct", value: "...", start, end: this.pos };
      }
      throw new SyntaxError('Unexpected "."; did you mean "..."?', start, start + 1);
    }
    if (isNameStart(c)) {
      let i = start + 1;
      while (i < text.length && isNameContinue(text.charCodeAt(i))) i++;
      this.pos = i;
      return { kind: "name", value: text.slice(start, i), start, end: i };
    }
    if (isDigit(c) || ch === "-") return this.number();
    if (ch === '"') return text.startsWith('"""', start) ? this.blockString() : this.string();

    const cp = text.codePointAt(start) as number;
    const shown = cp < 0x20 ? `U+${cp.toString(16).toUpperCase().padStart(4, "0")}` : `"${String.fromCodePoint(cp)}"`;
    throw new SyntaxError(`Unexpected character ${shown}`, start, start + (cp > 0xffff ? 2 : 1));
  }

  private skipIgnored(): void {
    const text = this.text;
    let i = this.pos;
    while (i < text.length) {
      const c = text.charCodeAt(i);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d || c === 0x2c || c === 0xfeff) i++;
      else if (c === 0x23) {
        // comment to end of line
        while (i < text.length && text.charCodeAt(i) !== 0x0a && text.charCodeAt(i) !== 0x0d) i++;
      } else break;
    }
    this.pos = i;
  }

  private number(): Token {
    const text = this.text;
    const start = this.pos;
    let i = start;
    let isFloat = false;
    if (text[i] === "-") i++;
    if (text[i] === "0") {
      i++;
      if (isDigit(text.charCodeAt(i))) throw new SyntaxError("Numbers can't have leading zeros", start, i + 1);
    } else {
      if (!isDigit(text.charCodeAt(i))) throw new SyntaxError('Expected a digit after "-"', start, i + 1);
      while (isDigit(text.charCodeAt(i))) i++;
    }
    if (text[i] === ".") {
      isFloat = true;
      i++;
      if (!isDigit(text.charCodeAt(i))) throw new SyntaxError("Expected a digit after the decimal point", start, i + 1);
      while (isDigit(text.charCodeAt(i))) i++;
    }
    if (text[i] === "e" || text[i] === "E") {
      isFloat = true;
      i++;
      if (text[i] === "+" || text[i] === "-") i++;
      if (!isDigit(text.charCodeAt(i))) throw new SyntaxError("Expected a digit in the exponent", start, i + 1);
      while (isDigit(text.charCodeAt(i))) i++;
    }
    const after = text.charCodeAt(i);
    if (text[i] === "." || isNameStart(after)) {
      throw new SyntaxError(`Invalid number "${text.slice(start, i + 1)}": a number can't be followed by "${text[i]}"`, start, i + 1);
    }
    this.pos = i;
    return { kind: isFloat ? "float" : "int", value: text.slice(start, i), start, end: i };
  }

  private string(): Token {
    const text = this.text;
    const start = this.pos;
    let i = start + 1;
    let out = "";
    let chunk = i;
    while (i < text.length) {
      const c = text.charCodeAt(i);
      if (c === 0x22) {
        out += text.slice(chunk, i);
        this.pos = i + 1;
        return { kind: "string", value: out, start, end: this.pos };
      }
      if (c === 0x0a || c === 0x0d) break;
      if (c === 0x5c) {
        out += text.slice(chunk, i);
        const [value, len] = this.escape(i);
        out += value;
        i += len;
        chunk = i;
        continue;
      }
      if (c >= 0xd800 && c <= 0xdfff) {
        const next = text.charCodeAt(i + 1);
        if (c <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
          i += 2;
          continue;
        }
        throw new SyntaxError("Invalid character in string (unpaired surrogate)", i, i + 1);
      }
      i++;
    }
    throw new SyntaxError("Unterminated string: a quoted string must close on the same line", start, i);
  }

  /** Decode the escape at `i` (a backslash). Returns the value and the escape length. */
  private escape(i: number): [string, number] {
    const text = this.text;
    const e = text[i + 1];
    switch (e) {
      case '"':
        return ['"', 2];
      case "\\":
        return ["\\", 2];
      case "/":
        return ["/", 2];
      case "b":
        return ["\b", 2];
      case "f":
        return ["\f", 2];
      case "n":
        return ["\n", 2];
      case "r":
        return ["\r", 2];
      case "t":
        return ["\t", 2];
      case "u": {
        if (text[i + 2] === "{") {
          let j = i + 3;
          while (isHex(text.charCodeAt(j))) j++;
          if (text[j] !== "}" || j === i + 3) throw new SyntaxError("Invalid Unicode escape: expected \\u{hex digits}", i, j + 1);
          const cp = parseInt(text.slice(i + 3, j), 16);
          if (!(cp <= 0x10ffff) || (cp >= 0xd800 && cp <= 0xdfff)) {
            throw new SyntaxError(`Invalid Unicode escape "${text.slice(i, j + 1)}": not a Unicode scalar value`, i, j + 1);
          }
          return [String.fromCodePoint(cp), j + 1 - i];
        }
        const hex = text.slice(i + 2, i + 6);
        if (!/^[0-9A-Fa-f]{4}$/.test(hex)) throw new SyntaxError("Invalid Unicode escape: expected \\u and 4 hex digits", i, i + 6);
        const cp = parseInt(hex, 16);
        if (cp >= 0xd800 && cp <= 0xdbff) {
          // A leading surrogate must be followed by an escaped trailing surrogate.
          const low = /^\\u([Dd][C-Fc-f][0-9A-Fa-f]{2})/.exec(text.slice(i + 6, i + 12));
          if (low !== null) return [String.fromCharCode(cp, parseInt(low[1] as string, 16)), 12];
          throw new SyntaxError(`Invalid Unicode escape "\\u${hex}": unpaired surrogate`, i, i + 6);
        }
        if (cp >= 0xdc00 && cp <= 0xdfff) throw new SyntaxError(`Invalid Unicode escape "\\u${hex}": unpaired surrogate`, i, i + 6);
        return [String.fromCharCode(cp), 6];
      }
      default:
        throw new SyntaxError(`Invalid escape sequence "\\${e ?? ""}" in string`, i, i + 2);
    }
  }

  private blockString(): Token {
    const text = this.text;
    const start = this.pos;
    let i = start + 3;
    let raw = "";
    let chunk = i;
    while (i < text.length) {
      if (text.startsWith('"""', i)) {
        raw += text.slice(chunk, i);
        this.pos = i + 3;
        return { kind: "block", value: blockStringValue(raw), start, end: this.pos };
      }
      if (text.startsWith('\\"""', i)) {
        raw += text.slice(chunk, i) + '"""';
        i += 4;
        chunk = i;
        continue;
      }
      i++;
    }
    throw new SyntaxError('Unterminated block string: missing closing """', start, text.length);
  }
}

/** BlockStringValue(rawValue), spec §2.9.4: common indentation and blank first/last lines removed. */
export function blockStringValue(raw: string): string {
  const lines = raw.split(/\r\n|\n|\r/);
  let common: number | undefined;
  for (let n = 1; n < lines.length; n++) {
    const line = lines[n] as string;
    let indent = 0;
    while (indent < line.length && (line[indent] === " " || line[indent] === "\t")) indent++;
    if (indent < line.length && (common === undefined || indent < common)) common = indent;
  }
  if (common !== undefined && common > 0) {
    for (let n = 1; n < lines.length; n++) lines[n] = (lines[n] as string).slice(common);
  }
  const blank = (l: string) => /^[ \t]*$/.test(l);
  while (lines.length > 0 && blank(lines[0] as string)) lines.shift();
  while (lines.length > 0 && blank(lines[lines.length - 1] as string)) lines.pop();
  return lines.join("\n");
}
