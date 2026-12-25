import { get, isArray, isString, parseWaivers, parseYaml, positionAt, type Change, type Position } from "@apiward/engine";

/** Adding a breaking change to the waivers file. */

export interface Accepting {
  /** Where `text` goes: the end of the file. */
  readonly at: Position;
  readonly text: string;
  /** Between the quotes of the reason, after the edit. */
  readonly reason: Position;
}

/**
 * The entry that accepts `change`, for a waivers file with this text ("" for a new file). Its
 * reason is empty, which Apiward doesn't accept: the change is shown until someone writes one.
 * Undefined when it is in the file already, or the file isn't a list that can be added to.
 */
export function accepting(current: string, uri: string, api: string, change: Pick<Change, "kind" | "subject">): Accepting | undefined {
  if (!/\.ya?ml$/i.test(uri)) return undefined;
  const { doc, diagnostics } = parseYaml(current, uri);
  if (doc === undefined || diagnostics.length > 0) return undefined;
  const items = isArray(doc.root) ? doc.root.items : [];
  const text = (node: (typeof items)[number], key: string) => {
    const v = get(node, key);
    if (v === undefined || v.kind !== "scalar") return undefined;
    // An API can be called 2024
    return isString(v) ? v.value : typeof v.value === "number" ? doc.text.slice(v.range.start, v.range.end) : undefined;
  };
  if (items.some((i) => text(i, "change") === change.kind && text(i, "subject") === change.subject && (text(i, "api") ?? api) === api)) return undefined;

  const newline = current.includes("\r\n") ? "\r\n" : "\n";
  const dash = items.length > 0 ? (/^([ \t]*)-[ \t]/m.exec(current)?.[1] ?? "") : "";
  const before = current === "" || current.endsWith("\n") ? "" : newline;
  const lines = [`- change: ${change.kind}`, `  api: ${JSON.stringify(api)}`, `  subject: ${JSON.stringify(change.subject)}`, '  reason: ""'].map((l) => dash + l);
  const added = before + lines.join(newline) + newline;

  // Made only if the file then has this one entry more, whatever its style
  const [was, is] = [parseWaivers(current, uri), parseWaivers(current + added, uri)];
  const filled = parseWaivers(current + added.replace(/""(\s*)$/, '"x"$1'), uri);
  const old = current.trim() === "" || items.length === 0 ? 0 : was.problems.length;
  if (is.changes.length !== was.changes.length || is.waivers.length !== was.waivers.length || is.problems.length !== old + 1) return undefined;
  const last = filled.changes.at(-1);
  if (filled.changes.length !== was.changes.length + 1 || last?.kind !== change.kind || last.subject !== change.subject || last.api !== api) return undefined;

  const at = positionAt({ ...doc, text: current } as typeof doc, current.length);
  return { at, text: added, reason: { line: at.line + (before === "" ? 0 : 1) + 3, column: dash.length + '  reason: "'.length + 1 } };
}
