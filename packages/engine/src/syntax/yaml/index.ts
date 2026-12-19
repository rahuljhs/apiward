import type { Diagnostic, ParseResult } from "../../format.ts";
import type { ArrayNode, Entry, Node, ObjectNode, Range, ScalarNode, ScalarValue } from "../../model.ts";
import { CORE, isNull, resolveBool, resolveInt, resolveNumber, resolvePlain } from "./resolve.ts";
import { S, Scanner, T, Token, YamlError } from "./scanner.ts";

/**
 * Hand-written, position-tracking YAML 1.2 parser (core schema). Zero dependencies.
 *
 * - Produces the shared Node tree; ranges are UTF-16 offsets into `text`, end exclusive.
 * - Stops at the first syntax error (`yaml/syntax`, no document).
 * - Plain scalars resolve with the YAML 1.2 core schema (`yes` stays a string,
 *   `0123` is 123); quoted and block scalars are strings. `ScalarNode.style` records
 *   how each scalar was written.
 * - Mapping keys are strings: plain keys keep their source text (`200:` → "200").
 *   Collection keys are reported (`yaml/complex-key`) and skipped.
 * - Aliases resolve to the same Node object as their anchor. More than
 *   MAX_ALIASES aliases, or aliases nested deeper than MAX_ALIAS_DEPTH, stop
 *   parsing with `yaml/alias-limit` (billion-laughs protection), as does a set
 *   of aliases that would expand to more than MAX_ALIAS_EXPANSION nodes.
 * - One document is expected: later documents are checked for syntax, then
 *   dropped with `yaml/multiple-documents`.
 * - Nesting is limited to MAX_DEPTH levels, so deep input can't overflow the stack.
 */

const MAX_DEPTH = 1000;
const MAX_ALIASES = 10_000;
const MAX_ALIAS_DEPTH = 64;
/** Most nodes that aliases may add when the tree is expanded (e.g. by toValue). */
const MAX_ALIAS_EXPANSION = 1_000_000;
const SPEC = "https://yaml.org/spec/1.2.2/";
const SYNTAX_WHY = "Tools can't read the contract until the YAML is valid.";

const STYLE_NAMES = ["plain", "single", "double", "literal", "folded"] as const;

/** Tokens that end the current node without content (an empty node). */
function endsBlockNode(type: number): boolean {
  return (
    type === T.Key ||
    type === T.Value ||
    type === T.BlockEnd ||
    type === T.BlockEntry ||
    type === T.DocStart ||
    type === T.DocEnd ||
    type === T.StreamEnd ||
    type === T.YamlDirective ||
    type === T.TagDirective ||
    type === T.ReservedDirective
  );
}

function describeToken(t: Token): string {
  switch (t.type) {
    case T.StreamEnd:
      return "end of file";
    case T.BlockEnd:
      return "a change in indentation";
    case T.Key:
      return "a mapping key";
    case T.Value:
      return "':'";
    case T.BlockEntry:
      return "'- '";
    case T.FlowEntry:
      return "','";
    case T.FlowSeqStart:
      return "'['";
    case T.FlowSeqEnd:
      return "']'";
    case T.FlowMapStart:
      return "'{'";
    case T.FlowMapEnd:
      return "'}'";
    case T.DocStart:
      return "'---'";
    case T.DocEnd:
      return "'...'";
    case T.Scalar:
      return "a value";
    case T.Alias:
      return "an alias";
    case T.Anchor:
      return "an anchor";
    case T.Tag:
      return "a tag";
    case T.BlockSeqStart:
      return "a block sequence";
    case T.BlockMapStart:
      return "a block mapping";
    default:
      return "a directive";
  }
}

interface Props {
  anchor: Token | undefined;
  tag: Token | undefined;
  /** Resolved tag; "" when no tag; "!" for the non-specific tag. */
  tagName: string;
  /** Offset after the last property (for empty nodes). */
  end: number;
}

const NO_PROPS: Props = { anchor: undefined, tag: undefined, tagName: "", end: 0 };

