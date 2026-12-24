/** Which requests "Try it" refuses. Without the engine: the playground loads this before it, and has to say when the engine is missing. */
import type { MockSend } from "./session.ts";

const stepsOf = (target: string): string[] => (target.split(/[?#]/, 1)[0] ?? "").split("/");

/**
 * Why a request isn't sent, and no command for it is shown either. A description that somebody else wrote
 * can have a path such as "/../../admin". And without its value, "/pets/{id}" would be all pets.
 */
export function refusalOf(base: string, path: string, target: string, fields: MockSend["fields"] = []): string | undefined {
  const root = base.replace(/\/+$/, "");
  const { origin, pathname } = new URL(`${root}/`);
  const url = URL.canParse(`${root}${target}`) ? new URL(`${root}${target}`) : undefined;
  // Some servers decode a slash before they look at the dots, or leave out what is after a ";"
  const dots = stepsOf(target).some((s) => s.split(/\\|%2f|%5c/i).some((part) => /^(?:\.|%2e){1,2}(?:;|%3b|$)/i.test(part)));
  if (url === undefined || url.origin !== origin || !url.pathname.startsWith(pathname) || dots) return 'This request isn\'t sent: with "." or ".." in its path, it could leave the API.';
  // An object or a list without anything in it is nothing in a path too
  const empty = fields.find((f) => f.in === "path" && /^(?:\{\s*\}|\[\s*\])?$/.test(f.value.trim()));
  if (empty !== undefined) return `Fill in ${empty.name} first: without it, this would be another request.`;
  const steps = stepsOf(target);
  const without = stepsOf(path).find((s, i) => s.includes("{") && s.replace(/\{[^{}]*\}/g, "") === steps[i]);
  return without === undefined ? undefined : `Fill in ${without} first: without it, this would be another request.`;
}
