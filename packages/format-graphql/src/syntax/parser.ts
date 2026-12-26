/**
 * GraphQL SDL parser (GraphQL spec, September 2025, §3 "Type System").
 *
 * Produces the shared node tree (ADR 0007), keyed by name so JSON pointers are
 * stable when definitions move (baselines, FR-BL-3):
 *
 *   { schema: [SchemaDefinition], schemaExtensions: [...],
 *     types: { Name: TypeDefinition }, typeExtensions: [TypeExtension],
 *     directiveDefinitions: { name: DirectiveDefinition } }
 *
 *   TypeDefinition  { kind, description?, interfaces?, directives?, fields?, inputFields?, values?, members? }
 *   Field           { description?, args?, type: "[String!]!", directives? }
 *   InputValue      { description?, type, default?, directives? }
 *   DirectiveUse    { name, args? }
 *
 * Named-type references are plain strings: GraphQL resolves them by name, not
 * by `$ref`. Strings get style "double"/"literal" (block); enum values in
 * constant values get style "plain", so they stay distinct from strings.
 */
import type { ArrayNode, Diagnostic, Entry, Node, ObjectNode, ParseResult, Range, ScalarNode } from "@apiward/engine";
import { Lexer, SyntaxError, type Token } from "./lexer.ts";

export const DIRECTIVE_LOCATIONS = new Set([
  // executable
  "QUERY",
  "MUTATION",
  "SUBSCRIPTION",
  "FIELD",
  "FRAGMENT_DEFINITION",
  "FRAGMENT_SPREAD",
  "INLINE_FRAGMENT",
  "VARIABLE_DEFINITION",
  // type system
  "SCHEMA",
  "SCALAR",
  "OBJECT",
  "FIELD_DEFINITION",
  "ARGUMENT_DEFINITION",
  "INTERFACE",
  "UNION",
  "ENUM",
  "ENUM_VALUE",
  "INPUT_OBJECT",
  "INPUT_FIELD_DEFINITION",
]);

/** As for JSON and YAML. */
const MAX_DEPTH = 1000;

const TYPE_KEYWORDS: Record<string, string> = {
  scalar: "SCALAR",
  type: "OBJECT",
  interface: "INTERFACE",
  union: "UNION",
  enum: "ENUM",
  input: "INPUT_OBJECT",
};

class Builder {
  readonly file: string;
  constructor(file: string) {
    this.file = file;
  }
  range(start: number, end: number): Range {
    return { file: this.file, start, end };
  }
  str(value: string, start: number, end: number, style: ScalarNode["style"] = "double"): ScalarNode {
    return { kind: "scalar", value, range: this.range(start, end), style };
  }
  scalar(value: string | number | boolean | null, start: number, end: number, style?: ScalarNode["style"]): ScalarNode {
    return style === undefined
      ? { kind: "scalar", value, range: this.range(start, end) }
      : { kind: "scalar", value, range: this.range(start, end), style };
  }
  entry(key: string, keyStart: number, keyEnd: number, value: Node): Entry {
    return { key, keyRange: this.range(keyStart, keyEnd), value };
  }
  obj(entries: Entry[], start: number, end: number): ObjectNode {
    return { kind: "object", entries, range: this.range(start, end) };
  }
  arr(items: Node[], start: number, end: number): ArrayNode {
    return { kind: "array", items, range: this.range(start, end) };
  }
}

export class Parser {
  private readonly lexer: Lexer;
  private readonly b: Builder;
  private tok: Token;
  private prevEnd = 0;
  readonly diagnostics: Diagnostic[] = [];
  private readonly uri: string;

  constructor(text: string, uri: string) {
    this.lexer = new Lexer(text);
    this.b = new Builder(uri);
    this.uri = uri;
    this.tok = this.lexer.next();
  }

  // -- token helpers -------------------------------------------------------

  private advance(): Token {
    const t = this.tok;
    this.prevEnd = t.end;
    this.tok = this.lexer.next();
    return t;
  }

  private peek(value: string): boolean {
    return this.tok.kind === "punct" && this.tok.value === value;
  }

  private peekName(value?: string): boolean {
    return this.tok.kind === "name" && (value === undefined || this.tok.value === value);
  }

  private describe(t: Token): string {
    if (t.kind === "eof") return "the end of the file";
    if (t.kind === "string" || t.kind === "block") return "a string";
    return `"${t.value}"`;
  }