class Composer {
  private readonly scanner: Scanner;
  private readonly text: string;
  private readonly uri: string;
  readonly diagnostics: Diagnostic[] = [];
  private anchors = new Map<string, Node>();
  /** Alias nesting depth of each anchored node (0 when it contains no aliases). */
  private aliasDepth = new Map<Node, number>();
  private aliasCount = 0;
  /** Running maximum alias depth inside the node being composed. */
  private depthAcc = 0;
  /** Nodes composed so far, counting each alias as the size of its target. */
  private expandedCount = 0;
  /** Expanded size of each anchored node. */
  private anchorSize = new Map<Node, number>();
  /** Nodes added by aliases in total. */
  private aliasExpansion = 0;
  private handles = new Map<string, string>();
  /** End offset of the last content token consumed. */
  private lastEnd = 0;
  /** Reporting is off while later documents are checked. */
  private reporting = true;

  constructor(text: string, uri: string) {
    this.text = text;
    this.uri = uri;
    this.scanner = new Scanner(text);
  }

  underIndented(): Scanner["underIndented"] {
    return this.scanner.underIndented;
  }

  // ---------------------------------------------------------------------------
  // Helpers

  private peek(): Token {
    return this.scanner.peek();
  }

  private next(): Token {
    const t = this.scanner.next();
    if (t.end > t.start) this.lastEnd = t.end;
    return t;
  }

  private range(start: number, end: number): Range {
    return { file: this.uri, start, end };
  }

  private fail(message: string, t: Token): YamlError {
    const end = t.end > t.start ? t.end : Math.min(t.start + 1, this.text.length);
    return new YamlError(message, t.start, end);
  }

  private report(ruleId: string, message: string, start: number, end: number, why: string): void {
    if (!this.reporting) return;
    this.diagnostics.push({ ruleId, uri: this.uri, message, start, end, why, docs: SPEC });
  }

  private checkDepth(depth: number, t: Token): void {
    if (depth > MAX_DEPTH) throw this.fail(`Nesting deeper than ${MAX_DEPTH} levels`, t);
  }

  // ---------------------------------------------------------------------------
  // Stream and documents

  parseStream(): Node {
    this.next(); // STREAM-START
    let root: Node | undefined;
    let docs = 0;
    let afterEnd = true; // a new document may start
    let extraStart = -1;
    for (;;) {
      let t = this.peek();
      if (t.type === T.StreamEnd) break;
      if (t.type === T.DocEnd) {
        this.next();
        afterEnd = true;
        continue;
      }
      const docStart = t.start;
      // Directives
      this.handles = new Map();
      let sawDirective = false;
      let sawYaml = false;
      while (t.type === T.YamlDirective || t.type === T.TagDirective || t.type === T.ReservedDirective) {
        if (!afterEnd) throw this.fail("A directive must come after a '...' line that ends the previous document", t);
        this.next();
        sawDirective = true;
        if (t.type === T.YamlDirective) {
          if (sawYaml) throw this.fail("Only one %YAML directive is allowed per document", t);
          sawYaml = true;
          const major = t.value.slice(0, t.value.indexOf("."));
          if (major !== "1") throw this.fail(`Unsupported YAML version ${t.value}`, t);
        } else if (t.type === T.TagDirective) {
          if (this.handles.has(t.value)) throw this.fail(`The tag handle ${t.value} is declared twice`, t);
          this.handles.set(t.value, t.suffix);
        }
        t = this.peek();
      }
      if (t.type === T.DocStart) {
        this.next();
        t = this.peek();
      } else if (sawDirective) {
        throw this.fail("Expected a '---' line after the directives", t);
      } else if (!afterEnd) {
        throw this.fail(`Unexpected ${describeToken(t)} after the document's top-level value; check the indentation`, t);
      }
      this.anchors = new Map();
      this.aliasDepth = new Map();
      this.anchorSize = new Map();
      let node: Node;
      if (endsBlockNode(t.type) && t.type !== T.BlockEntry && t.type !== T.Key && t.type !== T.Value) {
        node = this.emptyScalar(t.start, NO_PROPS);
      } else {
        node = this.parseBlockNode(1, false);
      }
      t = this.peek();
      if (t.type !== T.DocEnd && t.type !== T.DocStart && t.type !== T.StreamEnd) {
        if (t.type === T.YamlDirective || t.type === T.TagDirective || t.type === T.ReservedDirective) {
          throw this.fail("A directive must come after a '...' line that ends the previous document", t);
        }
        throw this.fail(`Unexpected ${describeToken(t)} after the document's top-level value; check the indentation`, t);
      }
      afterEnd = false;
      docs++;
      if (docs === 1) {
        root = node;
        this.reporting = false;
      } else if (docs === 2) {
        extraStart = docStart;
      }
    }
    this.reporting = true;
    if (docs > 1) {
      this.report(
        "yaml/multiple-documents",
        `The file contains ${docs} YAML documents; only the first one is used`,
        extraStart,
        Math.min(extraStart + 3, this.text.length),
        "A contract file must hold exactly one document; tools disagree on which one to read.",
      );
    }
    return root ?? this.emptyScalar(this.text.charCodeAt(0) === 0xfeff ? 1 : 0, NO_PROPS);
  }

