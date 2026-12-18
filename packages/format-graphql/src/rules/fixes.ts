import { closest, isClearTypo, type Document, type Fix, type Node } from "@apiward/engine";
import { parseGraphql } from "../syntax/parser.ts";
import type { Field, InputValue, Loc, TypeDef } from "../model.ts";

/** Put `text` in the place of some of the document's text. */
export function replace(title: string, loc: Loc, start: number, end: number, text: string, how: Pick<Fix, "safe" | "decision"> = {}): Fix {
  const { doc } = loc;
  const parses = (t: string) => parseGraphql(t, doc.uri).diagnostics.every((d) => d.severity === "warn");
  return { title, doc, change: { edit: { start, end, text }, at: [...loc.pointer, start, text], parses }, ...how };
}

/** Where `name` is written in a node: inside `[Name!]!`, or after a directive's `@`. */
function nameIn(doc: Document, node: Node, name: string): { start: number; end: number } | undefined {
  const m = new RegExp(`(?<![A-Za-z0-9_])${name}(?![A-Za-z0-9_])`).exec(doc.text.slice(node.range.start, node.range.end));
  return m ? { start: node.range.start + m.index, end: node.range.start + m.index + name.length } : undefined;
}

/** Other names for a misspelled one. */
export function renames(name: string, known: Iterable<string>, loc: Loc, prefix = ""): Fix[] {
  const at = loc.key === name && loc.parent?.kind === "object" ? loc.parent.entries.find((e) => e.value === loc.node)?.keyRange : nameIn(loc.doc, loc.node, name);
  if (at === undefined) return [];
  return closest(name, known).map((k, _, all) => {
    const sameLetters = k.toLowerCase() === name.toLowerCase();
    // UserV1 and UserV2 are two things, and so can short names be
    const likely = isClearTypo(name, k) && k.replace(/\D/g, "") === name.replace(/\D/g, "");
    return replace(`Change to "${prefix}${k}"`, loc, at.start, at.end, k, { ...(sameLetters && all.length === 1 && { safe: true }), ...(!likely && { decision: true }) });
  });
}

/** `String!` → `String`. */
export function makeOptional(value: InputValue, how: Pick<Fix, "decision"> = {}): Fix[] {
  const { end } = value.typeLoc.node.range;
  return value.typeLoc.doc.text[end - 1] === "!" ? [replace(`Make it optional: ${value.type.slice(0, -1)}`, value.typeLoc, end - 1, end, "", how)] : [];
}

/** Add a field that an interface asks for, after the type's other fields. */
export function addField(type: TypeDef, want: Field): Fix[] {
  const { loc } = type;
  const own = [...type.fields.values()].filter((f) => f.loc.doc === loc?.doc && loc.pointer.every((p, i) => f.loc.pointer[i] === p));
  const last = own.at(-1);
  if (loc === undefined || last === undefined) return []; // no { } to put it in
  const { text } = loc.doc;
  const args = [...want.args.values()].map(argument);
  const field = `${want.name}${args.length > 0 ? `(${args.join(", ")})` : ""}: ${want.type}`;
  const title = `Add "${field}"`;
  const { start, end } = last.loc.node.range;
  const indent = /(?:^|[\r\n])([ \t]*)$/.exec(text.slice(0, start))?.[1];
  const rest = /^[ \t,]*(?:#[^\r\n]*)?(?=\r?\n)/.exec(text.slice(end))?.[0];
  if (indent === undefined || rest === undefined) return [replace(title, loc, end, end, `${own.length > 1 && /,\s*$/.test(text.slice(0, start)) ? "," : ""} ${field}`)];
  const at = end + rest.length; // a comment stays on its own field
  return [replace(title, loc, at, at, `${text.startsWith("\r\n", at) ? "\r\n" : "\n"}${indent}${field}`)];
}

/** Add an argument that an interface asks for. */
export function addArgument(field: Field, want: InputValue): Fix[] {
  const { doc, node, parent, key } = field.loc;
  const last = [...field.args.values()].at(-1);
  const nameEnd = parent?.kind === "object" ? parent.entries.find((e) => e.key === key && e.value === node)?.keyRange.end : undefined;
  const at = last?.loc.node.range.end ?? nameEnd;
  if (at === undefined) return [];
  return [replace(`Add the argument "${argument(want)}"`, { ...field.loc, doc }, at, at, last ? `, ${argument(want)}` : `(${argument(want)})`)];
}

function argument(a: InputValue): string {
  const value = a.default && a.loc.doc.text.slice(a.default.range.start, a.default.range.end);
  return `${a.name}: ${a.type}${value === undefined ? "" : ` = ${value}`}`;
}
