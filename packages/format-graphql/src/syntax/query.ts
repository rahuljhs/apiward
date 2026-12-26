/**
 * Parser for what clients send (GraphQL spec, September 2025, §2 "Language"): operations and fragments.
 * It keeps what is needed to compare a request with its answer, and no positions.
 */
import { Lexer, SyntaxError, type Token } from "./lexer.ts";

/** A value in a query. Texts and numbers are kept only where a check needs them. */
export type Literal =
  | { readonly kind: "null" }
  | { readonly kind: "boolean"; readonly value: boolean }
  | { readonly kind: "int"; readonly value: number }
  | { readonly kind: "float"; readonly value: number }
  | { readonly kind: "string" }
  | { readonly kind: "enum"; readonly value: string }
  | { readonly kind: "variable"; readonly name: string }
  | { readonly kind: "list"; readonly items: readonly Literal[] }
  | { readonly kind: "object"; readonly fields: readonly (readonly [name: string, value: Literal])[] };

export type Arguments = readonly (readonly [name: string, value: Literal])[];

export interface Directive {
  readonly name: string;
  readonly args: Arguments;
}

export type Selections = readonly Selection[];

export type Selection =
  | { readonly kind: "field"; readonly key: string; readonly name: string; readonly args: Arguments; readonly directives: readonly Directive[]; readonly selections?: Selections }
  | { readonly kind: "spread"; readonly name: string; readonly directives: readonly Directive[] }
  | { readonly kind: "inline"; readonly on?: string; readonly directives: readonly Directive[]; readonly selections: Selections };

export interface Variable {
  readonly name: string;
  readonly type: string;
  readonly default?: Literal;
}

export interface Operation {
  readonly type: "query" | "mutation" | "subscription";
  readonly name?: string;
  readonly variables: readonly Variable[];
  readonly selections: Selections;
}

export interface Fragment {
  readonly name: string;
  readonly on: string;
  readonly selections: Selections;
}

export interface QueryDocument {
  readonly operations: readonly Operation[];
  readonly fragments: ReadonlyMap<string, Fragment>;
  /** Two fragments have the same name. */
  readonly ambiguous: boolean;
}

/** The query is fine for all we know, and nested so deeply that reading it could overflow the stack. */
export class TooDeep extends Error {}

const MAX_DEPTH = 500;

class QueryParser {
  private readonly lexer: Lexer;
  private tok: Token;

  constructor(text: string) {
    this.lexer = new Lexer(text);
    this.tok = this.lexer.next();
  }

  private advance(): Token {
    const t = this.tok;
    this.tok = this.lexer.next();
    return t;
  }

  private peek(value: string): boolean {
    return this.tok.kind === "punct" && this.tok.value === value;
  }

  private skip(value: string): boolean {
    if (!this.peek(value)) return false;
    this.advance();
    return true;
  }

  /** The message is for nobody: it could have text of the query. */
  private fail(): never {
    throw new SyntaxError("Not GraphQL", this.tok.start, this.tok.end);
  }

  private expect(value: string): void {
    if (!this.skip(value)) this.fail();
  }

  private name(): string {
    if (this.tok.kind !== "name") this.fail();
    return this.advance().value;
  }

  document(): QueryDocument {
    const operations: Operation[] = [];
    const fragments = new Map<string, Fragment>();
    let ambiguous = false;
    do {
      const described = this.tok.kind === "string" || this.tok.kind === "block";
      if (described) this.advance();
      if (!described && this.peek("{")) {
        operations.push({ type: "query", variables: [], selections: this.selections(0) });
        continue;
      }
      const word = this.name();
      if (word === "fragment") {
        const name = this.name();
        if (name === "on") this.fail();
        if (this.name() !== "on") this.fail();
        const on = this.name();
        this.directives();
        if (fragments.has(name)) ambiguous = true;
        fragments.set(name, { name, on, selections: this.selections(0) });
      } else if (word === "query" || word === "mutation" || word === "subscription") {
        const name = this.tok.kind === "name" ? this.name() : undefined;
        const variables = this.variables();
        this.directives();
        operations.push({ type: word, ...(name !== undefined ? { name } : {}), variables, selections: this.selections(0) });
      } else this.fail();
    } while (this.tok.kind !== "eof");
    return { operations, fragments, ambiguous };
  }

