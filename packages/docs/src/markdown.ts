/**
 * The Markdown that API descriptions use, as a tree. Descriptions aren't
 * trusted: HTML stays text, links go to web pages and mail only, and pictures
 * become links, so that nothing is loaded from elsewhere. Takes linear time.
 *
 * Pages of the team have a `base`, the address of their file: links can start
 * from it, and pictures are shown.
 */
export type Inline = string | { readonly kind: "code"; readonly text: string } | { readonly kind: "strong" | "em"; readonly list: readonly Inline[] } | { readonly kind: "link"; readonly href: string; readonly list: readonly Inline[] } | { readonly kind: "image"; readonly src: string; readonly text: string } | { readonly kind: "break" };

export type Block =
  | { readonly kind: "p"; readonly list: readonly Inline[] }
  | { readonly kind: "h"; readonly level: number; readonly list: readonly Inline[] }
  | { readonly kind: "code"; readonly text: string }
  | { readonly kind: "list"; readonly ordered: boolean; readonly start: number; readonly items: readonly (readonly Block[])[] }
  | { readonly kind: "quote"; readonly blocks: readonly Block[] }
  | { readonly kind: "table"; readonly head: readonly (readonly Inline[])[]; readonly rows: readonly (readonly (readonly Inline[])[])[] }
  | { readonly kind: "rule" };

const MOST_DEPTH = 6;
const BULLET = /^( {0,3})([-*+]|\d{1,9}[.)])(?: {1,4}(?=\S)| *$)/;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+|$)/;
const RULE = /^ {0,3}(?:(?:- *){3,}|(?:\* *){3,}|(?:_ *){3,})$/;

export function parseMarkdown(text: string, base?: string): Block[] {
  return blocks(text.replace(/\r\n?/g, "\n").replace(/\t/g, "    ").split("\n"), 0, base);
}

const isTable = (lines: readonly string[], i: number) => (lines[i] ?? "").includes("|") && /^[\s|:-]+$/.test(lines[i + 1] ?? "") && (lines[i + 1] ?? "").includes("-") && (lines[i + 1] ?? "").includes("|");
const starts = (line: string) => FENCE.test(line) || HEADING.test(line) || RULE.test(line) || BULLET.test(line) || /^ {0,3}>/.test(line);

function blocks(lines: readonly string[], depth: number, base: string | undefined): Block[] {
  const out: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] as string;
    if (line.trim() === "") {
      i++;
      continue;
    }
    const fence = FENCE.exec(line)?.[1];
    if (fence !== undefined) {
      const code: string[] = [];
      for (i++; i < lines.length; i++) {
        const end = (lines[i] as string).trim();
        if (end.length >= fence.length && end === (fence[0] as string).repeat(end.length)) break;
        code.push(lines[i] as string);
      }
      i++;
      out.push({ kind: "code", text: code.join("\n") });
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading !== null) {
      out.push({ kind: "h", level: (heading[1] as string).length, list: parseInline(line.slice(heading[0].length).trim(), 0, base) });
      i++;
      continue;
    }
    if (RULE.test(line)) {
      out.push({ kind: "rule" });
      i++;
      continue;
    }
    if (depth < MOST_DEPTH && /^ {0,3}>/.test(line)) {
      const inner: string[] = [];
      for (; i < lines.length && /^ {0,3}>/.test(lines[i] as string); i++) inner.push((lines[i] as string).replace(/^ {0,3}> ?/, ""));
      out.push({ kind: "quote", blocks: blocks(inner, depth + 1, base) });
      continue;
    }
    const bullet = depth < MOST_DEPTH ? BULLET.exec(line) : null;
    if (bullet !== null) {
      const ordered = /\d/.test(bullet[2] as string);
      const items: Block[][] = [];
      for (;;) {
        const mark = BULLET.exec(lines[i] ?? "");
        if (mark === null || /\d/.test(mark[2] as string) !== ordered || RULE.test(lines[i] as string)) break;
        const width = mark[0].length;
        const inner = [(lines[i] as string).slice(width)];
        for (i++; i < lines.length; i++) {
          const next = lines[i] as string;
          const indent = next.length - next.trimStart().length;
          if (next.trim() === "") {
            // A list goes on after an empty line only with what is indented, or another item
            const after = lines[i + 1] ?? "";
            if (after.trim() === "" || after.length - after.trimStart().length < Math.min(width, 2)) break;
            inner.push("");
          } else if (indent >= Math.min(width, 2)) inner.push(next.slice(Math.min(indent, width)));
          else if (starts(next) || (lines[i - 1] as string).trim() === "") break;
          else inner.push(next);
        }
        items.push(blocks(inner, depth + 1, base));
        if ((lines[i] ?? "").trim() === "" && BULLET.test(lines[i + 1] ?? "")) i++;
      }
      out.push({ kind: "list", ordered, start: Number.parseInt(bullet[2] as string, 10) || 1, items });
      continue;
    }
    if (isTable(lines, i)) {
      const head = cells(line, base);
      const rows: Inline[][][] = [];
      for (i += 2; i < lines.length && (lines[i] as string).includes("|"); i++) rows.push(cells(lines[i] as string, base).slice(0, head.length));
      out.push({ kind: "table", head, rows });
      continue;
    }
    const text = [line.trim()];
    for (i++; i < lines.length && (lines[i] as string).trim() !== "" && !starts(lines[i] as string) && !isTable(lines, i); i++) text.push(/ {2}$/.test(lines[i - 1] as string) ? `\n${(lines[i] as string).trim()}` : (lines[i] as string).trim());
    out.push({ kind: "p", list: parseInline(text.join(" ").replaceAll(" \n", "\n"), 0, base) });
  }
  return out;
}

