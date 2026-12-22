/** Finds the path template for a request. Time is linear in the length of the path, for each template. */

/** Text, or the name of a parameter. */
type Piece = { readonly text: string } | { readonly name: string };

export interface Template<T> {
  readonly segments: readonly (readonly Piece[])[];
  readonly target: T;
}

export function template<T>(path: string, target: T): Template<T> {
  // AWS and others tell operations apart with "#…" or "?…"
  const clean = path.split(/[?#]/, 1)[0] as string;
  return { segments: clean.split("/").slice(1).map(pieces), target };
}

function pieces(segment: string): Piece[] {
  const out: Piece[] = [];
  let at = 0;
  while (at < segment.length) {
    const open = segment.indexOf("{", at);
    const close = open === -1 ? -1 : segment.indexOf("}", open);
    if (close === -1) break;
    if (open > at) out.push({ text: segment.slice(at, open) });
    out.push({ name: segment.slice(open + 1, close) });
    at = close + 1;
  }
  if (at < segment.length) out.push({ text: at === 0 ? decoded(segment) : segment.slice(at) });
  return out;
}

export function decoded(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** The templates that a path fits, with the values as they were sent. Those with more fixed text come first. */
export function match<T>(templates: readonly Template<T>[], path: string): { readonly target: T; readonly values: ReadonlyMap<string, string> }[] {
  const segments = path.split("/").slice(1);
  const found: { target: T; values: Map<string, string>; fixed: readonly number[] }[] = [];
  for (const t of templates) {
    if (t.segments.length !== segments.length) continue;
    const values = new Map<string, string>();
    if (t.segments.every((s, i) => fits(s, segments[i] as string, values))) found.push({ target: t.target, values, fixed: t.segments.map((s) => (s.every((p) => "text" in p) ? 2 : s.length > 1 ? 1 : 0)) });
  }
  return found.sort((a, b) => {
    const i = a.fixed.findIndex((n, i) => n !== b.fixed[i]);
    return i === -1 ? 0 : (b.fixed[i] as number) - (a.fixed[i] as number);
  });
}

function fits(template: readonly Piece[], segment: string, values: Map<string, string>): boolean {
  if (template.every((p) => "text" in p)) return template.map((p) => (p as { text: string }).text).join("") === decoded(segment);
  let at = 0;
  let open: string | undefined;
  for (const [i, p] of template.entries()) {
    if ("name" in p) {
      if (open !== undefined) return false; // two in a row: where one ends isn't known
      open = p.name;
      continue;
    }
    const last = i === template.length - 1;
    const start = open === undefined ? (segment.startsWith(p.text, at) ? at : -1) : last ? (segment.endsWith(p.text) ? segment.length - p.text.length : -1) : segment.indexOf(p.text, at + 1);
    if (start === -1 || (open !== undefined && start <= at)) return false;
    if (open !== undefined) values.set(open, segment.slice(at, start));
    open = undefined;
    at = start + p.text.length;
  }
  if (open === undefined) return at === segment.length;
  if (at >= segment.length) return false;
  values.set(open, segment.slice(at));
  return true;
}