  // ---------------------------------------------------------------------------
  // Nodes

  private parseProps(): Props {
    let anchor: Token | undefined;
    let tag: Token | undefined;
    for (;;) {
      const t = this.peek();
      if (t.type === T.Anchor) {
        if (anchor !== undefined) throw this.fail("A node can't have two anchors", t);
        anchor = this.next();
      } else if (t.type === T.Tag) {
        if (tag !== undefined) throw this.fail("A node can't have two tags", t);
        tag = this.next();
      } else break;
    }
    if (anchor === undefined && tag === undefined) return NO_PROPS;
    return { anchor, tag, tagName: tag === undefined ? "" : this.resolveTag(tag), end: this.lastEnd };
  }

  private resolveTag(t: Token): string {
    const handle = t.value;
    if (handle === "") return t.suffix; // verbatim
    const prefix = this.handles.get(handle);
    if (prefix !== undefined) return prefix + t.suffix;
    if (handle === "!") return t.suffix === "" ? "!" : "!" + t.suffix;
    if (handle === "!!") return CORE + t.suffix;
    throw this.fail(`The tag handle ${handle} isn't declared; add a %TAG directive for it`, t);
  }

  private parseBlockNode(depth: number, indentlessAllowed: boolean): Node {
    let t = this.peek();
    if (t.type === T.Alias) return this.parseAlias();
    const props = this.parseProps();
    if (props !== NO_PROPS && this.peek().type === T.Alias) {
      throw this.fail("An alias can't have an anchor or a tag", this.peek());
    }
    t = this.peek();
    const outer = this.depthAcc;
    const count = this.expandedCount;
    this.depthAcc = 0;
    let node: Node;
    switch (t.type) {
      case T.Scalar:
        node = this.scalar(this.next(), props);
        break;
      case T.BlockMapStart:
        node = this.parseBlockMapping(depth, props);
        break;
      case T.BlockSeqStart:
        node = this.parseBlockSequence(depth, props);
        break;
      case T.FlowSeqStart:
        node = this.parseFlowSequence(depth, props);
        break;
      case T.FlowMapStart:
        node = this.parseFlowMapping(depth, props);
        break;
      case T.BlockEntry:
        node = indentlessAllowed
          ? this.parseIndentlessSequence(depth, props)
          : this.emptyScalar(props === NO_PROPS ? t.start : props.end, props);
        break;
      default:
        if (endsBlockNode(t.type) || props !== NO_PROPS) {
          node = this.emptyScalar(props === NO_PROPS ? t.start : props.end, props);
          break;
        }
        throw this.fail(`Unexpected ${describeToken(t)}`, t);
    }
    return this.finish(node, props, outer, count);
  }

  private parseFlowNode(depth: number): Node {
    let t = this.peek();
    if (t.type === T.Alias) return this.parseAlias();
    const props = this.parseProps();
    if (props !== NO_PROPS && this.peek().type === T.Alias) {
      throw this.fail("An alias can't have an anchor or a tag", this.peek());
    }
    t = this.peek();
    const outer = this.depthAcc;
    const count = this.expandedCount;
    this.depthAcc = 0;
    let node: Node;
    switch (t.type) {
      case T.Scalar:
        node = this.scalar(this.next(), props);
        break;
      case T.FlowSeqStart:
        node = this.parseFlowSequence(depth, props);
        break;
      case T.FlowMapStart:
        node = this.parseFlowMapping(depth, props);
        break;
      case T.FlowEntry:
      case T.FlowSeqEnd:
      case T.FlowMapEnd:
      case T.Value:
        if (props !== NO_PROPS) {
          node = this.emptyScalar(props.end, props);
          break;
        }
        throw this.fail(`Unexpected ${describeToken(t)} inside a flow collection; expected a value`, t);
      default:
        throw this.fail(`Unexpected ${describeToken(t)} inside a flow collection`, t);
    }
    return this.finish(node, props, outer, count);
  }