  private fail(expected: string): never {
    throw new SyntaxError(`Expected ${expected}, found ${this.describe(this.tok)}`, this.tok.start, this.tok.end);
  }

  private expect(value: string, what = `"${value}"`): Token {
    if (!this.peek(value)) this.fail(what);
    return this.advance();
  }

  private expectName(what: string): Token {
    if (this.tok.kind !== "name") this.fail(what);
    return this.advance();
  }

  private expectKeyword(word: string): Token {
    if (!this.peekName(word)) this.fail(`"${word}"`);
    return this.advance();
  }

  // -- document ------------------------------------------------------------

  parseDocument(): ObjectNode {
    const schema: Node[] = [];
    const schemaExtensions: Node[] = [];
    const types: Entry[] = [];
    const typeExtensions: Node[] = [];
    const directiveDefinitions: Entry[] = [];
    let definitions = 0;

    while (this.tok.kind !== "eof") {
      definitions++;
      const start = this.tok.start;
      const description = this.parseDescription();
      const t = this.tok;
      if (t.kind === "punct" && t.value === "{") {
        this.skipExecutable(start, "an anonymous query");
        continue;
      }
      if (t.kind !== "name") this.fail("a definition (type, interface, enum, …)");
      switch (t.value) {
        case "schema":
          schema.push(this.parseSchema(start, description, false));
          break;
        case "extend": {
          if (description !== undefined) throw new SyntaxError("Extensions can't have a description", description.range.start, description.range.end);
          this.advance();
          if (this.peekName("schema")) schemaExtensions.push(this.parseSchema(start, undefined, true));
          else if (this.tok.kind === "name" && TYPE_KEYWORDS[this.tok.value] !== undefined) typeExtensions.push(this.parseType(start, undefined, true).node);
          else this.fail("schema, scalar, type, interface, union, enum or input after \"extend\"");
          break;
        }
        case "directive": {
          const { name, nameStart, nameEnd, node } = this.parseDirectiveDefinition(start, description);
          directiveDefinitions.push(this.b.entry(name, nameStart, nameEnd, node));
          break;
        }
        case "query":
        case "mutation":
        case "subscription":
        case "fragment":
          this.skipExecutable(start, t.value === "fragment" ? "a fragment" : `a ${t.value}`);
          break;
        default: {
          if (TYPE_KEYWORDS[t.value] === undefined) this.fail("a definition (type, interface, enum, …)");
          const def = this.parseType(start, description, false);
          types.push(this.b.entry(def.name, def.nameStart, def.nameEnd, def.node));
        }
      }
    }

    const end = this.tok.end;
    if (definitions === 0) {
      this.diagnostics.push({
        ruleId: "graphql/syntax",
        uri: this.uri,
        message: "The file has no definitions; a GraphQL document needs at least one",
        start: 0,
        end: 0,
      });
    }
    const entries: Entry[] = [];
    const add = (key: string, value: Node) => entries.push(this.b.entry(key, value.range.start, value.range.start, value));
    if (schema.length > 0) add("schema", this.b.arr(schema, (schema[0] as Node).range.start, end));
    if (schemaExtensions.length > 0) add("schemaExtensions", this.b.arr(schemaExtensions, (schemaExtensions[0] as Node).range.start, end));
    add("types", this.b.obj(types, types[0]?.keyRange.start ?? 0, end));
    if (typeExtensions.length > 0) add("typeExtensions", this.b.arr(typeExtensions, (typeExtensions[0] as Node).range.start, end));
    if (directiveDefinitions.length > 0) {
      add("directiveDefinitions", this.b.obj(directiveDefinitions, (directiveDefinitions[0] as Entry).keyRange.start, end));
    }
    return this.b.obj(entries, 0, end);
  }

  /** Executable definitions don't belong in a schema file: report and skip them. */
  private skipExecutable(start: number, what: string): void {
    while (!this.peek("{")) {
      if (this.tok.kind === "eof") this.fail('"{"');
      this.advance();
    }
    let depth = 0;
    do {
      if (this.peek("{")) depth++;
      else if (this.peek("}")) depth--;
      else if (this.tok.kind === "eof") this.fail('"}"');
      this.advance();
    } while (depth > 0);
    this.diagnostics.push({
      ruleId: "graphql/executable-definition",
      severity: "warn",
      uri: this.uri,
      message: `This file contains ${what}; schema files may only contain type system definitions`,
      why: "Queries and fragments belong in client documents. Apiward checks schemas, so this definition was skipped.",
      start,
      end: this.prevEnd,
    });
  }

