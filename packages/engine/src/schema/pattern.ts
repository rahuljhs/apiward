/** Text that matches a regular expression, for generated examples. Undefined for what it doesn't know, such as lookaheads. */
export function textFor(pattern: string, random: () => number, more = 0): string | undefined {
  if (pattern.length > MAX_PATTERN) return undefined;
  try {
    const p = new Parser(pattern);
    const tree = p.alternatives();
    if (p.at < pattern.length) return undefined;
    const out: string[] = [];
    write(tree, random, more, out);
    return out.join("");
  } catch (err) {
    if (err instanceof Unknown) return undefined;
    throw err;
  }
}

const MAX_PATTERN = 500;
const MAX_TEXT = 5000;
const MAX_NESTED = 50;

class Unknown extends Error {}

type Part =
  | { readonly kind: "set"; readonly chars: string }
  | { readonly kind: "any"; readonly of: readonly (readonly Part[])[] }
  | { readonly kind: "repeat"; readonly part: Part; readonly min: number; readonly max: number };

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => String.fromCharCode(from + i)).join("");
const DIGITS = range(48, 57);
const LOWER = range(97, 122);
const WORD = LOWER + range(65, 90) + DIGITS + "_";
const PRINTABLE = range(32, 126);
const without = (chars: string) => [...PRINTABLE].filter((c) => !chars.includes(c)).join("");
const CLASSES: Readonly<Record<string, string>> = { d: DIGITS, D: without(DIGITS), w: WORD, W: without(WORD), s: " ", S: without(" ") };
const CONTROL: Readonly<Record<string, string>> = { n: "\n", r: "\r", t: "\t", f: "\f", v: "\v", 0: "\0" };

class Parser {
  at = 0;
  private depth = 0;
  private readonly text: string;
  constructor(text: string) {
    this.text = text;
  }

  alternatives(): Part {
    if (++this.depth > MAX_NESTED) throw new Unknown();
    const of: Part[][] = [[]];
    for (; this.at < this.text.length && this.text[this.at] !== ")"; ) {
      const c = this.text[this.at] as string;
      if (c === "|") {
        this.at++;
        of.push([]);
      } else if (c === "^" || c === "$") this.at++;
      else (of.at(-1) as Part[]).push(this.repeated(this.one()));
    }
    this.depth--;
    return { kind: "any", of };
  }

  private one(): Part {
    const c = this.text[this.at++] as string;
    if (c === "(") {
      if (this.text[this.at] === "?") {
        const [start] = /^\?(?::|<[A-Za-z_]\w{0,60}>)/.exec(this.text.slice(this.at, this.at + 70)) ?? [];
        if (start === undefined) throw new Unknown();
        this.at += start.length;
      }
      const inside = this.alternatives();
      if (this.text[this.at++] !== ")") throw new Unknown();
      return inside;
    }
    if (c === "[") return { kind: "set", chars: this.set() };
    if (c === ".") return { kind: "set", chars: LOWER };
    if (c === "\\") return { kind: "set", chars: this.escaped() };
    if (c === "*" || c === "+" || c === "?") throw new Unknown();
    return { kind: "set", chars: c };
  }

  private escaped(): string {
    const c = this.text[this.at++];
    if (c === undefined) throw new Unknown();
    if (c === "x" || c === "u") {
      const hex = this.text.slice(this.at, this.at + (c === "x" ? 2 : 4));
      if (!(c === "x" ? /^[\da-f]{2}$/i : /^[\da-f]{4}$/i).test(hex)) throw new Unknown();
      this.at += hex.length;
      return String.fromCharCode(parseInt(hex, 16));
    }
    const known = Object.hasOwn(CLASSES, c) ? CLASSES[c] : Object.hasOwn(CONTROL, c) ? CONTROL[c] : undefined;
    if (known !== undefined) return known;
    if (/[A-Za-z0-9]/.test(c)) throw new Unknown(); // \b, \p{…}, \1
    return c;
  }

  private set(): string {
    const not = this.text[this.at] === "^";
    if (not) this.at++;
    const chars = new Set<string>();
    for (;;) {
      const c = this.text[this.at++];
      if (c === undefined) throw new Unknown();
      if (c === "]") break;
      const from = c === "\\" ? this.escaped() : c;
      if (from.length === 1 && this.text[this.at] === "-" && this.text[this.at + 1] !== "]") {
        this.at++;
        const end = this.text[this.at++];
        const to = end === "\\" ? this.escaped() : end;
        if (to?.length !== 1 || to < from) throw new Unknown();
        // A few of a large range are enough
        for (const x of range(from.charCodeAt(0), Math.min(to.charCodeAt(0), from.charCodeAt(0) + 200))) chars.add(x);
      } else for (const x of from) chars.add(x);
    }
    const all = not ? [...PRINTABLE].filter((c) => !chars.has(c)) : [...chars];
    if (all.length === 0) throw new Unknown();
    // Letters and digits read better than other characters
    const plain = all.filter((c) => /[A-Za-z0-9]/.test(c));
    return (plain.length > 0 ? plain : all).join("");
  }

  private repeated(part: Part): Part {
    const c = this.text[this.at];
    let min = 1;
    let max = 1;
    if (c === "*" || c === "+" || c === "?") {
      this.at++;
      [min, max] = c === "*" ? [0, Infinity] : c === "+" ? [1, Infinity] : [0, 1];
    } else if (c === "{") {
      const [all, from, comma, to] = /^\{(\d{1,6})(,?)(\d{0,6})\}/.exec(this.text.slice(this.at, this.at + 16)) ?? [];
      if (all === undefined) throw new Unknown();
      this.at += all.length;
      min = Number(from);
      max = comma === "" ? min : to === "" ? Infinity : Number(to);
      if (max < min) throw new Unknown();
    } else return part;
    if (this.text[this.at] === "?") this.at++;
    return { kind: "repeat", part, min, max };
  }
}

function write(part: Part, random: () => number, more: number, out: string[]): void {
  if (out.length > MAX_TEXT) throw new Unknown();
  if (part.kind === "set") out.push(part.chars[Math.floor(random() * part.chars.length)] as string);
  else if (part.kind === "any") for (const p of part.of[Math.floor(random() * part.of.length)] as readonly Part[]) write(p, random, more, out);
  else {
    const n = Math.min(part.max, part.min + more);
    if (n > MAX_TEXT) throw new Unknown();
    for (let i = 0; i < n; i++) {
      out.push(""); // so that repeating nothing comes to an end too
      write(part.part, random, more, out);
    }
  }
}
