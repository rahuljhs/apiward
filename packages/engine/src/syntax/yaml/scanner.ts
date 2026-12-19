/**
 * YAML 1.2 scanner: turns text into tokens. The design follows the well-known
 * libyaml/PyYAML scanner (simple-key tracking, indentation stack), adapted to
 * YAML 1.2 rules: plain scalars in flow context, adjacent ':' after JSON-like
 * keys, comments that need preceding whitespace, tabs that can't indent, and
 * leading empty lines in block scalars.
 */

export const T = {
  StreamStart: 0,
  StreamEnd: 1,
  YamlDirective: 2,
  TagDirective: 3,
  ReservedDirective: 4,
  DocStart: 5,
  DocEnd: 6,
  BlockSeqStart: 7,
  BlockMapStart: 8,
  BlockEnd: 9,
  FlowSeqStart: 10,
  FlowSeqEnd: 11,
  FlowMapStart: 12,
  FlowMapEnd: 13,
  BlockEntry: 14,
  FlowEntry: 15,
  Key: 16,
  Value: 17,
  Alias: 18,
  Anchor: 19,
  Tag: 20,
  Scalar: 21,
} as const;
export type TokenType = (typeof T)[keyof typeof T];

export const S = { Plain: 0, Single: 1, Double: 2, Literal: 3, Folded: 4 } as const;
export type ScalarStyleCode = (typeof S)[keyof typeof S];

export class Token {
  type: TokenType;
  start: number;
  end: number;
  /** Scalar value, anchor/alias name, tag handle, directive name or version. */
  value = "";
  /** Tag suffix or %TAG prefix. */
  suffix = "";
  style: ScalarStyleCode = S.Plain;
  constructor(type: TokenType, start: number, end: number) {
    this.type = type;
    this.start = start;
    this.end = end;
  }
}

export class YamlError {
  readonly message: string;
  readonly start: number;
  readonly end: number;
  readonly ruleId: string;
  constructor(message: string, start: number, end: number, ruleId = "yaml/syntax") {
    this.message = message;
    this.start = start;
    this.end = end;
    this.ruleId = ruleId;
  }
}

interface SimpleKey {
  tokenNumber: number;
  required: boolean;
  pos: number;
  line: number;
  column: number;
  /** The key's line is indented with a tab. */
  tabLead: boolean;
}

const MAX_KEY_LENGTH = 1024;

// Character codes
const TAB = 9;
const LF = 10;
const CR = 13;
const SPACE = 32;
const BANG = 33;
const DQUOTE = 34;
const HASH = 35;
const PERCENT = 37;
const AMP = 38;
const SQUOTE = 39;
const STAR = 42;
const PLUS = 43;
const COMMA = 44;
const DASH = 45;
const DOT = 46;
const COLON = 58;
const LT = 60;
const GT = 62;
const QUESTION = 63;
const AT = 64;
const LBRACKET = 91;
const BACKSLASH = 92;
const RBRACKET = 93;
const BACKTICK = 96;
const LBRACE = 123;
const PIPE = 124;
const RBRACE = 125;

/** Space, tab, line break or end of input (NaN). */
function isBlankZ(c: number): boolean {
  return c === SPACE || c === TAB || c === LF || c === CR || c !== c;
}
function isBreak(c: number): boolean {
  return c === LF || c === CR;
}
function isBreakZ(c: number): boolean {
  return c === LF || c === CR || c !== c;
}
function isWhite(c: number): boolean {
  return c === SPACE || c === TAB;
}
function isFlowIndicator(c: number): boolean {
  return c === COMMA || c === LBRACKET || c === RBRACKET || c === LBRACE || c === RBRACE;
}
function isDigit(c: number): boolean {
  return c >= 48 && c <= 57;
}
function hexValue(c: number): number {
  if (c >= 48 && c <= 57) return c - 48;
  if (c >= 65 && c <= 70) return c - 55;
  if (c >= 97 && c <= 102) return c - 87;
  return -1;
}
/** URI characters allowed in tags (YAML ns-uri-char, without '%' handled separately). */
function isUriChar(c: number): boolean {
  return (
    (c >= 48 && c <= 57) ||
    (c >= 65 && c <= 90) ||
    (c >= 97 && c <= 122) ||
    c === DASH ||
    c === HASH ||
    c === 59 /* ; */ ||
    c === 47 /* / */ ||
    c === QUESTION ||
    c === COLON ||
    c === AT ||
    c === AMP ||
    c === 61 /* = */ ||
    c === PLUS ||
    c === 36 /* $ */ ||
    c === COMMA ||
    c === 95 /* _ */ ||
    c === DOT ||
    c === BANG ||
    c === 126 /* ~ */ ||
    c === STAR ||
    c === SQUOTE ||
    c === 40 /* ( */ ||
    c === 41 /* ) */ ||
    c === LBRACKET ||
    c === RBRACKET
  );
}
function isWordChar(c: number): boolean {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === DASH;
}

function describe(c: number): string {
  if (c !== c) return "end of file";
  if (c === TAB) return "a tab";
  if (c >= 0x20 && c < 0x7f) return `'${String.fromCharCode(c)}'`;
  return `U+${c.toString(16).toUpperCase().padStart(4, "0")}`;
}

export class Scanner {
  readonly text: string;
  private readonly len: number;
  private pos = 0;
  private line = 0;
  private lineStart = 0;

