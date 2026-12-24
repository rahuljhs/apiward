/**
 * I-Regexp (RFC 9485): validate a pattern and translate it to an equivalent
 * JavaScript RegExp (unicode mode). Used by the JSONPath match() and search()
 * functions. Invalid patterns yield undefined; the functions then return false.
 */

const cache = new Map<string, { match?: RegExp; search?: RegExp } | null>();

export function iRegexp(pattern: string, mode: "match" | "search"): RegExp | undefined {
  let entry = cache.get(pattern);
  if (entry === undefined) {
    const body = translate(pattern);
    entry = body === undefined ? null : {};
    if (entry !== null && body !== undefined) {
      try {
        entry.match = new RegExp(`^(?:${body})$`, "u");
        entry.search = new RegExp(body, "u");
      } catch {
        entry = null;
      }
    }
    if (cache.size > 1000) cache.clear();
    cache.set(pattern, entry);
  }
  return entry === null ? undefined : entry[mode];
}

/** Translate an I-Regexp into a JS regex body, or undefined if invalid. */
export function translate(pattern: string): string | undefined {
  const cps: number[] = [];
  for (const ch of pattern) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp >= 0xd800 && cp <= 0xdfff) return undefined; // lone surrogate
    cps.push(cp);
  }
  const t = new Translator(cps);
  const out = t.regexp();
  return out !== undefined && t.pos === cps.length ? out : undefined;
}

const SINGLE_CHAR_ESC = new Set([0x28, 0x29, 0x2a, 0x2b, 0x2d, 0x2e, 0x3f, 0x5b, 0x5c, 0x5d, 0x5e, 0x6e, 0x72, 0x74, 0x7b, 0x7c, 0x7d]);

const CATEGORIES: Record<string, string> = { L: "lmotu", M: "cen", N: "dlo", P: "cdefios", Z: "lps", S: "ckmo", C: "cfno" };

function isNormalChar(c: number): boolean {
  return (
    (c >= 0x00 && c <= 0x27) ||
    c === 0x2c ||
    c === 0x2d ||
    (c >= 0x2f && c <= 0x3e) ||
    (c >= 0x40 && c <= 0x5a) ||
    c === 0x5e ||
    (c >= 0x5f && c <= 0x7a) ||
    (c >= 0x7e && c <= 0xd7ff) ||
    (c >= 0xe000 && c <= 0x10ffff)
  );
}

function isCCChar(c: number): boolean {
  return (c >= 0x00 && c <= 0x2c) || (c >= 0x2e && c <= 0x5a) || (c >= 0x5e && c <= 0xd7ff) || (c >= 0xe000 && c <= 0x10ffff);
}

function lit(cp: number): string {
  return (cp >= 0x30 && cp <= 0x39) || (cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a)
    ? String.fromCharCode(cp)
    : `\\u{${cp.toString(16)}}`;
}

function escValue(c: number): number {
  return c === 0x6e ? 0x0a : c === 0x72 ? 0x0d : c === 0x74 ? 0x09 : c;
}

class Translator {
  readonly cps: readonly number[];
  pos = 0;
  constructor(cps: readonly number[]) {
    this.cps = cps;
  }

  peek(o = 0): number {
    return this.cps[this.pos + o] ?? -1;
  }

  private depth = 0;

  /** i-regexp = branch *( "|" branch ) */
  regexp(): string | undefined {
    // No pattern that people write has so many groups in each other, and more could be too many for the stack
    if (++this.depth > 200) return undefined;
    const branches: string[] = [];
    for (;;) {
      const b = this.branch();
      if (b === undefined) return undefined;
      branches.push(b);
      if (this.peek() !== 0x7c) break;
      this.pos++;
    }
    this.depth--;
    return branches.join("|");
  }

  branch(): string | undefined {
    let out = "";
    while (this.pos < this.cps.length && this.peek() !== 0x7c && this.peek() !== 0x29) {
      const atom = this.atom();
      if (atom === undefined) return undefined;
      const q = this.quantifier();
      if (q === undefined) return undefined;
      out += atom + q;
    }
    return out;
  }