  /** Register the anchor and fold this node's alias depth into the enclosing one. */
  private finish(node: Node, props: Props, outer: number, count: number): Node {
    const inner = this.depthAcc;
    this.depthAcc = outer > inner ? outer : inner;
    this.expandedCount++;
    if (props.anchor !== undefined) {
      this.anchors.set(props.anchor.value, node);
      if (inner > 0) this.aliasDepth.set(node, inner);
      this.anchorSize.set(node, this.expandedCount - count);
    }
    return node;
  }

  private parseAlias(): Node {
    const t = this.next();
    const node = this.anchors.get(t.value);
    if (node === undefined) throw this.fail(`The alias *${t.value} refers to an anchor &${t.value} that isn't defined before it`, t);
    if (++this.aliasCount > MAX_ALIASES) {
      throw new YamlError(`More than ${MAX_ALIASES} aliases; the file looks like an alias bomb`, t.start, t.end, "yaml/alias-limit");
    }
    const d = (this.aliasDepth.get(node) ?? 0) + 1;
    if (d > MAX_ALIAS_DEPTH) {
      throw new YamlError(
        `Aliases are nested more than ${MAX_ALIAS_DEPTH} levels deep; the file looks like an alias bomb`,
        t.start,
        t.end,
        "yaml/alias-limit",
      );
    }
    if (d > this.depthAcc) this.depthAcc = d;
    const size = this.anchorSize.get(node) ?? 1;
    this.expandedCount += size;
    this.aliasExpansion += size;
    if (this.aliasExpansion > MAX_ALIAS_EXPANSION) {
      throw new YamlError(
        `Aliases would expand to more than ${MAX_ALIAS_EXPANSION.toLocaleString("en-US")} nodes; the file looks like an alias bomb`,
        t.start,
        t.end,
        "yaml/alias-limit",
      );
    }
    return node;
  }

  private emptyScalar(at: number, props: Props): ScalarNode {
    const tag = props.tagName;
    let value: ScalarValue = null;
    if (tag === CORE + "str" || tag === "!") value = "";
    else if (tag !== "" && tag !== CORE + "null") this.unknownTag(props, tag, "an empty value");
    return { kind: "scalar", value, range: this.range(at, at), style: "plain" };
  }

  private scalar(t: Token, props: Props): ScalarNode {
    const raw = t.value;
    const tag = props.tagName;
    let value: ScalarValue;
    if (tag === "") {
      value = t.style === S.Plain ? resolvePlain(raw) : raw;
    } else if (tag === "!" || tag === CORE + "str") {
      value = raw;
    } else if (tag === CORE + "int") {
      const n = resolveInt(raw);
      if (n === undefined) {
        this.unknownTag(props, tag, `"${raw}"`);
        value = raw;
      } else value = n;
    } else if (tag === CORE + "float") {
      const n = resolveNumber(raw);
      if (n === undefined) {
        this.unknownTag(props, tag, `"${raw}"`);
        value = raw;
      } else value = n;
    } else if (tag === CORE + "bool") {
      const b = resolveBool(raw);
      if (b === undefined) {
        this.unknownTag(props, tag, `"${raw}"`);
        value = raw;
      } else value = b;
    } else if (tag === CORE + "null") {
      if (!isNull(raw)) this.unknownTag(props, tag, `"${raw}"`);
      value = null;
    } else {
      this.unknownTag(props, tag, "");
      value = raw;
    }
    return { kind: "scalar", value, range: this.range(t.start, t.end), style: STYLE_NAMES[t.style] };
  }