  private flowLevel = 0;
  /**
   * Lines of a quoted string or flow collection that aren't indented as YAML requires.
   * Widely used parsers read them, so they don't stop the file being read. One entry per string or collection.
   */
  readonly underIndented: { readonly what: "string" | "collection"; readonly pos: number; end: number }[] = [];
  /** Where the outermost open flow collection starts. */
  private flowStart = -1;
  private indent = -1;
  private readonly indents: number[] = [];
  private allowSimpleKey = true;
  private readonly keys: (SimpleKey | null)[] = [null];
  /** For each flow level (index = level), whether it is a flow mapping. */
  private readonly flowIsMap: boolean[] = [false];
  /** Last token was a JSON-like node (quoted scalar or flow collection end): ':' may follow directly. */
  private adjacentValueAllowed = false;

  private tokens: Token[] = [];
  private head = 0;
  private taken = 0;
  private done = false;
  private streamStarted = false;
  private last: Token | undefined;

  constructor(text: string) {
    this.text = text;
    this.len = text.length;
  }

  // ---------------------------------------------------------------------------
  // Token queue

  peek(): Token {
    this.fetchMore();
    return this.tokens[this.head] as Token;
  }

  next(): Token {
    this.fetchMore();
    const t = this.tokens[this.head++] as Token;
    this.taken++;
    if (this.head === this.tokens.length) {
      this.tokens.length = 0;
      this.head = 0;
    }
    return t;
  }

  private fetchMore(): void {
    for (;;) {
      if (this.head < this.tokens.length) {
        if (this.done) return;
        this.staleKeys();
        if (this.nextPossibleKey() !== this.taken) return;
      } else if (this.done) {
        // Keep returning the final STREAM-END token.
        this.tokens.push(this.last as Token);
        return;
      }
      this.fetchNext();
    }
  }

  private push(t: Token): void {
    this.tokens.push(t);
    this.last = t;
  }

  private nextPossibleKey(): number {
    let min = -1;
    for (const k of this.keys) if (k !== null && (min < 0 || k.tokenNumber < min)) min = k.tokenNumber;
    return min;
  }

  private get column(): number {
    return this.pos - this.lineStart;
  }

  private ch(offset = 0): number {
    return this.text.charCodeAt(this.pos + offset);
  }

  private error(message: string, start = this.pos, end = Math.min(start + 1, this.len)): YamlError {
    return new YamlError(message, start, end);
  }

  private consumeBreak(): void {
    const c = this.text.charCodeAt(this.pos);
    if (c === CR && this.text.charCodeAt(this.pos + 1) === LF) this.pos += 2;
    else this.pos++;
    this.line++;
    this.lineStart = this.pos;
  }

  // ---------------------------------------------------------------------------
  // Fetching

  private fetchNext(): void {
    if (!this.streamStarted) {
      this.streamStarted = true;
      if (this.text.charCodeAt(0) === 0xfeff) this.pos = this.lineStart = 1;
      this.push(new Token(T.StreamStart, this.pos, this.pos));
      return;
    }
    this.scanToNextToken();
    this.staleKeys();
    const column = this.column;
    this.unwindIndent(column);

    const c = this.ch();
    if (c !== c) return this.fetchStreamEnd();

    const tabLead = this.flowLevel === 0 && this.leadingTab();

    if (column === 0) {
      if (c === PERCENT) return this.fetchDirective();
      if (c === DASH && this.atDocMarker(DASH)) return this.fetchDocIndicator(T.DocStart);
      if (c === DOT && this.atDocMarker(DOT)) return this.fetchDocIndicator(T.DocEnd);
    }

    const n = this.ch(1);
    const adjacent = this.adjacentValueAllowed;
    this.adjacentValueAllowed = false;
    switch (c) {
      case LBRACKET:
        return this.fetchFlowStart(T.FlowSeqStart);
      case LBRACE:
        return this.fetchFlowStart(T.FlowMapStart);
      case RBRACKET:
        return this.fetchFlowEnd(T.FlowSeqEnd);
      case RBRACE:
        return this.fetchFlowEnd(T.FlowMapEnd);
      case COMMA:
        return this.fetchFlowEntry();
      case DASH:
        if (isBlankZ(n)) return this.fetchBlockEntry(tabLead);
        break;
      case QUESTION:
        if (isBlankZ(n)) return this.fetchKey(tabLead);
        break;
      case COLON:
        if (isBlankZ(n) || (this.flowLevel > 0 && (isFlowIndicator(n) || adjacent))) return this.fetchValue(tabLead);
        break;
      case STAR:
        return this.fetchAnchor(T.Alias);
      case AMP:
        return this.fetchAnchor(T.Anchor);
      case BANG:
        return this.fetchTag();
      case PIPE:
      case GT:
        if (this.flowLevel === 0) return this.fetchBlockScalar(tabLead);
        break;
      case SQUOTE:
        return this.fetchFlowScalar(false);
      case DQUOTE:
        return this.fetchFlowScalar(true);
    }
    if (this.checkPlain(c, n)) return this.fetchPlain(tabLead);

    if (c === AT || c === BACKTICK) {
      throw this.error(`${describe(c)} is reserved in YAML and can't start a plain value; quote the value`);
    }
    if (c === TAB) throw this.error("Tabs can't be used for indentation");
    if ((c === PIPE || c === GT) && this.flowLevel > 0) {
      throw this.error(`Block scalars (${describe(c)}) can't be used inside a flow collection`);
    }
    if (c === HASH) throw this.error("A comment must be separated from the content before it by whitespace");
    throw this.error(`Unexpected ${describe(c)}`);
  }

