import type { Diagnostic, ParseResult } from "../format.ts";
import type { Entry, Node, Range } from "../model.ts";

/**
 * Hand-written, position-tracking JSON parser (RFC 8259). Zero dependencies.
 *
 * - Ranges are UTF-16 offsets into `text`, end exclusive.
 * - Stops at the first syntax error (`json/syntax`, no document).
 * - Duplicate keys are kept in order and reported as `json/duplicate-key`.
 * - Nesting is limited to MAX_DEPTH levels, so deep input can't overflow the stack.
 */

const MAX_DEPTH = 1000;
const RFC = "https://www.rfc-editor.org/rfc/rfc8259";
const SYNTAX_WHY = "Tools can't read the contract until the JSON is valid.";

/** Thrown internally to stop at the first syntax error. */
class JsonSyntaxError {
  readonly message: string;
  readonly start: number;
  readonly end: number;
  constructor(message: string, start: number, end: number) {
    this.message = message;
    this.start = start;
    this.end = end;
  }
}

/** Plain-language name of a character, for error messages. */
function describe(code: number): string {
  if (code >= 0x20 && code < 0x7f) return `'${String.fromCharCode(code)}'`;
  return `U+${code.toString(16).toUpperCase().padStart(4, "0")}`;
}

function hexValue(c: number): number {
  if (c >= 48 && c <= 57) return c - 48; // 0-9
  if (c >= 65 && c <= 70) return c - 55; // A-F
  if (c >= 97 && c <= 102) return c - 87; // a-f
  return -1;
}

class Parser {
  private readonly text: string;
  private readonly uri: string;
  private readonly len: number;
  private pos = 0;
  readonly diagnostics: Diagnostic[] = [];

  constructor(text: string, uri: string) {
    this.text = text;
    this.uri = uri;
    this.len = text.length;
  }

  parseDocument(): Node {
    if (this.text.charCodeAt(0) === 0xfeff) this.pos = 1; // BOM
    this.skipWs();
    if (this.pos >= this.len) throw new JsonSyntaxError("The file is empty; expected a JSON value", this.pos, this.pos);
    const root = this.parseValue(0);
    this.skipWs();
    if (this.pos < this.len) {
      throw this.error(`Unexpected ${describe(this.text.charCodeAt(this.pos))} after the end of the JSON value`);
    }
    return root;
  }

  private range(start: number, end: number): Range {
    return { file: this.uri, start, end };
  }

  private error(message: string, start = this.pos, end = Math.min(start + 1, this.len)): JsonSyntaxError {
    return new JsonSyntaxError(message, start, end);
  }

  private skipWs(): void {
    const text = this.text;
    let pos = this.pos;
    while (pos < this.len) {
      const c = text.charCodeAt(pos);
      if (c === 32 || c === 10 || c === 13 || c === 9) pos++;
      else break;
    }
    this.pos = pos;
  }

  /** Expects whitespace already skipped by the caller. */
  private parseValue(depth: number): Node {
    const c = this.text.charCodeAt(this.pos);
    switch (c) {
      case 123: // {
        return this.parseObject(depth + 1);
      case 91: // [
        return this.parseArray(depth + 1);
      case 34: {
        // "
        const start = this.pos;
        const value = this.parseString();
        return { kind: "scalar", value, range: this.range(start, this.pos) };
      }
      case 116: // t
        return this.parseLiteral("true", true);
      case 102: // f
        return this.parseLiteral("false", false);
      case 110: // n
        return this.parseLiteral("null", null);
      default:
        if (c === 45 || (c >= 48 && c <= 57)) return this.parseNumber();
        throw this.unexpectedValue();
    }
  }

  private unexpectedValue(): JsonSyntaxError {
    if (this.pos >= this.len) return this.error("Unexpected end of file: expected a value", this.pos, this.pos);
    const c = this.text.charCodeAt(this.pos);
    if (c === 39) return this.error("Single quotes are not allowed in JSON; use double quotes");
    if (c === 47) return this.error("Comments are not allowed in JSON");
    if (c === 78 || c === 73) return this.error("NaN and Infinity are not allowed in JSON");
    if (c === 43) return this.error("A leading '+' is not allowed in JSON numbers");
    if (c === 46) return this.error("JSON numbers must start with a digit, not '.'");
    return this.error(`Unexpected ${describe(c)}: expected a value`);
  }

