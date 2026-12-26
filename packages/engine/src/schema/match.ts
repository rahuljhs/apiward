/**
 * Whether a text matches a `pattern` or a regular expression of a rule, in a time that grows with the text and not faster. The engine of JavaScript
 * tries one way after the other, which can take hours for a pattern such as `^(a+)+$`, and nothing can stop it. It only
 * gets what it can do at once. For the rest, this follows all ways at the same time.
 */
import type { Effort } from "./compile.ts";

type Part =
  | { readonly kind: "atom"; readonly atom: Atom }
  | { readonly kind: "list"; readonly parts: readonly Part[] }
  | { readonly kind: "any"; readonly of: readonly Part[] }
  | { readonly kind: "repeat"; readonly part: Part; readonly min: number; readonly max: number }
  | { readonly kind: "at"; readonly place: Place }
  | { readonly kind: "look"; readonly part: Part; readonly behind: boolean; readonly not: boolean }
  /** What only the engine of JavaScript knows, such as `\1`. */
  | { readonly kind: "unknown"; readonly compares: boolean };

type Place = "start" | "end" | "word" | "inside";

/** Steps that the engine of JavaScript may take at most: a few milliseconds. Only for what nothing else can read. */
const MOST_NATIVE = 1_000_000;
/** The same for all others. The estimate is for the worst text, and following all ways counts what this text takes. */
const FEW_NATIVE = 30_000;
/** Of a step of a validation: one code at one place is little work. */
const EACH_CODE = 1 / 4;
/** For each character, if there are few ways through a text: it can be long. */
const NATIVE_EACH = 16;
const MOST_NESTED = 100;
/** Repeats such as `{1,2048}` are written out for texts that are longer. */
const MOST_CODES = 50_000;
/** So many alternatives that are one character are put into one. */
const MOST_JOINED = 1000;
/** A larger one is written again for each text, as many of them would fill the memory. */
const KEPT_CODES = 1000;
const KEPT_PATTERNS = 1000;
const KEPT_CHARACTERS = 5000;

/** Undefined if it isn't known: it would take too long, and has something that only the engine of JavaScript knows. The effort can run out too. */
export function matches(native: RegExp, text: string, effort: Effort): boolean | undefined {
  let known = byExpression.get(native);
  if (known === undefined) {
    const key = `${native.flags}/${native.source}`;
    known = patterns.get(key);
    if (known === undefined) {
      if (patterns.size >= KEPT_PATTERNS) {
        patterns.clear();
        byExpression = new WeakMap(); // the expressions can be kept elsewhere
      }
      patterns.set(key, (known = new Pattern(native)));
    }
    byExpression.set(native, known);
  }
  return known.test(native, text, effort);
}
/** The text of an expression is made again each time that somebody asks for it. */
let byExpression = new WeakMap<RegExp, Pattern>();
const patterns = new Map<string, Pattern>();

/** For all that one rule selects, and for one text of it. */
export const SELECT_STEPS = 50_000_000;
const MOST_FOR_ONE = 5_000_000;

/** For what a rule selects. Without an answer it stops: a rule that leaves something out silently looks as if all were well. */
export function surely(native: RegExp, text: string, steps: Effort): boolean {
  const is = steps.part(MOST_FOR_ONE, (effort) => matches(native, text, effort));
  if (is === undefined) throw new Error(`what it selects can't be told, because the regular expression ${String(native)} takes too long for ${JSON.stringify(text.length > 100 ? `${text.slice(0, 100)}…` : text)}`);
  return is;
}

/** One character, a class or an escape. The engine of JavaScript says what it is, so that it means the same. */
class Atom {
  readonly source: string;
  private readonly one: RegExp;
  private readonly known = new Map<string, boolean>();

  constructor(source: string, flags: string) {
    this.source = source;
    this.one = new RegExp(`^(?:${source})$`, flags);
  }

  has(c: string): boolean {
    let is = this.known.get(c);
    if (is === undefined) {
      if (this.known.size >= KEPT_CHARACTERS) this.known.clear();
      this.known.set(c, (is = this.one.test(c)));
    }
    return is;
  }
}