  /** Does the whitespace run right before `p` (on the same line) contain a tab? */
  private tabBefore(p: number): boolean {
    for (let i = p - 1; i >= this.lineStart; i--) {
      const c = this.text.charCodeAt(i);
      if (c === TAB) return true;
      if (c !== SPACE) return false;
    }
    return false;
  }

  /** Is the current token preceded on its line only by whitespace that includes a tab? */
  private leadingTab(): boolean {
    let tab = false;
    for (let i = this.lineStart; i < this.pos; i++) {
      const c = this.text.charCodeAt(i);
      if (c === TAB) tab = true;
      else if (c !== SPACE) return false;
    }
    return tab;
  }

  private checkPlain(c: number, n: number): boolean {
    // ns-plain-first: not an indicator, or '-', '?', ':' followed by a "safe" character.
    if (isBlankZ(c)) return false;
    switch (c) {
      case DASH:
      case QUESTION:
      case COLON:
        return !isBlankZ(n) && !(this.flowLevel > 0 && isFlowIndicator(n));
      case COMMA:
      case LBRACKET:
      case RBRACKET:
      case LBRACE:
      case RBRACE:
      case HASH:
      case AMP:
      case STAR:
      case BANG:
      case PIPE:
      case GT:
      case SQUOTE:
      case DQUOTE:
      case PERCENT:
      case AT:
      case BACKTICK:
        return false;
    }
    return true;
  }

  private atDocMarker(c: number): boolean {
    const t = this.text;
    const p = this.pos;
    return (
      p === this.lineStart &&
      t.charCodeAt(p) === c &&
      t.charCodeAt(p + 1) === c &&
      t.charCodeAt(p + 2) === c &&
      isBlankZ(t.charCodeAt(p + 3))
    );
  }

  private scanToNextToken(): void {
    for (;;) {
      let c = this.ch();
      while (c === SPACE || c === TAB) {
        this.pos++;
        c = this.ch();
      }
      if (c === HASH) {
        const p = this.pos;
        if (p > this.lineStart || p > 0) {
          const prev = this.text.charCodeAt(p - 1);
          if (p !== this.lineStart && !isWhite(prev) && !isBreak(prev)) {
            throw this.error("A comment must be separated from the content before it by whitespace");
          }
        }
        while (!isBreakZ(c)) {
          this.pos++;
          c = this.ch();
        }
      }
      if (isBreak(c)) {
        this.consumeBreak();
        if (this.flowLevel === 0) this.allowSimpleKey = true;
        continue;
      }
      break;
    }
    // Flow content spanning lines must stay indented inside its block parent.
    if (this.flowLevel > 0 && this.pos < this.len && this.onlyWhitespaceBefore() && this.firstNonSpaceColumn() <= this.indent) {
      if (this.text.charCodeAt(this.lineStart + this.firstNonSpaceColumn()) === TAB) {
        throw this.error("Tabs can't be used for indentation");
      }
      this.underIndentedFlow();
    }
  }

  private underIndentedFlow(): void {
    if (this.underIndented.some((u) => u.what === "collection" && u.pos >= this.flowStart)) return;
    this.underIndented.push({ what: "collection", pos: this.pos, end: Number.POSITIVE_INFINITY });
  }

  private onlyWhitespaceBefore(): boolean {
    for (let i = this.lineStart; i < this.pos; i++) {
      const c = this.text.charCodeAt(i);
      if (c !== SPACE && c !== TAB) return false;
    }
    return true;
  }

  // ---------------------------------------------------------------------------
  // Simple keys and indentation

  private staleKeys(): void {
    for (let level = 0; level < this.keys.length; level++) {
      const k = this.keys[level];
      if (k == null) continue;
      // Implicit keys are single-line, except inside a flow mapping.
      if ((k.line !== this.line && !this.flowIsMap[level]) || this.pos - k.pos > MAX_KEY_LENGTH) {
        if (k.required) {
          throw new YamlError("Expected ':' after mapping key", k.pos, k.pos + 1);
        }
        this.keys[level] = null;
      }
    }
  }

  private saveSimpleKey(tabLead: boolean): void {
    const required = this.flowLevel === 0 && this.indent === this.column;
    if (this.allowSimpleKey) {
      this.removeSimpleKey();
      this.keys[this.flowLevel] = {
        tokenNumber: this.taken + (this.tokens.length - this.head),
        required,
        pos: this.pos,
        line: this.line,
        column: this.column,
        tabLead,
      };
    }
  }

  private removeSimpleKey(): void {
    const k = this.keys[this.flowLevel];
    if (k != null) {
      if (k.required) throw new YamlError("Expected ':' after mapping key", k.pos, k.pos + 1);
      this.keys[this.flowLevel] = null;
    }
  }

  private unwindIndent(column: number): void {
    if (this.flowLevel > 0) return;
    while (this.indent > column) {
      this.indent = this.indents.pop() as number;
      this.push(new Token(T.BlockEnd, this.pos, this.pos));
    }
  }

  private addIndent(column: number): boolean {
    if (this.indent < column) {
      this.indents.push(this.indent);
      this.indent = column;
      return true;
    }
    return false;
  }

  // ---------------------------------------------------------------------------
  // Fetchers