  private unknownTag(props: Props, tag: string, what: string): void {
    const t = props.tag as Token;
    const shown = tag.startsWith(CORE) ? "!!" + tag.slice(CORE.length) : tag;
    const message =
      what === ""
        ? `Unknown tag ${shown}; it is ignored and the value is read as written`
        : `The tag ${shown} can't be applied to ${what}`;
    this.report(
      "yaml/unknown-tag",
      message,
      t.start,
      t.end,
      "Tools that don't know this tag may read the value differently or reject it.",
    );
  }

  private checkCollectionTag(props: Props, kind: "map" | "seq"): void {
    const tag = props.tagName;
    if (tag === "" || tag === "!" || tag === CORE + kind) return;
    this.unknownTag(props, tag, tag.startsWith(CORE) && STANDARD_TAGS.has(tag) ? (kind === "map" ? "a mapping" : "a sequence") : "");
  }

  // ---------------------------------------------------------------------------
  // Block collections

  private parseBlockSequence(depth: number, props: Props): ArrayNode {
    const startTok = this.next(); // BLOCK-SEQUENCE-START
    this.checkDepth(depth, startTok);
    this.checkCollectionTag(props, "seq");
    const items: Node[] = [];
    for (;;) {
      const t = this.peek();
      if (t.type === T.BlockEntry) {
        this.next();
        const n = this.peek();
        if (n.type === T.BlockEntry || n.type === T.BlockEnd) items.push(this.emptyScalar(t.end, NO_PROPS));
        else items.push(this.parseBlockNode(depth + 1, false));
        continue;
      }
      if (t.type === T.BlockEnd) {
        this.next();
        break;
      }
      throw this.fail(`Expected a '- ' sequence entry, found ${describeToken(t)}; check the indentation`, t);
    }
    return { kind: "array", items, range: this.range(startTok.start, this.lastEnd) };
  }

  private parseIndentlessSequence(depth: number, props: Props): ArrayNode {
    const start = this.peek().start;
    this.checkDepth(depth, this.peek());
    this.checkCollectionTag(props, "seq");
    const items: Node[] = [];
    while (this.peek().type === T.BlockEntry) {
      const t = this.next();
      const n = this.peek().type;
      if (n === T.BlockEntry || n === T.Key || n === T.Value || n === T.BlockEnd) {
        items.push(this.emptyScalar(t.end, NO_PROPS));
      } else items.push(this.parseBlockNode(depth + 1, false));
    }
    return { kind: "array", items, range: this.range(start, this.lastEnd) };
  }

  private parseBlockMapping(depth: number, props: Props): ObjectNode {
    const startTok = this.next(); // BLOCK-MAPPING-START
    this.checkDepth(depth, startTok);
    this.checkCollectionTag(props, "map");
    const m = new MappingBuilder(this);
    for (;;) {
      let t = this.peek();
      if (t.type === T.BlockEnd) {
        this.next();
        break;
      }
      let keyNode: Node;
      let keyTok: Token;
      if (t.type === T.Key) {
        const k = this.next();
        const n = this.peek();
        if (n.type === T.Key || n.type === T.Value || n.type === T.BlockEnd) {
          keyNode = this.emptyScalar(k.end, NO_PROPS);
          keyTok = n.type === T.Value ? n : k;
        } else {
          keyTok = n;
          keyNode = this.parseBlockNode(depth + 1, true);
        }
        t = this.peek();
      } else if (t.type === T.Value) {
        keyNode = this.emptyScalar(t.start, NO_PROPS);
        keyTok = t;
      } else {
        throw this.fail(`Expected a mapping key, found ${describeToken(t)}; check the indentation`, t);
      }
      let value: Node;
      if (t.type === T.Value) {
        const v = this.next();
        const n = this.peek().type;
        if (n === T.Key || n === T.Value || n === T.BlockEnd) value = this.emptyScalar(v.end, NO_PROPS);
        else value = this.parseBlockNode(depth + 1, true);
      } else {
        value = this.emptyScalar(this.lastEnd, NO_PROPS);
      }
      m.add(keyNode, keyTok, value);
    }
    return { kind: "object", entries: m.entries, range: this.range(startTok.start, this.lastEnd) };
  }

  // ---------------------------------------------------------------------------
  // Flow collections

