import { blockItem, blockLines, isSound, isYamlUri, lineEnd, sameValue, yamlFlow, yamlScalar } from "./fix.ts";
import { toValue, type ArrayNode, type Document, type Entry, type Node, type ObjectNode } from "./model.ts";
import { parseJson } from "./syntax/json.ts";
import { parseYaml } from "./syntax/yaml/index.ts";

/**
 * Give a document another structure and keep what stays the same as it was written: its
 * comments, quotes, blank lines and style. The caller plans the new structure out of the
 * document's own nodes and new ones.
 */
export type Plan = Node | Made;

export type Made =
  | {
      readonly make: "object";
      /** The object it replaces: its style is kept. */
      readonly like?: Node | undefined;
      readonly entries: readonly PlanEntry[];
    }
  | { readonly make: "array"; readonly like?: Node | undefined; readonly items: readonly PlanItem[] }
  /** Something new. `flow`: on one line. */
  | { readonly make: "value"; readonly value: unknown; readonly flow?: boolean };

export interface PlanEntry {
  readonly key: string;
  readonly value: Plan;
  /** Where the entry comes from, if it was in the document, for the comments around it. */
  readonly source?: Entry | undefined;
}

export interface PlanItem {
  readonly value: Plan;
  readonly source?: { readonly array: ArrayNode; readonly index: number } | undefined;
}

export interface Rewritten {
  readonly text: string;
  /** False if it had to be written anew, without the comments. */
  readonly kept: boolean;
}

export const isMade = (plan: Plan): plan is Made => "make" in plan;

export function planValue(plan: Plan): unknown {
  if (!isMade(plan)) return toValue(plan);
  if (plan.make === "value") return plan.value;
  if (plan.make === "array") return plan.items.map((i) => planValue(i.value));
  const out: Record<string, unknown> = {};
  for (const e of plan.entries) Object.defineProperty(out, e.key, { value: planValue(e.value), enumerable: true, writable: true, configurable: true });
  return out;
}