function cells(line: string, base: string | undefined): Inline[][] {
  const inner: string = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  const out: string[] = [];
  let cell = "";
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === "\\" && inner[i + 1] === "|") {
      cell += "|";
      i++;
    } else if (inner[i] === "|") {
      out.push(cell);
      cell = "";
    } else cell += inner[i];
  }
  return [...out, cell].map((c) => parseInline(c.trim(), 0, base));
}

/** Where the next place is that `is` accepts, for each place. */
function nexts(text: string, is: (i: number) => boolean): Int32Array {
  const out = new Int32Array(text.length + 2).fill(-1);
  for (let i = text.length - 1; i >= 0; i--) out[i] = is(i) ? i : (out[i + 1] as number);
  return out;
}

/** Where each `[` ends, for each place. Brackets in code and after a backslash don't count. */
function pairs(text: string): Int32Array {
  const out = new Int32Array(text.length).fill(-1);
  const tick = nexts(text, (i) => text[i] === "`");
  const open: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "\\") i++;
    else if (c === "`") i = Math.max(i, tick[i + 1] as number);
    else if (c === "[") open.push(i);
    else if (c === "]") {
      const from = open.pop();
      if (from !== undefined) out[from] = i;
    }
  }
  return out;
}

/** What is in a link has no links of its own. */
const unlinked = (list: readonly Inline[]): Inline[] => list.flatMap((n) => (typeof n === "string" || !("list" in n) ? [n] : n.kind === "link" ? unlinked(n.list) : [{ ...n, list: unlinked(n.list) }]));

const isWord = (c: string | undefined) => c !== undefined && /[\p{L}\p{N}]/u.test(c);
const isSpace = (c: string | undefined) => c === undefined || /\s/.test(c);