  private variables(): Variable[] {
    const out: Variable[] = [];
    if (!this.skip("(")) return out;
    do {
      if (this.tok.kind === "string" || this.tok.kind === "block") this.advance();
      this.expect("$");
      const name = this.name();
      this.expect(":");
      const type = this.type(0);
      const preset = this.skip("=") ? this.value(0) : undefined;
      this.directives();
      out.push({ name, type, ...(preset !== undefined ? { default: preset } : {}) });
    } while (!this.skip(")"));
    return out;
  }

  private type(depth: number): string {
    if (depth > MAX_DEPTH) throw new TooDeep();
    let text: string;
    if (this.skip("[")) {
      text = `[${this.type(depth + 1)}]`;
      this.expect("]");
    } else text = this.name();
    return this.skip("!") ? `${text}!` : text;
  }

  private selections(depth: number): Selections {
    if (depth > MAX_DEPTH) throw new TooDeep();
    this.expect("{");
    const out: Selection[] = [];
    do out.push(this.selection(depth));
    while (!this.skip("}"));
    return out;
  }

  private selection(depth: number): Selection {
    if (this.skip("...")) {
      if (this.tok.kind === "name" && this.tok.value !== "on") return { kind: "spread", name: this.name(), directives: this.directives() };
      const on = this.tok.kind === "name" ? (this.advance(), this.name()) : undefined;
      return { kind: "inline", ...(on !== undefined ? { on } : {}), directives: this.directives(), selections: this.selections(depth + 1) };
    }
    const key = this.name();
    const name = this.skip(":") ? this.name() : key;
    const args = this.args();
    const directives = this.directives();
    return { kind: "field", key, name, args, directives, ...(this.peek("{") ? { selections: this.selections(depth + 1) } : {}) };
  }

  private args(): Arguments {
    const out: [string, Literal][] = [];
    if (!this.skip("(")) return out;
    do {
      const name = this.name();
      this.expect(":");
      out.push([name, this.value(0)]);
    } while (!this.skip(")"));
    return out;
  }

  private directives(): Directive[] {
    const out: Directive[] = [];
    while (this.skip("@")) out.push({ name: this.name(), args: this.args() });
    return out;
  }

  private value(depth: number): Literal {
    if (depth > MAX_DEPTH) throw new TooDeep();
    const t = this.advance();
    switch (t.kind) {
      case "int":
      case "float":
        return { kind: t.kind, value: Number(t.value) };
      case "string":
      case "block":
        return { kind: "string" };
      case "name":
        if (t.value === "null") return { kind: "null" };
        return t.value === "true" || t.value === "false" ? { kind: "boolean", value: t.value === "true" } : { kind: "enum", value: t.value };
      case "punct":
        if (t.value === "$") return { kind: "variable", name: this.name() };
        if (t.value === "[") {
          const items: Literal[] = [];
          while (!this.skip("]")) items.push(this.value(depth + 1));
          return { kind: "list", items };
        }
        if (t.value === "{") {
          const fields: [string, Literal][] = [];
          while (!this.skip("}")) {
            const name = this.name();
            this.expect(":");
            fields.push([name, this.value(depth + 1)]);
          }
          return { kind: "object", fields };
        }
    }
    throw new SyntaxError("Not GraphQL", t.start, t.end);
  }
}

/** Or where it stops being GraphQL. Throws `TooDeep`. */
export function parseQuery(text: string): QueryDocument | { readonly wrongAt: number } {
  try {
    return new QueryParser(text).document();
  } catch (err) {
    if (err instanceof SyntaxError) return { wrongAt: err.start };
    throw err;
  }
}