  private parseFlowSequence(depth: number, props: Props): ArrayNode {
    const startTok = this.next(); // [
    this.checkDepth(depth, startTok);
    this.checkCollectionTag(props, "seq");
    const items: Node[] = [];
    let first = true;
    for (;;) {
      let t = this.peek();
      if (t.type === T.FlowSeqEnd) break;
      if (!first) {
        if (t.type !== T.FlowEntry) {
          if (t.type === T.StreamEnd) throw this.fail("Unclosed flow sequence: missing ']'", startTok);
          throw this.fail(`Expected ',' or ']' in the flow sequence, found ${describeToken(t)}`, t);
        }
        this.next();
        t = this.peek();
        if (t.type === T.FlowSeqEnd) break;
      }
      first = false;
      if (t.type === T.Key || t.type === T.Value) {
        // Single-pair mapping: [ key: value ]
        const m = new MappingBuilder(this);
        const pairStart = t.start;
        this.parseFlowPair(depth + 1, m, T.FlowSeqEnd);
        items.push({ kind: "object", entries: m.entries, range: this.range(pairStart, this.lastEnd) });
      } else {
        items.push(this.parseFlowNode(depth + 1));
      }
    }
    const end = this.next();
    return { kind: "array", items, range: this.range(startTok.start, end.end) };
  }

  private parseFlowMapping(depth: number, props: Props): ObjectNode {
    const startTok = this.next(); // {
    this.checkDepth(depth, startTok);
    this.checkCollectionTag(props, "map");
    const m = new MappingBuilder(this);
    let first = true;
    for (;;) {
      let t = this.peek();
      if (t.type === T.FlowMapEnd) break;
      if (!first) {
        if (t.type !== T.FlowEntry) {
          if (t.type === T.StreamEnd) throw this.fail("Unclosed flow mapping: missing '}'", startTok);
          throw this.fail(`Expected ',' or '}' in the flow mapping, found ${describeToken(t)}`, t);
        }
        this.next();
        t = this.peek();
        if (t.type === T.FlowMapEnd) break;
      }
      first = false;
      if (t.type === T.Key || t.type === T.Value) {
        this.parseFlowPair(depth + 1, m, T.FlowMapEnd);
      } else {
        // { a, b } — keys with null values
        const keyTok = t;
        const keyNode = this.parseFlowNode(depth + 1);
        m.add(keyNode, keyTok, this.emptyScalar(this.lastEnd, NO_PROPS));
      }
    }
    const end = this.next();
    return { kind: "object", entries: m.entries, range: this.range(startTok.start, end.end) };
  }

  /** `? key : value`, `key: value` or `: value` inside a flow collection. */
  private parseFlowPair(depth: number, m: MappingBuilder, close: number): void {
    let t = this.peek();
    let keyNode: Node;
    let keyTok: Token;
    if (t.type === T.Key) {
      const k = this.next();
      const n = this.peek();
      if (n.type === T.Value || n.type === T.FlowEntry || n.type === close) {
        keyNode = this.emptyScalar(k.end, NO_PROPS);
        keyTok = n.type === T.Value ? n : k;
      } else {
        keyTok = n;
        keyNode = this.parseFlowNode(depth);
      }
      t = this.peek();
    } else {
      keyNode = this.emptyScalar(t.start, NO_PROPS);
      keyTok = t;
    }
    let value: Node;
    if (t.type === T.Value) {
      const v = this.next();
      const n = this.peek().type;
      if (n === T.FlowEntry || n === close) value = this.emptyScalar(v.end, NO_PROPS);
      else value = this.parseFlowNode(depth);
    } else {
      value = this.emptyScalar(this.lastEnd, NO_PROPS);
    }
    m.add(keyNode, keyTok, value);
  }

  // ---------------------------------------------------------------------------
  // Keys

  /** Key string of a node; undefined for collection keys. */
  keyOf(node: Node, keyTok: Token): string | undefined {
    if (node.kind !== "scalar") return undefined;
    if (node.style === "plain" && node.range.end > node.range.start) {
      // Plain keys keep their source text: `200:` is "200", `true:` is "true".
      if (keyTok.type === T.Scalar && keyTok.start === node.range.start) return keyTok.value;
      return this.text.slice(node.range.start, node.range.end);
    }
    const v = node.value;
    return v === null ? "" : String(v);
  }