  private parseDescription(): ScalarNode | undefined {
    const t = this.tok;
    if (t.kind === "string" || t.kind === "block") {
      this.advance();
      return this.b.str(t.value, t.start, t.end, t.kind === "block" ? "literal" : "double");
    }
    return undefined;
  }

  // -- schema --------------------------------------------------------------

  private parseSchema(start: number, description: ScalarNode | undefined, extend: boolean): ObjectNode {
    this.expectKeyword("schema");
    const entries: Entry[] = [];
    if (description) entries.push(this.b.entry("description", description.range.start, description.range.end, description));
    const directives = this.parseDirectives();
    if (directives) entries.push(this.b.entry("directives", directives.range.start, directives.range.start, directives));
    if (this.peek("{") || !extend) {
      const open = this.expect("{");
      const ops: Entry[] = [];
      do {
        const op = this.expectName("query, mutation or subscription");
        if (op.value !== "query" && op.value !== "mutation" && op.value !== "subscription") {
          throw new SyntaxError(`"${op.value}" is not an operation type; use query, mutation or subscription`, op.start, op.end);
        }
        this.expect(":");
        const named = this.expectName("a type name");
        ops.push(this.b.entry(op.value, op.start, op.end, this.b.str(named.value, named.start, named.end, "plain")));
      } while (!this.peek("}"));
      const close = this.advance();
      entries.push(this.b.entry("operationTypes", open.start, open.start, this.b.obj(ops, open.start, close.end)));
    } else if (directives === undefined) {
      this.fail('directives or "{" after "extend schema"');
    }
    return this.b.obj(entries, start, this.prevEnd);
  }

  // -- types ---------------------------------------------------------------

  private parseType(
    start: number,
    description: ScalarNode | undefined,
    extend: boolean,
  ): { name: string; nameStart: number; nameEnd: number; node: ObjectNode } {
    const keyword = this.advance();
    const kind = TYPE_KEYWORDS[keyword.value] as string;
    const name = this.expectName(`a ${keyword.value} name`);
    const entries: Entry[] = [];
    const push = (key: string, value: Node) => entries.push(this.b.entry(key, value.range.start, value.range.start, value));
    push("kind", this.b.str(kind, keyword.start, keyword.end, "plain"));
    if (extend) push("name", this.b.str(name.value, name.start, name.end, "plain"));
    if (description) push("description", description);
    let body = false;

    if (kind === "OBJECT" || kind === "INTERFACE") {
      const ifaces = this.parseImplements();
      if (ifaces) {
        push("interfaces", ifaces);
        body = true;
      }
    }
    const directives = this.parseDirectives();
    if (directives) {
      push("directives", directives);
      body = true;
    }
    switch (kind) {
      case "OBJECT":
      case "INTERFACE":
        if (this.peek("{")) {
          push("fields", this.parseFields());
          body = true;
        }
        break;
      case "INPUT_OBJECT":
        if (this.peek("{")) {
          push("inputFields", this.parseInputValues("{", "}", "an input field"));
          body = true;
        }
        break;
      case "ENUM":
        if (this.peek("{")) {
          push("values", this.parseEnumValues());
          body = true;
        }
        break;
      case "UNION":
        if (this.peek("=")) {
          push("members", this.parseUnionMembers());
          body = true;
        }
        break;
    }
    if (extend && !body) {
      this.fail(kind === "SCALAR" ? "directives after the scalar name" : `something to add to ${keyword.value} "${name.value}"`);
    }
    return { name: name.value, nameStart: name.start, nameEnd: name.end, node: this.b.obj(entries, start, this.prevEnd) };
  }

  private parseImplements(): ArrayNode | undefined {
    if (!this.peekName("implements")) return undefined;
    const start = this.advance().start;
    if (this.peek("&")) this.advance();
    const items: Node[] = [];
    for (;;) {
      const n = this.expectName("an interface name");
      items.push(this.b.str(n.value, n.start, n.end, "plain"));
      if (!this.peek("&")) break;
      this.advance();
    }
    return this.b.arr(items, start, this.prevEnd);
  }

  private parseUnionMembers(): ArrayNode {
    const start = this.expect("=").start;
    if (this.peek("|")) this.advance();
    const items: Node[] = [];
    for (;;) {
      const n = this.expectName("a member type name");
      items.push(this.b.str(n.value, n.start, n.end, "plain"));
      if (!this.peek("|")) break;
      this.advance();
    }
    return this.b.arr(items, start, this.prevEnd);
  }

