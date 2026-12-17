/**
 * The only runtime globals the engine may use. Each one exists in every
 * supported runtime (Node, Bun, Deno, browsers). tsconfig.core.json has no
 * Node or DOM types, so anything not listed here fails to type-check.
 */
interface PortableURL {
  href: string;
  hash: string;
  protocol: string;
}

interface Portable {
  URL: new (input: string, base?: string) => PortableURL;
}

const g = globalThis as unknown as Portable;

export const PortableURL = g.URL;