  complexKey(node: Node, keyTok: Token): void {
    const start = node.range.start;
    const end = node.range.end > start ? node.range.end : keyTok.end;
    this.report(
      "yaml/complex-key",
      `A ${node.kind === "object" ? "mapping" : "sequence"} can't be used as a mapping key here; the entry is skipped`,
      start,
      end,
      "JSON and OpenAPI only allow string keys.",
    );
  }

  duplicateKey(key: string, keyRange: Range): void {
    this.report(
      "yaml/duplicate-key",
      `Duplicate key "${key}"; most tools keep only the last one`,
      keyRange.start,
      keyRange.end,
      "Different tools pick different values for a repeated key, so the contract becomes ambiguous.",
    );
  }

  keyRange(node: Node, keyTok: Token): Range {
    if (keyTok.type === T.Alias) return this.range(keyTok.start, keyTok.end);
    if (node.range.end > node.range.start || keyTok.type !== T.Value) return node.range;
    return this.range(keyTok.start, keyTok.start);
  }
}

const STANDARD_TAGS = new Set(
  ["map", "seq", "str", "int", "float", "bool", "null"].map((s) => CORE + s),
);

/** Collects entries, reporting duplicate and complex keys. */
class MappingBuilder {
  readonly entries: Entry[] = [];
  private readonly c: Composer;
  private keys: Set<string> | undefined;

  constructor(c: Composer) {
    this.c = c;
  }

  add(keyNode: Node, keyTok: Token, value: Node): void {
    const key = this.c.keyOf(keyNode, keyTok);
    if (key === undefined) {
      this.c.complexKey(keyNode, keyTok);
      return;
    }
    const keyRange = this.c.keyRange(keyNode, keyTok);
    const entries = this.entries;
    let duplicate = false;
    if (this.keys !== undefined) {
      duplicate = this.keys.has(key);
      this.keys.add(key);
    } else {
      for (const e of entries) {
        if (e.key === key) {
          duplicate = true;
          break;
        }
      }
      if (entries.length >= 8) {
        this.keys = new Set(entries.map((e) => e.key));
        this.keys.add(key);
      }
    }
    if (duplicate) this.c.duplicateKey(key, keyRange);
    entries.push({ key, keyRange, value });
  }
}

const UNDER_INDENTED = {
  string: "Continuation lines of a quoted string must be indented more than its parent",
  collection: "Lines inside a flow collection must be indented more than the surrounding block",
} as const;

/** Parse a YAML 1.2 document into the shared node tree. */
export function parseYaml(text: string, uri: string): ParseResult {
  const composer = new Composer(text, uri);
  try {
    const root = composer.parseStream();
    const loose = composer.underIndented().map((u): Diagnostic => ({
      ruleId: "yaml/under-indented",
      uri,
      message: UNDER_INDENTED[u.what],
      start: u.pos,
      end: Math.min(u.pos + 1, text.length),
      why: "YAML requires it. Many parsers read the file anyway, but strict ones refuse it.",
      docs: SPEC,
      severity: "warn",
    }));
    return { doc: { uri, text, root }, diagnostics: [...composer.diagnostics, ...loose].sort((x, y) => (x.start ?? 0) - (y.start ?? 0)) };
  } catch (err) {
    let e = err;
    if (e instanceof YamlError && e.ruleId === "yaml/syntax") {
      // A forgotten quote or bracket: the text after it was read as its contents, so the cause is where that began
      const { start } = e;
      const cause = composer.underIndented().find((u) => start >= u.pos && (start <= u.end || !text.slice(u.end, start).includes("\n")));
      if (cause !== undefined) e = new YamlError(UNDER_INDENTED[cause.what], cause.pos, cause.pos + 1);
    }
    if (e instanceof YamlError) {
      return {
        diagnostics: [
          {
            ruleId: e.ruleId,
            uri,
            message: e.message,
            start: e.start,
            end: e.end,
            why: e.ruleId === "yaml/syntax" ? SYNTAX_WHY : "Expanding the aliases could exhaust memory in tools that read the file.",
            docs: SPEC,
          },
        ],
      };
    }
    throw e;
  }
}
