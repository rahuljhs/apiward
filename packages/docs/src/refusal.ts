/** Which requests "Try it" refuses. Without the engine: the playground loads this before it, and has to say when the engine is missing. */
import type { MockSent } from "./session.ts";

/**
 * Why a request isn't sent, and no command for it is shown either. A description that somebody else wrote
 * can have a path such as "/../../admin". And without its value, "/pets/{id}" would be all pets.
 */
export function refusalOf(base: string, { target, missing }: Pick<MockSent["request"], "target" | "missing">): string | undefined {
  const root = base.replace(/\/+$/, "");
  const { origin, pathname } = new URL(`${root}/`);
  const url = URL.canParse(`${root}${target}`) ? new URL(`${root}${target}`) : undefined;
  // A browser leaves out tabs and newlines, and spaces at the end
  const path = target.replace(/[^!-\uffff]/g, "").split(/[?#]/, 1)[0] ?? "";
  // Some servers decode a slash before they look at the dots, or leave out what is after a ";"
  const dots = path.split(/[\\/]|%2f|%5c/i).some((part) => /^(?:\.|%2e){1,2}(?:;|%3b|$)/i.test(part));
  if (url === undefined || url.origin !== origin || !url.pathname.startsWith(pathname) || dots) return 'This request isn\'t sent: with "." or ".." in its path, it could leave the API.';
  return missing === undefined ? undefined : `Fill in ${missing} first: without it, this would be another request.`;
}