  private fetchStreamEnd(): void {
    this.unwindIndent(-1);
    this.removeSimpleKey();
    this.allowSimpleKey = false;
    if (this.flowLevel > 0) throw this.error("Unexpected end of file inside a flow collection: missing ']' or '}'");
    this.push(new Token(T.StreamEnd, this.pos, this.pos));
    this.done = true;
  }

  private fetchDirective(): void {
    this.unwindIndent(-1);
    this.removeSimpleKey();
    this.allowSimpleKey = false;
    this.push(this.scanDirective());
  }

  private fetchDocIndicator(type: TokenType): void {
    if (this.flowLevel > 0) throw this.error("Document marker inside a flow collection: missing ']' or '}'");
    this.unwindIndent(-1);
    this.removeSimpleKey();
    this.allowSimpleKey = false;
    const start = this.pos;
    this.pos += 3;
    this.push(new Token(type, start, this.pos));
    if (type === T.DocEnd) {
      // Only whitespace and a comment may follow '...' on its line.
      let c = this.ch();
      while (isWhite(c)) c = this.text.charCodeAt(++this.pos);
      if (!isBreakZ(c) && c !== HASH) throw this.error("Content can't follow the '...' document end marker on the same line");
    }
  }

  private fetchFlowStart(type: TokenType): void {
    this.saveSimpleKey(false);
    if (this.flowLevel === 0) this.flowStart = this.pos;
    this.flowLevel++;
    this.keys.push(null);
    this.flowIsMap.push(type === T.FlowMapStart);
    this.allowSimpleKey = true;
    const t = new Token(type, this.pos, this.pos + 1);
    this.pos++;
    this.push(t);
  }

  private fetchFlowEnd(type: TokenType): void {
    if (this.flowLevel === 0) {
      throw this.error(`Unexpected ${describe(this.ch())}: no flow collection is open`);
    }
    this.removeSimpleKey();
    this.keys.pop();
    this.flowIsMap.pop();
    this.flowLevel--;
    if (this.flowLevel === 0) for (const u of this.underIndented) if (u.what === "collection" && u.pos >= this.flowStart) u.end = this.pos + 1;
    this.allowSimpleKey = false;
    const t = new Token(type, this.pos, this.pos + 1);
    this.pos++;
    this.push(t);
    this.adjacentValueAllowed = true;
  }

  private fetchFlowEntry(): void {
    if (this.flowLevel === 0) throw this.error("Unexpected ',' outside a flow collection; quote the value if it contains a comma");
    this.allowSimpleKey = true;
    this.removeSimpleKey();
    const t = new Token(T.FlowEntry, this.pos, this.pos + 1);
    this.pos++;
    this.push(t);
  }

  private fetchBlockEntry(tabLead: boolean): void {
    if (this.flowLevel === 0) {
      if (!this.allowSimpleKey) throw this.error("A sequence entry ('- ') isn't allowed here; start it on a new line");
      if (tabLead) throw this.error("Tabs can't be used for indentation");
      if (this.indent < this.column && this.tabBefore(this.pos)) throw this.error("Tabs can't be used for indentation");
      if (this.addIndent(this.column)) this.push(new Token(T.BlockSeqStart, this.pos, this.pos));
    } else {
      throw this.error("Block sequence entries ('- ') can't be used inside a flow collection");
    }
    this.allowSimpleKey = true;
    this.removeSimpleKey();
    const t = new Token(T.BlockEntry, this.pos, this.pos + 1);
    this.pos++;
    this.push(t);
  }

  private fetchKey(tabLead: boolean): void {
    if (this.flowLevel === 0) {
      if (!this.allowSimpleKey) throw this.error("A mapping key ('? ') isn't allowed here");
      if (tabLead) throw this.error("Tabs can't be used for indentation");
      if (this.indent < this.column && this.tabBefore(this.pos)) throw this.error("Tabs can't be used for indentation");
      if (this.addIndent(this.column)) this.push(new Token(T.BlockMapStart, this.pos, this.pos));
    }
    this.allowSimpleKey = this.flowLevel === 0;
    this.removeSimpleKey();
    const t = new Token(T.Key, this.pos, this.pos + 1);
    this.pos++;
    this.push(t);
  }

  private fetchValue(tabLead: boolean): void {
    const k = this.keys[this.flowLevel];
    if (k != null) {
      this.keys[this.flowLevel] = null;
      const index = this.head + (k.tokenNumber - this.taken);
      const key = new Token(T.Key, k.pos, k.pos);
      this.tokens.splice(index, 0, key);
      if (this.flowLevel === 0) {
        if (k.tabLead) throw new YamlError("Tabs can't be used for indentation", k.pos, k.pos + 1);
        if (this.indent < k.column && this.tabBefore(k.pos)) {
          throw new YamlError("Tabs can't be used for indentation", k.pos, k.pos + 1);
        }
        if (this.addIndent(k.column)) {
          this.tokens.splice(index, 0, new Token(T.BlockMapStart, k.pos, k.pos));
        }
      }
      this.allowSimpleKey = false;
    } else {
      if (this.flowLevel === 0) {
        if (!this.allowSimpleKey) {
          throw this.error("A mapping value (': ') isn't allowed here; quote the value if it contains ': '");
        }
        if (tabLead) throw this.error("Tabs can't be used for indentation");
        if (this.addIndent(this.column)) this.push(new Token(T.BlockMapStart, this.pos, this.pos));
      }
      this.allowSimpleKey = this.flowLevel === 0;
      this.removeSimpleKey();
    }
    const t = new Token(T.Value, this.pos, this.pos + 1);
    this.pos++;
    this.push(t);
  }