  private parseLiteral(word: string, value: boolean | null): Node {
    const start = this.pos;
    if (!this.text.startsWith(word, start)) {
      throw this.error(`Invalid literal: expected '${word}'`, start, Math.min(start + word.length, this.len));
    }
    this.pos = start + word.length;
    return { kind: "scalar", value, range: this.range(start, this.pos) };
  }

  private parseNumber(): Node {
    const text = this.text;
    const start = this.pos;
    let pos = start;
    if (text.charCodeAt(pos) === 45) pos++; // -
    let c = text.charCodeAt(pos);
    if (c === 48) {
      pos++;
      c = text.charCodeAt(pos);
      if (c >= 48 && c <= 57) throw this.error("Leading zeros are not allowed in JSON numbers", start, pos + 1);
    } else if (c >= 49 && c <= 57) {
      do c = text.charCodeAt(++pos);
      while (c >= 48 && c <= 57);
    } else {
      this.pos = pos;
      if (c === 73) throw this.error("NaN and Infinity are not allowed in JSON");
      throw this.error("Expected a digit after '-'");
    }
    if (c === 46) {
      // .
      c = text.charCodeAt(++pos);
      if (!(c >= 48 && c <= 57)) throw this.error("Expected a digit after the decimal point", pos);
      do c = text.charCodeAt(++pos);
      while (c >= 48 && c <= 57);
    }
    if (c === 101 || c === 69) {
      // e E
      c = text.charCodeAt(++pos);
      if (c === 43 || c === 45) c = text.charCodeAt(++pos);
      if (!(c >= 48 && c <= 57)) throw this.error("Expected a digit in the exponent", pos);
      do c = text.charCodeAt(++pos);
      while (c >= 48 && c <= 57);
    }
    this.pos = pos;
    return { kind: "scalar", value: Number(text.slice(start, pos)), range: this.range(start, pos) };
  }

  /** Parses a string starting at the opening quote; returns its value. */
  private parseString(): string {
    const text = this.text;
    const start = this.pos;
    let pos = start + 1;
    let segment = pos;
    let result = "";
    for (;;) {
      if (pos >= this.len) throw this.error("Unexpected end of file: unterminated string", start, this.len);
      const c = text.charCodeAt(pos);
      if (c === 34) {
        // closing "
        this.pos = pos + 1;
        return segment === start + 1 ? text.slice(segment, pos) : result + text.slice(segment, pos);
      }
      if (c === 92) {
        // backslash
        result += text.slice(segment, pos);
        const e = text.charCodeAt(pos + 1);
        switch (e) {
          case 34:
            result += '"';
            break;
          case 92:
            result += "\\";
            break;
          case 47:
            result += "/";
            break;
          case 98:
            result += "\b";
            break;
          case 102:
            result += "\f";
            break;
          case 110:
            result += "\n";
            break;
          case 114:
            result += "\r";
            break;
          case 116:
            result += "\t";
            break;
          case 117: {
            // \uXXXX
            let code = 0;
            for (let i = 2; i < 6; i++) {
              const h = hexValue(text.charCodeAt(pos + i));
              if (h < 0) throw this.error("Invalid \\u escape: expected 4 hex digits", pos, Math.min(pos + 6, this.len));
              code = code * 16 + h;
            }
            result += String.fromCharCode(code);
            pos += 4;
            break;
          }
          default:
            if (pos + 1 >= this.len) throw this.error("Unexpected end of file: unterminated string", start, this.len);
            throw this.error(`Invalid escape sequence '\\${String.fromCharCode(e)}'`, pos, pos + 2);
        }
        pos += 2;
        segment = pos;
        continue;
      }
      if (c < 0x20) {
        if (c === 10 || c === 13) throw this.error("Unterminated string: line breaks must be escaped as \\n", pos);
        throw this.error(`Control character ${describe(c)} must be escaped in a string`, pos);
      }
      pos++;
    }
  }

  private checkDepth(depth: number): void {
    if (depth > MAX_DEPTH) throw this.error(`Nesting deeper than ${MAX_DEPTH} levels`);
  }