/** Exported for its tests. */
export class Pattern {
  private readonly tree: Part | undefined;
  /** Those that say what a character is: `i`, `s`, `u` and `v`. */
  private readonly flags: string;
  private readonly unicode: boolean;
  /** `^` and `$` are also at the ends of lines. */
  private readonly lines: boolean;
  private readonly anchored: boolean;
  /** The last one, for texts that are shorter than `longer`. */
  private kept: { readonly longer: number; readonly program: Program } | undefined;

  constructor(native: RegExp) {
    this.flags = native.flags.replace(/[^isuv]/g, "");
    this.unicode = native.unicode || native.unicodeSets;
    this.lines = native.multiline;
    this.tree = parse(native.source, this.flags);
    this.anchored = !this.lines && this.tree !== undefined && startsAnchored(this.tree);
  }

  test(native: RegExp, text: string, effort: Effort): boolean | undefined {
    const length = text.length + 1;
    const steps = this.tree === undefined ? Infinity : waysOf(this.tree, length) * Math.max(1, Math.min(length, sizeOf(this.tree))) * (this.anchored ? 1 : length);
    const asIs = () => {
      effort.spend(1 + Math.max(steps, length) / 32);
      return effort.out ? undefined : native.test(text);
    };
    if (steps <= Math.max(FEW_NATIVE, NATIVE_EACH * length)) return asIs();
    const is = this.follow(text, effort);
    return is === undefined && !effort.out && steps <= MOST_NATIVE ? asIs() : is;
  }

  /** All ways at the same time. */
  follow(text: string, effort: Effort): boolean | undefined {
    if (this.tree === undefined) return undefined;
    // A few sizes are enough
    const longer = 2 ** Math.ceil(Math.log2(text.length + 16));
    let program = this.kept?.longer === longer ? this.kept.program : null;
    if (program === null) {
      const room = { left: MOST_CODES, longer, flags: this.flags };
      program = programOf(this.tree, this.anchored, room);
      effort.spend((MOST_CODES - room.left) * EACH_CODE);
      if (program === null) return undefined;
      if (program.codes.length <= KEPT_CODES) this.kept = { longer, program };
    }
    effort.spend((program.codes.length + text.length / 4) * EACH_CODE);
    if (effort.out) return undefined;
    const found = new Search(this.unicode ? [...text] : text.split(""), effort, this.flags, this.lines).from(program, 0);
    return effort.out ? undefined : found;
  }
}

/** How many ways there are at most to go through a text with so many characters, from one start. */
function waysOf(part: Part, length: number): number {
  switch (part.kind) {
    case "atom":
    case "at":
      return 1;
    case "unknown":
      return part.compares ? length : 1;
    case "look":
      return waysOf(part.part, length) + 1;
    case "list":
      return part.parts.reduce((n, p) => n * waysOf(p, length), 1);
    case "any":
      return part.of.reduce((n, p) => n + waysOf(p, length), 0);
    case "repeat": {
      const inside = waysOf(part.part, length);
      const most = Math.min(part.max, Math.max(length, part.min));
      // Each time all ways again: this can be more than there are numbers
      return (inside === 1 ? 1 : inside ** most) * (most - Math.min(part.min, most) + 1);
    }
  }
}

/** How many characters the parts that don't repeat have: each way can go through all of them. */
function sizeOf(part: Part): number {
  switch (part.kind) {
    case "list":
      return part.parts.reduce((n, p) => n + sizeOf(p), 0);
    case "any":
      return part.of.reduce((n, p) => Math.max(n, sizeOf(p)), 0);
    case "repeat":
      return sizeOf(part.part) * Math.max(1, part.min);
    case "look":
      return sizeOf(part.part);
    default:
      return 1;
  }
}

function startsAnchored(part: Part): boolean {
  if (part.kind === "at") return part.place === "start";
  if (part.kind === "any") return part.of.every(startsAnchored);
  if (part.kind !== "list") return false;
  const first = part.parts.find((p) => p.kind !== "look");
  return first !== undefined && startsAnchored(first);
}