  private fetchAnchor(type: TokenType): void {
    this.saveSimpleKey(false);
    this.allowSimpleKey = false;
    const start = this.pos;
    this.pos++;
    let c = this.ch();
    while (!isBlankZ(c) && !isFlowIndicator(c)) c = this.text.charCodeAt(++this.pos);
    if (this.pos === start + 1) {
      throw this.error(`Expected a name after '${type === T.Alias ? "*" : "&"}'`, start);
    }
    const t = new Token(type, start, this.pos);
    t.value = this.text.slice(start + 1, this.pos);
    this.push(t);
  }

  private fetchTag(): void {
    this.saveSimpleKey(false);
    this.allowSimpleKey = false;
    const start = this.pos;
    let handle: string;
    let suffix: string;
    const n = this.ch(1);
    if (n === LT) {
      // Verbatim tag !<...>
      this.pos += 2;
      suffix = this.scanUri(true);
      if (this.ch() !== GT) throw this.error("Expected '>' to close the verbatim tag");
      if (suffix.length === 0) throw this.error("A verbatim tag can't be empty", start);
      this.pos++;
      handle = "";
    } else if (isBlankZ(n) || (this.flowLevel > 0 && isFlowIndicator(n))) {
      // Non-specific tag '!'
      this.pos++;
      handle = "!";
      suffix = "";
    } else {
      // Find out whether this is !handle!suffix or !suffix.
      let i = 1;
      let useHandle = false;
      for (;;) {
        const c = this.ch(i);
        if (isBlankZ(c) || isFlowIndicator(c)) break;
        if (c === BANG) {
          useHandle = true;
          break;
        }
        i++;
      }
      if (useHandle) {
        const p = this.pos;
        this.pos++;
        while (isWordChar(this.ch())) this.pos++;
        if (this.ch() !== BANG) throw this.error("Tag handles may only contain letters, digits and '-'");
        this.pos++;
        handle = this.text.slice(p, this.pos);
      } else {
        handle = "!";
        this.pos++;
      }
      suffix = this.scanUri(false);
      if (suffix.length === 0 && handle !== "!") throw this.error("Expected a tag name after the tag handle", start);
    }
    const c = this.ch();
    if (!isBlankZ(c) && !(this.flowLevel > 0 && isFlowIndicator(c))) {
      throw this.error(`Expected whitespace after the tag, found ${describe(c)}`);
    }
    const t = new Token(T.Tag, start, this.pos);
    t.value = handle;
    t.suffix = suffix;
    this.push(t);
  }

  /** Scan URI characters with %-escapes; returns the decoded string. */
  private scanUri(verbatim: boolean): string {
    let out = "";
    let segStart = this.pos;
    for (;;) {
      const c = this.ch();
      if (c === PERCENT) {
        out += this.text.slice(segStart, this.pos);
        const bytes: number[] = [];
        while (this.ch() === PERCENT) {
          const h = hexValue(this.ch(1));
          const l = hexValue(this.ch(2));
          if (h < 0 || l < 0) throw this.error("Invalid %-escape in tag");
          bytes.push(h * 16 + l);
          this.pos += 3;
        }
        out += decodeUtf8(bytes);
        segStart = this.pos;
        continue;
      }
      if (verbatim ? isUriChar(c) && c !== GT : isUriChar(c) && c !== BANG && !isFlowIndicator(c)) {
        this.pos++;
        continue;
      }
      break;
    }
    return out + this.text.slice(segStart, this.pos);
  }

  private scanDirective(): Token {
    const start = this.pos;
    this.pos++;
    let c = this.ch();
    const nameStart = this.pos;
    while (!isBlankZ(c)) c = this.text.charCodeAt(++this.pos);
    const name = this.text.slice(nameStart, this.pos);
    if (name.length === 0) throw this.error("Expected a directive name after '%'", start);
    let t: Token;
    if (name === "YAML") {
      this.skipWhite(true);
      const vStart = this.pos;
      while (isDigit(this.ch())) this.pos++;
      if (this.ch() !== DOT || this.pos === vStart) throw this.error("Expected a version like 1.2 after %YAML");
      this.pos++;
      const minorStart = this.pos;
      while (isDigit(this.ch())) this.pos++;
      if (this.pos === minorStart) throw this.error("Expected a version like 1.2 after %YAML");
      t = new Token(T.YamlDirective, start, this.pos);
      t.value = this.text.slice(vStart, this.pos);
    } else if (name === "TAG") {
      this.skipWhite(true);
      const hStart = this.pos;
      if (this.ch() !== BANG) throw this.error("Expected a tag handle starting with '!'");
      this.pos++;
      if (this.ch() !== SPACE && this.ch() !== TAB) {
        while (isWordChar(this.ch())) this.pos++;
        if (this.ch() !== BANG) throw this.error("Tag handles may only contain letters, digits and '-'");
        this.pos++;
      }
      const handle = this.text.slice(hStart, this.pos);
      this.skipWhite(true);
      const pStart = this.pos;
      // Prefix: '!' local prefix or a URI
      let pc = this.ch();
      while (!isBlankZ(pc)) pc = this.text.charCodeAt(++this.pos);
      if (this.pos === pStart) throw this.error("Expected a tag prefix after the tag handle");
      t = new Token(T.TagDirective, start, this.pos);
      t.value = handle;
      t.suffix = this.text.slice(pStart, this.pos);
    } else {
      // Reserved directive: skip its parameters.
      while (!isBreakZ(this.ch()) && !(this.ch() === HASH && isWhite(this.text.charCodeAt(this.pos - 1)))) this.pos++;
      t = new Token(T.ReservedDirective, start, this.pos);
      t.value = name;
    }
    // Trailing whitespace and comment, then a line break.
    while (isWhite(this.ch())) this.pos++;
    if (this.ch() === HASH) {
      if (!isWhite(this.text.charCodeAt(this.pos - 1))) {
        throw this.error("A comment must be separated from the content before it by whitespace");
      }
      while (!isBreakZ(this.ch())) this.pos++;
    }
    if (!isBreakZ(this.ch())) throw this.error(`Unexpected ${describe(this.ch())} after the directive`);
    return t;
  }