  private parseObject(depth: number): Node {
    this.checkDepth(depth);
    const text = this.text;
    const start = this.pos;
    this.pos++; // {
    const entries: Entry[] = [];
    let keys: Set<string> | undefined;
    this.skipWs();
    if (text.charCodeAt(this.pos) === 125) {
      this.pos++;
      return { kind: "object", entries, range: this.range(start, this.pos) };
    }
    let lastComma = -1;
    for (;;) {
      this.skipWs();
      const c = text.charCodeAt(this.pos);
      if (c !== 34) {
        if (this.pos >= this.len) throw this.error("Unexpected end of file: missing '}'", this.pos, this.pos);
        if (c === 125 && lastComma >= 0) throw this.error("Trailing comma is not allowed in JSON", lastComma);
        if (c === 39) throw this.error("Property names must use double quotes, not single quotes");
        if (c === 47) throw this.error("Comments are not allowed in JSON");
        throw this.error("Expected a property name in double quotes");
      }
      const keyStart = this.pos;
      const key = this.parseString();
      const keyRange = this.range(keyStart, this.pos);
      this.skipWs();
      if (text.charCodeAt(this.pos) !== 58) {
        // :
        if (this.pos >= this.len) throw this.error("Unexpected end of file: expected ':'", this.pos, this.pos);
        throw this.error("Expected ':' after property name");
      }
      this.pos++;
      this.skipWs();
      const value = this.parseValue(depth);

      // Duplicate keys: linear scan for small objects, a Set for large ones.
      let duplicate = false;
      if (keys !== undefined) {
        duplicate = keys.has(key);
        keys.add(key);
      } else {
        for (const e of entries) {
          if (e.key === key) {
            duplicate = true;
            break;
          }
        }
        if (entries.length >= 8) {
          keys = new Set();
          for (const entry of entries) keys.add(entry.key);
          keys.add(key);
        }
      }
      if (duplicate) {
        this.diagnostics.push({
          ruleId: "json/duplicate-key",
          uri: this.uri,
          message: `Duplicate key "${key}"; most tools keep only the last one`,
          start: keyRange.start,
          end: keyRange.end,
          why: "Different tools pick different values for a repeated key, so the contract becomes ambiguous.",
          docs: `${RFC}#section-4`,
        });
      }
      entries.push({ key, keyRange, value });

      this.skipWs();
      const d = text.charCodeAt(this.pos);
      if (d === 44) {
        // ,
        lastComma = this.pos;
        this.pos++;
        continue;
      }
      if (d === 125) {
        this.pos++;
        return { kind: "object", entries, range: this.range(start, this.pos) };
      }
      if (this.pos >= this.len) throw this.error("Unexpected end of file: missing '}'", this.pos, this.pos);
      throw this.error("Expected ',' or '}' after property value");
    }
  }

  private parseArray(depth: number): Node {
    this.checkDepth(depth);
    const text = this.text;
    const start = this.pos;
    this.pos++; // [
    const items: Node[] = [];
    this.skipWs();
    if (text.charCodeAt(this.pos) === 93) {
      this.pos++;
      return { kind: "array", items, range: this.range(start, this.pos) };
    }
    for (;;) {
      this.skipWs();
      items.push(this.parseValue(depth));
      this.skipWs();
      const c = text.charCodeAt(this.pos);
      if (c === 44) {
        // ,
        const comma = this.pos;
        this.pos++;
        this.skipWs();
        if (text.charCodeAt(this.pos) === 93) throw this.error("Trailing comma is not allowed in JSON", comma);
        continue;
      }
      if (c === 93) {
        this.pos++;
        return { kind: "array", items, range: this.range(start, this.pos) };
      }
      if (this.pos >= this.len) throw this.error("Unexpected end of file: missing ']'", this.pos, this.pos);
      throw this.error("Expected ',' or ']' after array item");
    }
  }
}

export function parseJson(text: string, uri: string): ParseResult {
  const parser = new Parser(text, uri);
  try {
    const root = parser.parseDocument();
    return { doc: { uri, text, root }, diagnostics: parser.diagnostics };
  } catch (err) {
    if (!(err instanceof JsonSyntaxError)) throw err;
    return {
      diagnostics: [
        {
          ruleId: "json/syntax",
          uri,
          message: err.message,
          start: err.start,
          end: err.end,
          why: SYNTAX_WHY,
          docs: RFC,
        },
      ],
    };
  }
}