class Unknown extends Error {}

function parse(source: string, flags: string): Part | undefined {
  try {
    const whole = new Parser(source, flags).whole();
    // With `v`, a class can have texts of several characters
    return flags.includes("v") ? { kind: "list", parts: [{ kind: "unknown", compares: false }, whole] } : whole;
  } catch (err) {
    if (err instanceof Unknown) return undefined;
    throw err;
  }
}

/** Reads what the engine of JavaScript accepts, so mistakes don't have to be found. */
class Parser {
  private at = 0;
  private depth = 0;
  private readonly atoms = new Map<string, Atom>();
  private readonly source: string;
  private readonly flags: string;
  private readonly unicode: boolean;
  private readonly sets: boolean;

  constructor(source: string, flags: string) {
    this.source = source;
    this.flags = flags;
    this.sets = flags.includes("v");
    this.unicode = this.sets || flags.includes("u");
  }

  whole(): Part {
    const part = this.alternatives();
    if (this.at < this.source.length) throw new Unknown();
    return part;
  }

  private alternatives(): Part {
    if (++this.depth > MOST_NESTED) throw new Unknown();
    const of: Part[][] = [[]];
    while (this.at < this.source.length && this.source[this.at] !== ")") {
      if (this.source[this.at] === "|") {
        this.at++;
        of.push([]);
      } else (of.at(-1) as Part[]).push(this.repeated(this.one()));
    }
    this.depth--;
    const [first = [], ...more] = of;
    return more.length === 0 ? { kind: "list", parts: first } : { kind: "any", of: of.map((parts) => ({ kind: "list", parts })) };
  }

  private one(): Part {
    const { source } = this;
    const c = source[this.at] as string;
    if (c === "^" || c === "$") {
      this.at++;
      return { kind: "at", place: c === "^" ? "start" : "end" };
    }
    if (c === "(") return this.group();
    if (c === "[") {
      const from = this.at;
      let open = 0;
      do {
        if (this.at >= source.length) throw new Unknown();
        const inside = source[this.at];
        if (inside === "[" && (open === 0 || this.sets)) open++;
        else if (inside === "]") open--;
        this.at += inside === "\\" ? 2 : 1;
      } while (open > 0);
      return this.atom(source.slice(from, this.at));
    }
    if (c === "\\") return this.escaped();
    const whole = this.unicode ? String.fromCodePoint(source.codePointAt(this.at) as number) : c;
    this.at += whole.length;
    return this.atom(whole);
  }