  quantifier(): string | undefined {
    const c = this.peek();
    if (c === 0x2a || c === 0x2b || c === 0x3f) {
      this.pos++;
      return String.fromCharCode(c);
    }
    if (c !== 0x7b) return "";
    this.pos++;
    const min = this.digits();
    if (min === undefined) return undefined;
    let out = `{${min}`;
    if (this.peek() === 0x2c) {
      this.pos++;
      out += ",";
      if (this.peek() !== 0x7d) {
        const max = this.digits();
        if (max === undefined || BigInt(max) < BigInt(min)) return undefined;
        out += max;
      }
    }
    if (this.peek() !== 0x7d) return undefined;
    this.pos++;
    return out + "}";
  }

  digits(): string | undefined {
    let s = "";
    while (this.peek() >= 0x30 && this.peek() <= 0x39) {
      s += String.fromCharCode(this.peek());
      this.pos++;
    }
    return s === "" ? undefined : s;
  }

  atom(): string | undefined {
    const c = this.peek();
    if (c === 0x28) {
      this.pos++;
      const inner = this.regexp();
      if (inner === undefined || this.peek() !== 0x29) return undefined;
      this.pos++;
      return `(?:${inner})`;
    }
    if (c === 0x2e) {
      this.pos++;
      return "[^\\n\\r]";
    }
    if (c === 0x5b) return this.charClassExpr();
    if (c === 0x5c) {
      const e = this.escape();
      if (e === undefined) return undefined;
      return typeof e === "number" ? lit(e) : e;
    }
    if (isNormalChar(c)) {
      this.pos++;
      return lit(c);
    }
    return undefined;
  }

  /** After '\': a category escape (string) or a single-char escape (code point). */
  escape(): string | number | undefined {
    this.pos++;
    const c = this.peek();
    if (c === 0x70 || c === 0x50) {
      this.pos++;
      if (this.peek() !== 0x7b) return undefined;
      this.pos++;
      const major = String.fromCodePoint(Math.max(0, this.peek()));
      const minors = CATEGORIES[major];
      if (minors === undefined) return undefined;
      this.pos++;
      let prop = major;
      if (this.peek() !== 0x7d) {
        const minor = String.fromCodePoint(Math.max(0, this.peek()));
        if (!minors.includes(minor)) return undefined;
        prop += minor;
        this.pos++;
      }
      if (this.peek() !== 0x7d) return undefined;
      this.pos++;
      return `\\${c === 0x70 ? "p" : "P"}{${prop}}`;
    }
    if (SINGLE_CHAR_ESC.has(c)) {
      this.pos++;
      return escValue(c);
    }
    return undefined;
  }

  /** "[" [ "^" ] ( "-" / CCE1 ) *CCE1 [ "-" ] "]" */
  charClassExpr(): string | undefined {
    this.pos++; // [
    let out = "[";
    if (this.peek() === 0x5e) {
      this.pos++;
      out += "^";
    }
    let first = true;
    for (;;) {
      const c = this.peek();
      if (c === -1) return undefined;
      if (c === 0x5d) {
        if (first) return undefined; // empty class
        this.pos++;
        return out + "]";
      }
      if (c === 0x2d) {
        if (first || this.peek(1) === 0x5d) {
          this.pos++;
          out += "\\u{2d}";
          first = false;
          continue;
        }
        return undefined;
      }
      const start = this.ccChar();
      if (start === undefined) return undefined;
      first = false;
      if (typeof start === "string") {
        out += start;
        continue;
      }
      if (this.peek() === 0x2d && this.peek(1) !== 0x5d) {
        this.pos++;
        const end = this.ccChar();
        if (end === undefined || typeof end === "string" || end < start) return undefined;
        out += `${lit(start)}-${lit(end)}`;
      } else {
        out += lit(start);
      }
    }
  }

  ccChar(): number | string | undefined {
    const c = this.peek();
    if (c === 0x5c) return this.escape();
    if (isCCChar(c)) {
      this.pos++;
      return c;
    }
    return undefined;
  }
}