  private skipWhite(required: boolean): void {
    if (required && !isWhite(this.ch())) throw this.error("Expected whitespace");
    while (isWhite(this.ch())) this.pos++;
  }

  private fetchFlowScalar(double: boolean): void {
    this.saveSimpleKey(this.flowLevel === 0 && this.leadingTab());
    this.allowSimpleKey = false;
    this.push(this.scanFlowScalar(double));
    this.adjacentValueAllowed = true;
  }

  private fetchPlain(tabLead: boolean): void {
    this.saveSimpleKey(tabLead);
    this.allowSimpleKey = false;
    this.push(this.scanPlain());
  }

  private fetchBlockScalar(tabLead: boolean): void {
    if (tabLead && this.column <= this.indent) throw this.error("Tabs can't be used for indentation");
    this.allowSimpleKey = true;
    this.removeSimpleKey();
    this.push(this.scanBlockScalar());
  }

  // ---------------------------------------------------------------------------
  // Scalars

  private scanPlain(): Token {
    const text = this.text;
    const start = this.pos;
    const indent = this.indent + 1;
    const flow = this.flowLevel > 0;
    let end = start;
    let value = "";
    let sep = "";
    let first = true;
    for (;;) {
      if (this.ch() === HASH) break;
      let p = this.pos;
      for (;;) {
        const c = text.charCodeAt(p);
        if (c === SPACE || c === TAB || c === LF || c === CR || c !== c) break;
        if (c === COLON) {
          const n = text.charCodeAt(p + 1);
          if (isBlankZ(n) || (flow && isFlowIndicator(n))) break;
        } else if (flow && isFlowIndicator(c)) break;
        p++;
      }
      if (p === this.pos) break;
      const chunk = text.slice(this.pos, p);
      value = first ? chunk : value + sep + chunk;
      first = false;
      this.pos = p;
      end = p;
      const s = this.scanPlainSpaces(indent, start);
      if (s === undefined) break;
      sep = s;
      if (s.length === 0 || this.ch() === HASH) break;
      if (!flow && this.column < indent) break;
    }
    const t = new Token(T.Scalar, start, end);
    t.value = value;
    t.style = S.Plain;
    return t;
  }

  /**
   * Whitespace and line breaks inside a plain scalar. Returns the folded
   * separator ("" when no whitespace), or undefined when the scalar must end
   * (document marker).
   */
  private scanPlainSpaces(indent: number, scalarStart: number): string | undefined {
    const text = this.text;
    const wsStart = this.pos;
    let c = text.charCodeAt(this.pos);
    while (c === SPACE || c === TAB) c = text.charCodeAt(++this.pos);
    if (!isBreak(c)) return text.slice(wsStart, this.pos);

    // Line folding.
    this.consumeBreak();
    this.allowSimpleKey = true;
    if (this.atDocMarker(DASH) || this.atDocMarker(DOT)) return undefined;
    let breaks = 0;
    for (;;) {
      c = text.charCodeAt(this.pos);
      while (c === SPACE || (c === TAB && !this.tabEndsIndent(indent))) c = text.charCodeAt(++this.pos);
      if (isBreak(c)) {
        this.consumeBreak();
        breaks++;
        if (this.atDocMarker(DASH) || this.atDocMarker(DOT)) return undefined;
        continue;
      }
      break;
    }
    if (this.flowLevel > 0 && c === c && this.column <= this.indent && !isBreakZ(c)) {
      this.underIndentedFlow();
    }
    void scalarStart;
    return breaks === 0 ? " " : "\n".repeat(breaks);
  }

  /** In block context, a tab before the indentation is reached is not allowed. */
  private tabEndsIndent(indent: number): boolean {
    return this.flowLevel === 0 && this.column < indent;
  }