  private group(): Part {
    const start = /^\((?:\?(?:[ims]*(?:-[ims]*)?:|=|!|<=|<!|<[^=!>][^>]{0,200}>))?/.exec(this.source.slice(this.at, this.at + 210))?.[0] as string;
    this.at += start.length;
    if (start === "(" && this.source[this.at] === "?") throw new Unknown();
    const part = this.alternatives();
    if (this.source[this.at++] !== ")") throw new Unknown();
    // Inside `(?i:`, characters mean something else. It comes first, because `^` isn't always the start in `(?m:`
    if (/^\(\?[ims-]/.test(start)) return { kind: "list", parts: [{ kind: "unknown", compares: false }, part] };
    const look = /^\(\?(<?)([=!])$/.exec(start);
    return look === null ? part : { kind: "look", part, behind: look[1] === "<", not: look[2] === "!" };
  }

  private escaped(): Part {
    const rest = this.source.slice(this.at, this.at + 100);
    const next = rest[1];
    if (next === "b" || next === "B") {
      this.at += 2;
      return { kind: "at", place: next === "b" ? "word" : "inside" };
    }
    const reference = /^\\(?:[1-9]\d*|0\d+|k<[^>]*>)/.exec(rest)?.[0];
    if (reference !== undefined) {
      this.at += reference.length;
      return { kind: "unknown", compares: true };
    }
    // Without a letter, the "\" is one
    if (next === "c" && !/^\\c[a-zA-Z]/.test(rest)) {
      this.at++;
      return this.atom("\\\\");
    }
    const all = (this.unicode ? /^\\(?:x[\da-fA-F]{2}|u\{[\da-fA-F]+\}|u[\da-fA-F]{4}|[pP]\{[^}]+\}|c[a-zA-Z]|[^])/u : /^\\(?:x[\da-fA-F]{2}|u[\da-fA-F]{4}|c[a-zA-Z]|[^])/).exec(rest)?.[0];
    if (all === undefined) throw new Unknown();
    // Two of them can be one character
    const pair = this.unicode ? /^\\u[dD][89abAB][\da-fA-F]{2}\\u[dD][c-fC-F][\da-fA-F]{2}/.exec(rest)?.[0] : undefined;
    this.at += (pair ?? all).length;
    return this.atom(pair ?? all);
  }

  private atom(source: string): Part {
    // Texts of several characters, such as `[\q{a|aa}]`: there can be several ways through them
    if (this.sets && /\\q\{|\\p\{(?:RGI_|Basic_Emoji|Emoji_Keycap)/.test(source)) return { kind: "unknown", compares: true };
    let atom = this.atoms.get(source);
    if (atom === undefined) this.atoms.set(source, (atom = new Atom(source, this.flags)));
    return { kind: "atom", atom };
  }

  private repeated(part: Part): Part {
    const found = /^(?:([*+?])|\{(\d+)(?:(,)(\d*))?\})\??/.exec(this.source.slice(this.at, this.at + 100));
    if (found === null) return part;
    const [all, sign, from, comma, to] = found;
    this.at += all.length;
    if (sign !== undefined) return { kind: "repeat", part, min: sign === "+" ? 1 : 0, max: sign === "?" ? 1 : Infinity };
    return { kind: "repeat", part, min: Number(from), max: comma === undefined ? Number(from) : to === "" ? Infinity : Number(to) };
  }
}

type Code =
  | { readonly kind: "atom"; readonly atom: Atom }
  | { readonly kind: "at"; readonly place: Place }
  | { readonly kind: "look"; readonly program: Program; readonly behind: boolean; readonly not: boolean }
  /** Go on at each of these. */
  | { readonly kind: "go"; readonly to: number[] }
  | { readonly kind: "found" };

interface Program {
  readonly codes: readonly Code[];
  /** It only matches from the place where it starts. */
  readonly anchored: boolean;
}

interface Room {
  /** So many codes can still be written. */
  left: number;
  readonly longer: number;
  readonly flags: string;
}

function programOf(tree: Part, anchored: boolean, room: Room): Program | null {
  try {
    return write(tree, anchored, room);
  } catch (err) {
    if (err instanceof Unknown) return null;
    throw err;
  }
}

/** The only character of a part. */
function single(part: Part): Atom | undefined {
  while (part.kind === "list" && part.parts.length === 1) part = part.parts[0] as Part;
  return part.kind === "atom" ? part.atom : undefined;
}

function write(tree: Part, anchored: boolean, room: Room): Program {
  const codes: Code[] = [];
  const add = <T extends Code>(code: T): T => {
    if (--room.left < 0) throw new Unknown();
    codes.push(code);
    return code;
  };
  const put = (part: Part): void => {
    switch (part.kind) {
      case "atom":
      case "at":
        add(part);
        return;
      case "unknown":
        throw new Unknown();
      case "look":
        add({ kind: "look", program: write(part.part, !part.behind, room), behind: part.behind, not: part.not });
        return;
      case "list":
        part.parts.forEach(put);
        return;
      case "any": {
        const atoms = part.of.length <= MOST_JOINED ? part.of.map(single) : [];
        if (atoms.length > 0 && atoms.every((a) => a !== undefined)) {
          add({ kind: "atom", atom: new Atom(atoms.map((a) => a.source).join("|"), room.flags) });
          return;
        }
        const start = add({ kind: "go", to: [] as number[] });
        const ends = part.of.map((p) => {
          start.to.push(codes.length);
          put(p);
          return add({ kind: "go", to: [] as number[] });
        });
        for (const e of ends) e.to.push(codes.length);
        return;
      }
      case "repeat": {
        // The text has no room for more of them, unless they are empty, and then it doesn't matter how many there are
        const min = Math.min(part.min, room.longer);
        const max = part.max >= room.longer ? Infinity : part.max;
        for (let i = 0; i < min; i++) {
          add({ kind: "go", to: [codes.length + 1] }); // so that repeating nothing comes to an end too
          put(part.part);
        }
        if (max === Infinity) {
          const from = codes.length;
          const start = add({ kind: "go", to: [from + 1] });
          put(part.part);
          add({ kind: "go", to: [from] });
          start.to.push(codes.length);
          return;
        }
        const starts: { readonly to: number[] }[] = [];
        for (let i = min; i < max; i++) {
          starts.push(add({ kind: "go", to: [codes.length + 1] }));
          put(part.part);
        }
        for (const s of starts) s.to.push(codes.length);
      }
    }
  };
  put(tree);
  add({ kind: "found" });
  return { codes, anchored };
}

const LINE_END = /^[\n\r\u2028\u2029]$/;

/** One text. What is ahead or behind a place is found once for each place. */
class Search {
  private readonly text: readonly string[];
  private readonly effort: Effort;
  /** With `iu`, there are more of them. */
  private readonly word: RegExp;
  private readonly lines: boolean;
  private readonly ahead = new Map<Program, Map<number, boolean>>();
  private readonly behind = new Map<Program, ReadonlySet<number>>();

  constructor(text: readonly string[], effort: Effort, flags: string, lines: boolean) {
    this.text = text;
    this.effort = effort;
    this.word = new RegExp("^\\w$", flags);
    this.lines = lines;
  }

  /** Whether it matches from this place or, if it isn't anchored, from a later one. With `ends`, where all matches end. */
  from(program: Program, start: number, ends?: Set<number>): boolean {
    const { codes, anchored } = program;
    const { text, effort } = this;
    effort.spend(codes.length / 32);
    /** The place at which each code was last reached. */
    const reached = new Int32Array(codes.length).fill(-1);
    let now: number[] = [];
    const reach = (first: number, at: number, into: number[]): boolean => {
      const open = [first];
      for (let i = open.pop(); i !== undefined; i = open.pop()) {
        if (reached[i] === at) continue;
        reached[i] = at;
        effort.spend(EACH_CODE);
        const code = codes[i] as Code;
        if (code.kind === "found") {
          if (ends === undefined) return true;
          ends.add(at);
        } else if (code.kind === "atom") into.push(i);
        else if (code.kind === "go") for (const to of code.to) open.push(to);
        else if (code.kind === "at" ? this.isAt(code.place, at) : this.look(code.program, code.behind, at) !== code.not) open.push(i + 1);
      }
      return false;
    };
    for (let at = start; ; at++) {
      if ((at === start || !anchored) && reach(0, at, now)) return true;
      if (at >= text.length || effort.out || (now.length === 0 && anchored)) return false;
      const c = text[at] as string;
      const next: number[] = [];
      effort.spend(now.length * EACH_CODE);
      for (const i of now) if ((codes[i] as { readonly atom: Atom }).atom.has(c) && reach(i + 1, at + 1, next)) return true;
      now = next;
    }
  }

  private look(program: Program, behind: boolean, at: number): boolean {
    if (behind) {
      let ends = this.behind.get(program) as Set<number> | undefined;
      if (ends === undefined) this.behind.set(program, (ends = new Set()));
      else return ends.has(at);
      this.from(program, 0, ends);
      return ends.has(at);
    }
    let known = this.ahead.get(program);
    if (known === undefined) this.ahead.set(program, (known = new Map()));
    let is = known.get(at);
    if (is === undefined) known.set(at, (is = this.from(program, at)));
    return is;
  }

  private isAt(place: Place, at: number): boolean {
    if (place === "start") return at === 0 || (this.lines && LINE_END.test(this.text[at - 1] as string));
    if (place === "end") return at === this.text.length || (this.lines && LINE_END.test(this.text[at] as string));
    const word = (i: number) => this.word.test(this.text[i] ?? "");
    return (word(at - 1) !== word(at)) === (place === "word");
  }
}