function isJson(text: string): boolean {
  if (!/^\s*\{/.test(text)) return false;
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

export function rewrite(doc: Document, plan: Plan): Rewritten {
  if (plan === doc.root) return { text: doc.text, kept: true };
  const yaml = isYamlUri(doc.uri) && !isJson(doc.text); // JSON in a .yaml file stays JSON
  const wanted = planValue(plan);
  const text = new Writer(doc, yaml).document(plan);
  const result = (yaml ? parseYaml : parseJson)(text, doc.uri);
  if (isSound(result) && sameValue(toValue(result.doc.root), wanted)) return { text, kept: true };
  const plain = yaml ? Object.entries(wanted as object).flatMap(([k, v]) => blockLines(v, k)).join("\n") : JSON.stringify(wanted, null, 2);
  return { text: `${plain}\n`, kept: false };
}

/** Where an entry of a block mapping, or an item of a block sequence, is in the text. */
interface Span {
  /** The comments and blank lines before it. */
  readonly lead: number;
  /** Its key or dash. */
  readonly start: number;
  /** The end of its last line, with any comment there. */
  readonly end: number;
}

class Writer {
  private readonly doc: Document;
  private readonly text: string;
  private readonly yaml: boolean;
  private readonly eol: string;
  private readonly step: string;
  /** Whether new sequences are written deeper than their key. */
  private readonly indentItems: boolean;
  private readonly minified: boolean;
  /** Where each line starts. Unlike for positions, a \r alone doesn't end one. */
  private readonly lineStarts: number[] = [0];
  private readonly spaceAfterColon: boolean;
  private readonly spaceAfterComma: boolean;
  private lastEnd = 0;
  private readonly spans = new Map<Entry, Span>();
  private readonly itemSpans = new Map<ArrayNode, readonly Span[]>();

  constructor(doc: Document, yaml: boolean) {
    this.doc = doc;
    this.text = doc.text;
    this.yaml = yaml;
    this.eol = doc.text.includes("\r\n") ? "\r\n" : "\n";
    this.minified = !doc.text.trim().includes("\n");
    for (let i = doc.text.indexOf("\n"); i !== -1; i = doc.text.indexOf("\n", i + 1)) this.lineStarts.push(i + 1);
    this.spaceAfterColon = /":\s/.test(doc.text);
    this.spaceAfterComma = /,\s/.test(doc.text);
    let step: number | undefined;
    let items: number | undefined;
    const visit = (node: Node, lead: number): void => {
      if (node.kind === "scalar" || (yaml && this.isFlow(node))) return;
      let from = lead;
      if (node.kind === "array") {
        const spans: Span[] = [];
        for (const item of node.items) {
          const start = yaml ? this.dashBefore(item, from) : item.range.start;
          const end = yaml ? this.entryEnd(item, Math.max(item.range.end, start + 1)) : item.range.end;
          spans.push({ lead: Math.min(from, this.lineStart(start)), start, end });
          if (item.range.start >= start) visit(item, this.nextLine(start, item));
          from = this.text[end] === "\r" ? end + 2 : end + 1;
        }
        this.itemSpans.set(node, spans);
        return;
      }
      for (const e of node.entries) {
        const { start } = e.keyRange;
        const alias = e.value.range.start < e.keyRange.end;
        const end = !yaml ? e.value.range.end : alias ? lineEnd(doc, e.keyRange.end) : this.entryEnd(e.value, Math.max(e.keyRange.end, e.value.range.end));
        this.spans.set(e, { lead: Math.min(from, this.lineStart(start)), start, end });
        from = this.text[end] === "\r" ? end + 2 : end + 1;
        if (alias) continue;
        if (e.value.kind !== "scalar" && this.lineStart(e.value.range.start) > start) {
          const deeper = this.column(e.value.range.start) - this.column(start);
          if (e.value.kind === "object" && deeper > 0) step ??= deeper;
          if (e.value.kind === "array") items ??= deeper;
        }
        visit(e.value, this.nextLine(e.keyRange.end, e.value));
      }
    };
    visit(doc.root, doc.root.range.start);
    const json = /^[ \t]+(?=")/m.exec(doc.text)?.[0];
    this.step = yaml ? " ".repeat(step ?? 2) : (json ?? "  ");
    this.indentItems = items === undefined || items > 0;
  }

  document(plan: Plan): string {
    const { root } = this.doc;
    const before = this.text.slice(0, this.yaml && !this.isFlow(root) ? this.lineStart(root.range.start) : root.range.start);
    const after = this.text.slice(this.yaml && !this.isFlow(root) ? Math.max(lineEnd(this.doc, root.range.end), this.lastEnd) : root.range.end);
    const lines = this.yaml && !this.isFlow(root) && isMade(plan) && plan.make === "object" ? this.blockObject(plan.entries) : this.flow(plan).split("\n");
    return before + lines.join(this.eol) + after;
  }

  // -------------------------------------------------------------------------
  // Block style: lists of lines, with the indentation below the first one

  private blockObject(entries: readonly PlanEntry[]): string[] {
    const lines = entries.flatMap((e) => this.blockEntry(e));
    while (lines[0]?.trim() === "") lines.shift();
    return lines;
  }

  private blockEntry({ key, value, source }: PlanEntry): string[] {
    const span = source && this.spans.get(source);
    const name = source?.key === key ? this.text.slice(source.keyRange.start, source.keyRange.end) : yamlScalar(key);
    const lead = span === undefined ? [] : this.lead(span);
    if (span !== undefined && source?.value === value) {
      const rest = this.text.slice(source.keyRange.end, span.end);
      return [...lead, ...this.dedent(name + rest, this.column(span.start))];
    }
    const comment = span === undefined || source === undefined ? "" : this.afterKey(source);
    if (!isMade(value)) return [...lead, ...this.under(`${name}:`, value)];
    if (value.make === "value") {
      const trailing = source?.value.kind === "scalar" && span !== undefined ? this.text.slice(source.value.range.end, span.end) : "";
      const lines = value.flow === true ? [`x: ${yamlFlow(value.value)}`] : [...blockLines(value.value, "x")];
      const old = source?.value.kind === "scalar" ? this.text[source.value.range.start] : undefined;
      if (typeof value.value === "string" && (old === '"' || old === "'")) lines[0] = `x: ${old === '"' ? JSON.stringify(value.value) : `'${value.value.replaceAll("'", "''")}'`}`;
      return [...lead, name + (lines[0] as string).slice(1) + (trailing.trim().startsWith("#") && lines.length === 1 ? trailing : ""), ...lines.slice(1)];
    }
    if (this.writesFlow(value)) return [...lead, ...indentRest(`${name}: ${this.flow(value)}`, this.step)];
    if (value.make === "object") return [...lead, `${name}:${comment}`, ...indent(this.blockObject(value.entries), this.step)];
    const style = value.like !== undefined && source?.value === value.like && span !== undefined ? this.column(value.like.range.start) > this.column(span.start) : this.indentItems;
    return [...lead, `${name}:${comment}`, ...indent(this.blockArray(value.items), style ? this.step : "")];
  }

  private blockArray(items: readonly PlanItem[]): string[] {
    return items.flatMap(({ value, source }) => {
      const span = source && this.itemSpans.get(source.array)?.[source.index];
      const lead = span === undefined ? [] : this.lead(span);
      if (span !== undefined && source?.array.items[source.index] === value) return [...lead, ...this.dedent(this.text.slice(span.start, span.end), this.column(span.start))];
      const item = (lines: readonly string[]) => [`- ${lines[0] ?? ""}`, ...indent(lines.slice(1), "  ")];
      if (!isMade(value)) return [...lead, ...(this.isBlock(value) ? item(this.block(value)) : [`- ${this.copy(value)}`])];
      if (value.make === "value") return [...lead, ...blockItem(value.value)];
      if (this.writesFlow(value)) return [...lead, ...indentRest(`- ${this.flow(value)}`, "  ")];
      if (value.make === "array") return [...lead, ...item(this.blockArray(value.items))];
      return [...lead, ...item(this.blockObject(value.entries))];
    });
  }

  /** A node of the document in another place. */
  private under(head: string, node: Node): string[] {
    if (!this.isBlock(node)) return indentRest(`${head} ${this.copy(node)}`, this.step);
    return [head, ...indent(this.block(node), node.kind === "object" || this.indentItems ? this.step : "")];
  }

  /** The lines of a block mapping or sequence. */
  private block(node: Node): string[] {
    if (node.kind === "object") return this.blockObject(node.entries.map((e) => ({ key: e.key, value: e.value, source: e })));
    if (node.kind === "array") return this.blockArray(node.items.map((value, index) => ({ value, source: { array: node, index } })));
    return [this.copy(node)];
  }

  /** What follows the key's colon on its line: an anchor, a comment. */
  private afterKey(source: Entry): string {
    if (source.value.range.start < source.keyRange.end) return ""; // an alias
    const end = this.text.indexOf("\n", source.keyRange.end);
    if (end === -1 || end > source.value.range.start) return "";
    return this.text.slice(source.keyRange.end, end).replace(/^\s*:/, "").trimEnd();
  }

  private lead(span: Span): string[] {
    const text = this.text.slice(span.lead, this.lineStart(span.start));
    return text === "" ? [] : this.dedent(" ".repeat(this.column(span.start)) + text.replace(/\r?\n$/, "").trimStart(), this.column(span.start), text);
  }

  /** Lines of the text, moved to the left by `column`. The first one starts there already. */
  private dedent(text: string, column: number, whole?: string): string[] {
    const lines = (whole ?? text).split("\n").map((l) => l.replace(/\r$/, ""));
    if (whole !== undefined && lines.at(-1) === "") lines.pop();
    return lines.map((l, i) => (i === 0 && whole === undefined ? l : l.slice(Math.min(column, /^ */.exec(l)?.[0].length ?? 0))));
  }

  // -------------------------------------------------------------------------
  // Flow style, and JSON: text whose further lines are indented below the first one

  private flow(plan: Plan, inline = false): string {
    if (!isMade(plan)) return this.copy(plan);
    if (plan.make === "value") return this.value(plan.value, inline || plan.flow === true);
    const like = plan.like?.kind === "scalar" ? undefined : plan.like;
    const style = like && this.isFlow(like) ? this.text.slice(like.range.start, like.range.end) : undefined;
    const lines = style === undefined ? !this.yaml && !this.minified && !inline : /^[[{]\s*\n/.test(style);
    const parts =
      plan.make === "object"
        ? plan.entries.map((e) => {
            const key = e.source?.key === e.key && (this.yaml || e.source !== undefined) ? this.text.slice(e.source.keyRange.start, e.source.keyRange.end) : this.yaml ? yamlScalar(e.key) : JSON.stringify(e.key);
            return `${key}:${this.minified && !this.yaml && !this.spaceAfterColon ? "" : " "}${this.flow(e.value, !lines)}`;
          })
        : plan.items.map((i) => this.flow(i.value, !lines));
    const [open, close] = plan.make === "object" ? ["{", "}"] : ["[", "]"];
    if (parts.length === 0) return open + close;
    if (lines) return `${open}\n${parts.map((p) => indentAll(p, this.step)).join(",\n")}\n${close}`;
    const pad = style === undefined ? (!this.minified && open === "{" ? " " : "") : /^[[{](\s*)/.exec(style)?.[1] === "" ? "" : " ";
    const comma = this.minified && !this.yaml && !this.spaceAfterComma ? "," : ", ";
    return open + pad + parts.join(comma) + pad + close;
  }

  private value(value: unknown, inline: boolean): string {
    if (this.yaml) return yamlFlow(value);
    return inline && !this.minified ? jsonLine(value) : this.minified ? JSON.stringify(value) : JSON.stringify(value, null, this.step);
  }

  /** The text of a scalar or of a flow collection. */
  private copy(node: Node): string {
    const { start, end } = node.range;
    const text = this.text.slice(start, end).replaceAll("\r\n", "\n");
    if (this.yaml && (this.isBlock(node) || (node.kind === "scalar" && (text.includes("\n") || text === "")))) return yamlFlow(toValue(node));
    if (!text.includes("\n")) return text;
    const column = /^[ \t]*/.exec(this.text.slice(this.lineStart(start)))?.[0].length ?? 0;
    return text.split("\n").map((l, i) => (i === 0 ? l : l.slice(Math.min(column, /^[ \t]*/.exec(l)?.[0].length ?? 0)))).join("\n");
  }

  private writesFlow(made: Exclude<Made, { make: "value" }>): boolean {
    const size = made.make === "object" ? made.entries.length : made.items.length;
    return size === 0 || (made.like !== undefined && made.like.kind !== "scalar" && this.isFlow(made.like) && !this.hasBlock(made));
  }

  /** A block inside can't be written in flow style. */
  private hasBlock(plan: Plan): boolean {
    if (!isMade(plan)) return this.isBlock(plan) || (plan.kind === "scalar" && plan.range.end > plan.range.start && this.text.slice(plan.range.start, plan.range.end).includes("\n"));
    if (plan.make === "value") return false;
    return (plan.make === "object" ? plan.entries : plan.items).some((x) => this.hasBlock(x.value));
  }

  private isFlow(node: Node): boolean {
    if (node.kind === "scalar") return false;
    const c = this.text[node.range.start];
    return (node.kind === "object" ? c === "{" : c === "[") && node.range.end > node.range.start;
  }

  private isBlock(node: Node): boolean {
    return this.yaml && node.kind !== "scalar" && !this.isFlow(node);
  }

  // -------------------------------------------------------------------------
  // Positions

  /** The end of its last line. Blank lines after a `|+` text are part of it. */
  private entryEnd(value: Node, offset: number): number {
    let end = lineEnd(this.doc, offset);
    let last: Node | undefined = value;
    while (last !== undefined && last.kind !== "scalar" && this.isBlock(last)) last = last.kind === "object" ? last.entries.at(-1)?.value : last.items.at(-1);
    if (last?.kind === "scalar" && last.range.end <= offset && /^[|>]\d?\+/.test(this.text.slice(last.range.start, last.range.start + 3))) {
      end += /^(?:\r?\n[ \t]*(?=\r?\n|$))*/.exec(this.text.slice(end))?.[0].length ?? 0;
    }
    this.lastEnd = Math.max(this.lastEnd, end);
    return end;
  }

  private lineStart(offset: number): number {
    let lo = 0;
    let hi = this.lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if ((this.lineStarts[mid] as number) <= offset) lo = mid;
      else hi = mid - 1;
    }
    return this.lineStarts[lo] as number;
  }

  /** Where what belongs to a value starts: the line after its key, unless it starts on the same one. */
  private nextLine(from: number, value: Node): number {
    // Not a search of the whole text: a minified document is one long line
    const end = this.text.slice(from, value.range.start + 1).indexOf("\n");
    return end === -1 ? value.range.start : from + end + 1;
  }

  private column(offset: number): number {
    return offset - this.lineStart(offset);
  }

  private dashBefore(item: Node, from: number): number {
    // Comments before the dash can have dashes too
    for (let at = from; at < this.text.length; at = this.text.indexOf("\n", at) + 1) {
      const m = /^[ \t]*(?:(-)(?=\s|$)|(#.*)?(?:\r?\n|$))/.exec(this.text.slice(at, at + 2000).split("\n", 1)[0] + "\n");
      if (m?.[1] !== undefined) return at + m[0].length - 1;
      if (m === null || this.text.indexOf("\n", at) === -1) break;
    }
    return item.range.start;
  }
}

const indent = (lines: readonly string[], by: string): string[] => lines.map((l) => (l === "" ? l : by + l));
const indentAll = (text: string, by: string): string => indent(text.split("\n"), by).join("\n");
/** The lines of a text, all but the first one indented. */
const indentRest = (text: string, by: string): string[] => text.split("\n").map((l, i) => (i === 0 || l === "" ? l : by + l));

/** JSON on one line, with spaces. */
function jsonLine(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(jsonLine).join(", ")}]`;
  if (typeof value !== "object" || value === null) return JSON.stringify(value);
  const entries = Object.entries(value);
  return entries.length === 0 ? "{}" : `{ ${entries.map(([k, v]) => `${JSON.stringify(k)}: ${jsonLine(v)}`).join(", ")} }`;
}