  private scanFlowScalar(double: boolean): Token {
    const text = this.text;
    const start = this.pos;
    const quote = double ? DQUOTE : SQUOTE;
    this.pos++;
    let out = "";
    let underIndented: { what: "string"; pos: number; end: number } | undefined;
    for (;;) {
      // Non-whitespace run
      let seg = this.pos;
      for (;;) {
        const c = text.charCodeAt(this.pos);
        if (c !== c) {
          throw new YamlError(
            double ? "Unclosed double-quoted string" : "Unclosed single-quoted string",
            start,
            start + 1,
          );
        }
        if (c === quote) {
          if (!double && text.charCodeAt(this.pos + 1) === SQUOTE) {
            out += text.slice(seg, this.pos + 1);
            this.pos += 2;
            seg = this.pos;
            continue;
          }
          break;
        }
        if (double && c === BACKSLASH) {
          out += text.slice(seg, this.pos);
          out += this.scanEscape();
          seg = this.pos;
          continue;
        }
        if (c === SPACE || c === TAB || c === LF || c === CR) break;
        this.pos++;
      }
      out += text.slice(seg, this.pos);
      let c = text.charCodeAt(this.pos);
      if (c === quote) {
        this.pos++;
        break;
      }
      // Whitespace
      const wsStart = this.pos;
      while (c === SPACE || c === TAB) c = text.charCodeAt(++this.pos);
      if (isBreak(c)) {
        let breaks = 0;
        for (;;) {
          this.consumeBreak();
          if (this.atDocMarker(DASH) || this.atDocMarker(DOT)) {
            throw this.error("Document marker inside a quoted string; is a closing quote missing?", start);
          }
          c = text.charCodeAt(this.pos);
          while (c === SPACE || c === TAB) c = text.charCodeAt(++this.pos);
          if (isBreak(c)) {
            breaks++;
            continue;
          }
          break;
        }
        if (c !== c) {
          throw new YamlError(double ? "Unclosed double-quoted string" : "Unclosed single-quoted string", start, start + 1);
        }
        if (this.flowLevel === 0 && this.firstNonSpaceColumn() <= this.indent) {
          if (text.charCodeAt(this.lineStart + this.firstNonSpaceColumn()) === TAB) throw this.error("Tabs can't be used for indentation");
          if (underIndented === undefined) this.underIndented.push((underIndented = { what: "string", pos: this.pos, end: Number.POSITIVE_INFINITY }));
        }
        out += breaks === 0 ? " " : "\n".repeat(breaks);
      } else if (c !== c) {
        throw new YamlError(double ? "Unclosed double-quoted string" : "Unclosed single-quoted string", start, start + 1);
      } else {
        out += text.slice(wsStart, this.pos);
      }
    }
    if (underIndented !== undefined) underIndented.end = this.pos;
    const t = new Token(T.Scalar, start, this.pos);
    t.value = out;
    t.style = double ? S.Double : S.Single;
    return t;
  }

  /** Column of the first non-space character on the current line (spaces only count as indentation). */
  private firstNonSpaceColumn(): number {
    let i = this.lineStart;
    while (this.text.charCodeAt(i) === SPACE) i++;
    return i - this.lineStart;
  }

  private scanEscape(): string {
    const text = this.text;
    const start = this.pos;
    const c = text.charCodeAt(this.pos + 1);
    this.pos += 2;
    switch (c) {
      case 48:
        return "\0";
      case 97:
        return "\x07";
      case 98:
        return "\b";
      case 116:
      case TAB:
        return "\t";
      case 110:
        return "\n";
      case 118:
        return "\v";
      case 102:
        return "\f";
      case 114:
        return "\r";
      case 101:
        return "\x1b";
      case SPACE:
        return " ";
      case DQUOTE:
        return '"';
      case 47:
        return "/";
      case BACKSLASH:
        return "\\";
      case 78:
        return "\x85";
      case 95:
        return "\xa0";
      case 76:
        return "\u2028";
      case 80:
        return "\u2029";
      case 120:
        return this.scanHexEscape(2, start);
      case 117:
        return this.scanHexEscape(4, start);
      case 85:
        return this.scanHexEscape(8, start);
      case LF:
      case CR: {
        // Escaped line break: join lines without a space; empty lines become newlines.
        this.pos--;
        this.consumeBreak();
        let out = "";
        for (;;) {
          let d = text.charCodeAt(this.pos);
          while (d === SPACE || d === TAB) d = text.charCodeAt(++this.pos);
          if (isBreak(d)) {
            this.consumeBreak();
            out += "\n";
            continue;
          }
          break;
        }
        return out;
      }
    }
    throw new YamlError(`Invalid escape sequence '\\${c === c ? String.fromCharCode(c) : ""}' in double-quoted string`, start, start + 2);
  }

  private scanHexEscape(digits: number, start: number): string {
    let v = 0;
    for (let i = 0; i < digits; i++) {
      const h = hexValue(this.text.charCodeAt(this.pos + i));
      if (h < 0) throw new YamlError(`Expected ${digits} hex digits in the escape sequence`, start, this.pos + i + 1);
      v = v * 16 + h;
    }
    this.pos += digits;
    if (v > 0x10ffff) throw new YamlError("Escape sequence is not a valid Unicode code point", start, this.pos);
    return String.fromCodePoint(v);
  }