  private parseFields(): ObjectNode {
    const open = this.expect("{");
    const entries: Entry[] = [];
    if (this.peek("}")) this.fail("a field definition (a type body can't be empty)");
    while (!this.peek("}")) {
      const start = this.tok.start;
      const description = this.parseDescription();
      const name = this.expectName("a field name");
      const e: Entry[] = [];
      const push = (key: string, value: Node) => e.push(this.b.entry(key, value.range.start, value.range.start, value));
      if (description) push("description", description);
      if (this.peek("(")) push("args", this.parseInputValues("(", ")", "an argument"));
      this.expect(":");
      push("type", this.parseTypeRef());
      const directives = this.parseDirectives();
      if (directives) push("directives", directives);
      entries.push(this.b.entry(name.value, name.start, name.end, this.b.obj(e, start, this.prevEnd)));
    }
    const close = this.advance();
    return this.b.obj(entries, open.start, close.end);
  }

  private parseInputValues(openChar: string, closeChar: string, what: string): ObjectNode {
    const open = this.expect(openChar);
    const entries: Entry[] = [];
    if (this.peek(closeChar)) this.fail(`${what} definition (the list can't be empty)`);
    while (!this.peek(closeChar)) {
      const start = this.tok.start;
      const description = this.parseDescription();
      const name = this.expectName(`${what} name`);
      const e: Entry[] = [];
      const push = (key: string, value: Node) => e.push(this.b.entry(key, value.range.start, value.range.start, value));
      if (description) push("description", description);
      this.expect(":");
      push("type", this.parseTypeRef());
      if (this.peek("=")) {
        this.advance();
        push("default", this.parseValue());
      }
      const directives = this.parseDirectives();
      if (directives) push("directives", directives);
      entries.push(this.b.entry(name.value, name.start, name.end, this.b.obj(e, start, this.prevEnd)));
    }
    const close = this.advance();
    return this.b.obj(entries, open.start, close.end);
  }

  private parseEnumValues(): ObjectNode {
    const open = this.expect("{");
    const entries: Entry[] = [];
    if (this.peek("}")) this.fail("an enum value (an enum body can't be empty)");
    while (!this.peek("}")) {
      const start = this.tok.start;
      const description = this.parseDescription();
      const name = this.expectName("an enum value");
      if (name.value === "true" || name.value === "false" || name.value === "null") {
        throw new SyntaxError(`"${name.value}" can't be an enum value`, name.start, name.end);
      }
      const e: Entry[] = [];
      const push = (key: string, value: Node) => e.push(this.b.entry(key, value.range.start, value.range.start, value));
      if (description) push("description", description);
      const directives = this.parseDirectives();
      if (directives) push("directives", directives);
      entries.push(this.b.entry(name.value, name.start, name.end, this.b.obj(e, description ? start : name.start, this.prevEnd)));
    }
    const close = this.advance();
    return this.b.obj(entries, open.start, close.end);
  }

  /** A type reference as canonical text, e.g. "[String!]!". */
  private parseTypeRef(): ScalarNode {
    const start = this.tok.start;
    const text = this.typeText();
    return this.b.str(text, start, this.prevEnd, "plain");
  }

  private typeText(depth = 0): string {
    let text: string;
    if (this.peek("[")) {
      this.nested(depth);
      this.advance();
      text = `[${this.typeText(depth + 1)}]`;
      this.expect("]");
    } else {
      text = this.expectName("a type").value;
    }
    if (this.peek("!")) {
      this.advance();
      text += "!";
    }
    return text;
  }

  // -- directives ----------------------------------------------------------

  private parseDirectives(): ArrayNode | undefined {
    if (!this.peek("@")) return undefined;
    const start = this.tok.start;
    const items: Node[] = [];
    while (this.peek("@")) {
      const at = this.advance();
      const name = this.expectName("a directive name");
      if (name.start !== at.end) throw new SyntaxError('No space allowed between "@" and the directive name', at.start, name.end);
      const e: Entry[] = [this.b.entry("name", name.start, name.end, this.b.str(name.value, name.start, name.end, "plain"))];
      if (this.peek("(")) {
        const open = this.advance();
        const args: Entry[] = [];
        if (this.peek(")")) this.fail("an argument (the list can't be empty)");
        while (!this.peek(")")) {
          const n = this.expectName("an argument name");
          this.expect(":");
          args.push(this.b.entry(n.value, n.start, n.end, this.parseValue()));
        }
        const close = this.advance();
        e.push(this.b.entry("args", open.start, open.start, this.b.obj(args, open.start, close.end)));
      }
      items.push(this.b.obj(e, at.start, this.prevEnd));
    }
    return this.b.arr(items, start, this.prevEnd);
  }

