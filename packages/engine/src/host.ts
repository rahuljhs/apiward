import { PortableURL } from "./portable.ts";

/**
 * Everything that touches the outside world goes through a Host (ADR 0006).
 * The engine never imports runtime-specific modules.
 */
export interface Host {
  /** Read a file as text. Rejects with HostError("not-found") if it doesn't exist. */
  readText(uri: string): Promise<string>;
}

export type HostErrorCode = "not-found" | "denied" | "io";

export class HostError extends Error {
  readonly code: HostErrorCode;
  readonly uri: string;
  constructor(code: HostErrorCode, uri: string, message?: string) {
    super(message ?? `${code}: ${uri}`);
    this.name = "HostError";
    this.code = code;
    this.uri = uri;
  }
}

/** In-memory host for tests and the browser playground. Keys are URIs. */
export class MemoryHost implements Host {
  readonly files: Map<string, string>;
  constructor(files: Record<string, string> | Map<string, string> = {}) {
    this.files = files instanceof Map ? files : new Map(Object.entries(files));
  }
  async readText(uri: string): Promise<string> {
    const text = this.files.get(uri);
    if (text === undefined) throw new HostError("not-found", uri);
    return text;
  }
}

/** Resolve a (possibly relative) reference against a base URI, dropping any fragment. */
/** The URI without its query and fragment. */
export function withoutQuery(uri: string): string {
  const q = uri.indexOf("?");
  const h = uri.indexOf("#");
  const end = q === -1 ? h : h === -1 ? q : Math.min(q, h);
  return end === -1 ? uri : uri.slice(0, end);
}

export function resolveUri(base: string, ref: string): string {
  const url = new PortableURL(ref, base);
  url.hash = "";
  return url.href;
}