  private scanBlockScalar(): Token {
    const text = this.text;
    const start = this.pos;
    const folded = this.ch() === GT;
    this.pos++;

    // Header: chomping indicator and indentation indicator, in either order.
    let chomp = 0; // 0 clip, 1 keep, -1 strip
    let increment = 0;
    let c = this.ch();
    if (c === PLUS || c === DASH) {
      chomp = c === PLUS ? 1 : -1;
      c = text.charCodeAt(++this.pos);
      if (isDigit(c)) {
        if (c === 48) throw this.error("The indentation indicator must be 1–9");
        increment = c - 48;
        c = text.charCodeAt(++this.pos);
      }
    } else if (isDigit(c)) {
      if (c === 48) throw this.error("The indentation indicator must be 1–9");
      increment = c - 48;
      c = text.charCodeAt(++this.pos);
      if (c === PLUS || c === DASH) {
        chomp = c === PLUS ? 1 : -1;
        c = text.charCodeAt(++this.pos);
      }
    }
    let headerEnd = this.pos;
    while (isWhite(c)) c = text.charCodeAt(++this.pos);
    if (c === HASH) {
      if (this.pos === headerEnd) throw this.error("A comment must be separated from the content before it by whitespace");
      while (!isBreakZ(c)) c = text.charCodeAt(++this.pos);
    }
    if (!isBreakZ(c)) throw this.error(`Expected a line break after the block scalar header, found ${describe(c)}`);
    headerEnd = Math.max(headerEnd, start + 1);
    if (!isBreak(c)) {
      // The header is the last line of the file: the scalar is empty.
      const t = new Token(T.Scalar, start, headerEnd);
      t.style = folded ? S.Folded : S.Literal;
      return t;
    }
    this.consumeBreak();

    const parentIndent = this.indent;
    // A top-level block scalar may have its content at column 0 (YAML 1.2).
    const minIndent = parentIndent < 0 ? 0 : parentIndent + 1;
    let indent: number;
    let breaks: number;
    if (increment > 0) {
      indent = (parentIndent < 0 ? 0 : parentIndent) + increment;
      breaks = this.scanBlockBreaks(indent);
    } else {
      // Auto-detect from the first non-empty line; leading empty lines can't be more indented.
      breaks = 0;
      let maxEmpty = 0;
      let maxEmptyPos = this.pos;
      for (;;) {
        let d = this.ch();
        while (d === SPACE) d = text.charCodeAt(++this.pos);
        if (isBreak(d)) {
          if (this.column > maxEmpty) {
            maxEmpty = this.column;
            maxEmptyPos = this.lineStart;
          }
          this.consumeBreak();
          breaks++;
          continue;
        }
        break;
      }
      if (this.pos === this.len && this.pos > this.lineStart) {
        // A last line of spaces without a line break still counts as a line.
        if (this.column > maxEmpty) maxEmpty = this.column;
        breaks++;
      }
      const d = this.ch();
      if (d === TAB && this.column < minIndent) throw this.error("Tabs can't be used for indentation");
      const contentColumn = d === d ? this.column : 0;
      if (d === d && contentColumn >= minIndent && maxEmpty > contentColumn) {
        throw new YamlError(
          "Leading empty lines of a block scalar can't be indented more than its first line of content",
          maxEmptyPos,
          maxEmptyPos + maxEmpty,
        );
      }
      indent = Math.max(minIndent, maxEmpty, d === d ? contentColumn : 0);
    }

    // Content lines (PyYAML's algorithm).
    let out = "";
    let contentEnd = headerEnd;
    let lineBreak = "";
    while (this.column === indent && this.pos < this.len && !this.atTopLevelMarker(indent)) {
      out += "\n".repeat(breaks);
      const lead = this.ch();
      const leadingNonSpace = lead !== SPACE && lead !== TAB;
      let e = this.pos;
      while (!isBreakZ(text.charCodeAt(e))) e++;
      out += text.slice(this.pos, e);
      contentEnd = e;
      this.pos = e;
      if (isBreak(this.ch())) this.consumeBreak();
      // A last line without a line break still ends with one.
      lineBreak = "\n";
      breaks = this.scanBlockBreaks(indent);
      const n = this.ch();
      if (this.column === indent && n === n && !this.atTopLevelMarker(indent)) {
        if (folded && lineBreak === "\n" && leadingNonSpace && n !== SPACE && n !== TAB) {
          if (breaks === 0) out += " ";
        } else {
          out += lineBreak;
        }
      } else {
        break;
      }
    }
    if (chomp !== -1) out += lineBreak;
    if (chomp === 1) out += "\n".repeat(breaks);

    const t = new Token(T.Scalar, start, contentEnd > headerEnd ? contentEnd : headerEnd);
    t.value = out;
    t.style = folded ? S.Folded : S.Literal;
    return t;
  }

  /** At column 0, '---' and '...' end a top-level block scalar. */
  private atTopLevelMarker(indent: number): boolean {
    return indent === 0 && (this.atDocMarker(DASH) || this.atDocMarker(DOT));
  }

  /** Skip indentation and count empty lines inside a block scalar. */
  private scanBlockBreaks(indent: number): number {
    let breaks = 0;
    while (this.column < indent && this.ch() === SPACE) this.pos++;
    while (isBreak(this.ch())) {
      this.consumeBreak();
      breaks++;
      while (this.column < indent && this.ch() === SPACE) this.pos++;
    }
    if (this.pos === this.len && this.pos > this.lineStart) breaks++;
    return breaks;
  }
}

function decodeUtf8(bytes: number[]): string {
  let out = "";
  for (let i = 0; i < bytes.length; ) {
    const b = bytes[i] as number;
    let cp: number;
    let n: number;
    if (b < 0x80) {
      cp = b;
      n = 1;
    } else if (b >= 0xc0 && b < 0xe0) {
      cp = b & 0x1f;
      n = 2;
    } else if (b >= 0xe0 && b < 0xf0) {
      cp = b & 0x0f;
      n = 3;
    } else {
      cp = b & 0x07;
      n = 4;
    }
    for (let j = 1; j < n; j++) cp = (cp << 6) | ((bytes[i + j] ?? 0) & 0x3f);
    out += String.fromCodePoint(cp);
    i += n;
  }
  return out;
}
