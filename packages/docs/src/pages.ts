/** Markdown pages of the team, next to what the description says. */
import { parseMarkdown, type Block, type Inline } from "./markdown.ts";

export interface OwnPage {
  /** What it is opened by: its address as it was given, or its title. */
  readonly name: string;
  readonly title: string;
  /** Its own address, for links between pages. One that was given as text has none, and `base` is what its links start from. */
  readonly address?: string;
  readonly base?: string;
  readonly blocks: readonly Block[];
  /** The title was the first heading, which isn't in `blocks`. */
  readonly headed?: boolean;
  /** It is still on its way. */
  readonly loading?: boolean;
  /** Why it can't be shown. */
  readonly problem?: string;
}

/** How an open page is told from an open operation, such as "GET /pets". */
export const PAGE = "page:";

export const plain = (list: readonly Inline[]): string => list.map((n) => (typeof n === "string" ? n : n.kind === "break" ? " " : "text" in n ? n.text : plain(n.list))).join("");

/** As GitHub makes them, so that a table of contents works here too. */
export const slugOf = (list: readonly Inline[]): string =>
  plain(list)
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{M}\p{N}\s_-]/gu, "")
    .replaceAll(" ", "-");

/** "guides/getting-started.md" is "Getting started" until its text says more. */
export function titleOf(name: string): string {
  const file = (name.split(/[?#]/, 1)[0] ?? "").split("/").findLast((part) => part !== "") ?? name;
  const words = file.replace(/\.(?:md|markdown)$/i, "").replace(/[-_]/g, " ").trim();
  return words === "" ? name : words.charAt(0).toUpperCase() + words.slice(1);
}

export function readPage(name: string, text: string, base: string, given?: string, file = true): OwnPage {
  let body = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  let title = given;
  // What many tools have at the top of their files
  const end = body.startsWith("---\n") ? body.indexOf("\n---\n", 3) : -1;
  if (end !== -1) {
    const line = body.slice(4, end + 1).split("\n").find((l) => l.startsWith("title:"));
    const value = line?.slice(6).trim().replace(/^(["'])(.*)\1$/, "$2");
    if (value !== undefined && value !== "") title ??= value;
    body = body.slice(end + 5);
  }
  const blocks = parseMarkdown(body, base);
  const [first] = blocks;
  const heading = first?.kind === "h" && first.level === 1 ? plain(first.list) : undefined;
  // The same text isn't there twice
  const headed = heading !== undefined && (title ?? heading).trim() === heading.trim();
  return { name, title: title ?? heading ?? titleOf(name), base, ...(file ? { address: base.split("#", 1)[0] as string } : {}), headed, blocks: headed ? blocks.slice(1) : blocks };
}