  private parseDirectiveDefinition(
    start: number,
    description: ScalarNode | undefined,
  ): { name: string; nameStart: number; nameEnd: number; node: ObjectNode } {
    this.expectKeyword("directive");
    const at = this.expect("@");
    const name = this.expectName("a directive name");
    if (name.start !== at.end) throw new SyntaxError('No space allowed between "@" and the directive name', at.start, name.end);
    const e: Entry[] = [];
    const push = (key: string, value: Node) => e.push(this.b.entry(key, value.range.start, value.range.start, value));
    if (description) push("description", description);
    if (this.peek("(")) push("args", this.parseInputValues("(", ")", "an argument"));
    let repeatable = false;
    let repStart = this.tok.start;
    if (this.peekName("repeatable")) {
      repStart = this.advance().start;
      repeatable = true;
    }
    push("repeatable", this.b.scalar(repeatable, repStart, repeatable ? this.prevEnd : repStart));
    const on = this.expectKeyword("on");
    if (this.peek("|")) this.advance();
    const locations: Node[] = [];
    for (;;) {
      const loc = this.expectName("a directive location");
      if (!DIRECTIVE_LOCATIONS.has(loc.value)) {
        throw new SyntaxError(`"${loc.value}" is not a directive location (e.g. FIELD_DEFINITION, OBJECT, ENUM_VALUE)`, loc.start, loc.end);
      }
      locations.push(this.b.str(loc.value, loc.start, loc.end, "plain"));
      if (!this.peek("|")) break;
      this.advance();
    }
    push("locations", this.b.arr(locations, on.start, this.prevEnd));
    return { name: name.value, nameStart: at.start, nameEnd: name.end, node: this.b.obj(e, start, this.prevEnd) };
  }

  // -- values (constant) ---------------------------------------------------

  /** Deep input must not overflow the stack. */
  private nested(depth: number): void {
    if (depth >= MAX_DEPTH) throw new SyntaxError(`Nesting deeper than ${MAX_DEPTH} levels`, this.tok.start, this.tok.end);
  }

  private parseValue(depth = 0): Node {
    const t = this.tok;
    switch (t.kind) {
      case "int":
      case "float":
        this.advance();
        return this.b.scalar(Number(t.value), t.start, t.end);
      case "string":
        this.advance();
        return this.b.str(t.value, t.start, t.end, "double");
      case "block":
        this.advance();
        return this.b.str(t.value, t.start, t.end, "literal");
      case "name":
        this.advance();
        if (t.value === "true" || t.value === "false") return this.b.scalar(t.value === "true", t.start, t.end);
        if (t.value === "null") return this.b.scalar(null, t.start, t.end);
        return this.b.str(t.value, t.start, t.end, "plain"); // enum value
      case "punct":
        if (t.value === "[") {
          this.nested(depth);
          this.advance();
          const items: Node[] = [];
          while (!this.peek("]")) items.push(this.parseValue(depth + 1));
          const close = this.advance();
          return this.b.arr(items, t.start, close.end);
        }
        if (t.value === "{") {
          this.nested(depth);
          this.advance();
          const entries: Entry[] = [];
          while (!this.peek("}")) {
            const n = this.expectName("a field name");
            this.expect(":");
            entries.push(this.b.entry(n.value, n.start, n.end, this.parseValue(depth + 1)));
          }
          const close = this.advance();
          return this.b.obj(entries, t.start, close.end);
        }
        if (t.value === "$") throw new SyntaxError("Variables can't be used in a schema; use a constant value", t.start, t.end);
        break;
    }
    this.fail("a value");
  }
}

/** Parse a GraphQL SDL document into the shared node tree. */
export function parseGraphql(text: string, uri: string): ParseResult {
  const parser = new Parser(text, uri);
  try {
    const root = parser.parseDocument();
    return { doc: { uri, text, root }, diagnostics: parser.diagnostics };
  } catch (err) {
    if (err instanceof SyntaxError) {
      return {
        diagnostics: [
          ...parser.diagnostics,
          { ruleId: "graphql/syntax", uri, message: err.message, start: err.start, end: err.end },
        ],
      };
    }
    throw err;
  }
}