export function parseInline(text: string, depth = 0, base?: string): Inline[] {
  const out: Inline[] = [];
  let plain = "";
  const add = (node: Inline) => {
    if (plain !== "") out.push(plain);
    plain = "";
    out.push(node);
  };
  let ends: Int32Array | undefined;
  const made = new Map<string, Int32Array>();
  const next = (what: string, from: number, is: (i: number) => boolean): number => {
    let list = made.get(what);
    if (list === undefined) made.set(what, (list = nexts(text, is)));
    return from > text.length ? -1 : (list[from] as number);
  };
  for (let i = 0; i < text.length; ) {
    const c = text[i] as string;
    if (c === "\\" && /[!-/:-@[-`{-~]/.test(text[i + 1] ?? "")) {
      plain += text[i + 1];
      i += 2;
      continue;
    }
    if (c === "\n") {
      add({ kind: "break" });
      i++;
      continue;
    }
    if (c === "`") {
      let width = 1;
      while (text[i + width] === "`") width++;
      const end = width > 3 ? -1 : next(`code ${width}`, i + width, (j) => text[j] === "`" && text[j - 1] !== "`" && text.startsWith("`".repeat(width), j) && text[j + width] !== "`");
      if (end !== -1) {
        add({ kind: "code", text: text.slice(i + width, end).trim() });
        i = end + width;
      } else {
        plain += text.slice(i, i + width);
        i += width;
      }
      continue;
    }
    if ((c === "*" || c === "_") && depth < MOST_DEPTH) {
      const mark = text[i + 1] === c ? c + c : c;
      const w = mark.length;
      const end = isSpace(text[i + w]) || (c === "_" && isWord(text[i - 1])) ? -1 : next(mark, i + w + 1, (j) => text.startsWith(mark, j) && !isSpace(text[j - 1]) && (w === 2 || (text[j - 1] !== c && text[j + 1] !== c)) && (c === "*" || !isWord(text[j + w])));
      if (end !== -1) {
        add({ kind: w === 2 ? "strong" : "em", list: parseInline(text.slice(i + w, end), depth + 1, base) });
        i = end + w;
      } else {
        plain += mark;
        i += w;
      }
      continue;
    }
    const image = c === "!" && text[i + 1] === "[";
    if ((c === "[" || image) && depth < MOST_DEPTH) {
      const from = i + (image ? 2 : 1);
      const close = (ends ??= pairs(text))[from - 1] as number;
      const middle = text[close + 1] === "(" ? close : -1;
      const end = middle === -1 ? -1 : next(")", middle + 2, (j) => text[j] === ")");
      const href = end === -1 ? undefined : safeLink(text.slice(middle + 2, end).trim().split(/\s/, 1)[0] ?? "", base);
      if (end !== -1) {
        const inner = parseInline(text.slice(from, middle), depth + 1, base);
        if (href !== undefined && image && base !== undefined && !href.startsWith("mailto:")) add({ kind: "image", src: href, text: text.slice(from, middle) });
        else if (href !== undefined) add({ kind: "link", href, list: inner.length > 0 ? unlinked(inner) : [href] });
        else for (const node of inner) add(node);
        i = end + 1;
        continue;
      }
    }
    if (c === "<") {
      const tag = /^<br\s{0,3}\/?>/i.exec(text.slice(i, i + 9))?.[0];
      if (tag !== undefined) {
        add({ kind: "break" });
        i += tag.length;
        continue;
      }
    }
    if (c === "h" && !isWord(text[i - 1]) && /^https?:\/\//.test(text.slice(i, i + 8))) {
      const end = next("url", i, (j) => /[\s<>"'`)\]]/.test(text[j] as string));
      const url = text.slice(i, end === -1 ? undefined : end).replace(/[.,;:!?*_]{1,20}$/, "");
      const href = safeLink(url);
      if (href !== undefined) {
        add({ kind: "link", href, list: [url] });
        i += url.length;
        continue;
      }
    }
    plain += c;
    i++;
  }
  if (plain !== "") out.push(plain);
  return out;
}

/** Only addresses that can't run anything. With a `base`, they can start from there. */
export function safeLink(url: string, base?: string): string | undefined {
  const href = url.replace(/^<|>$/g, "");
  // A place in the same page, which can also be one that isn't on the web
  if (base !== undefined && href.startsWith("#")) return `${base.split("#", 1)[0]}${href}`;
  if (base !== undefined && href !== "" && URL.canParse(href, base)) {
    const to = new URL(href, base);
    return ["http:", "https:", "mailto:"].includes(to.protocol) ? to.href : undefined;
  }
  return /^(?:https?:\/\/|mailto:)[^\s]/i.test(href) ? href : undefined;
}
