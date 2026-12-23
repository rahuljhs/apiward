/** An API as its readers see it (ADR 0010). A format pack makes it, and `@apiward/docs` shows it. Everything here is plain data, so that it can come from a worker. Texts named `about` are Markdown, and not to be trusted. */
import type { PointerSegment } from "./model.ts";


export interface DocsOverview {
  readonly title: string;
  readonly version?: string;
  /** Such as "OpenAPI 3.1.0". */
  readonly format: string;
  readonly about?: string;
  /** Addresses, with the default values of their variables. */
  readonly servers: readonly { readonly url: string; readonly about?: string }[];
  readonly security: readonly { readonly name: string; readonly how: string; readonly about?: string }[];
  readonly groups: readonly DocsGroup[];
  readonly operations: readonly DocsEntry[];
  /** Whom to ask, and what is allowed. Addresses are as they are written, and can be anything. */
  readonly contact?: { readonly name?: string; readonly url?: string; readonly email?: string };
  readonly license?: { readonly name: string; readonly url?: string };
  readonly terms?: string;
  readonly more?: { readonly url: string; readonly about?: string };
}

export interface DocsGroup {
  /** Empty for operations that belong to nothing. */
  readonly name: string;
  readonly about?: string;
  /** Places in `operations`. */
  readonly operations: readonly number[];
}

/** The operations of the mock come first, in the same order. */
export interface DocsEntry {
  readonly method: string;
  readonly path: string;
  readonly title?: string;
  readonly deprecated: boolean;
  /** The API sends it, so nobody can call it. */
  readonly webhook: boolean;
}

export interface DocsOperation extends DocsEntry {
  readonly about?: string;
  readonly id?: string;
  /** More to read elsewhere. */
  readonly link?: { readonly url: string; readonly about?: string };
  /** Its own, when it isn't on those of the API. */
  readonly servers?: DocsOverview["servers"];
  /** One of these lists is needed. An empty one means that it also works without credentials. */
  readonly security: readonly (readonly { readonly name: string; readonly how: string; readonly scopes: readonly string[] }[])[];
  readonly parameters: readonly DocsParameter[];
  readonly body?: { readonly required: boolean; readonly about?: string; readonly media: readonly DocsMedia[] };
  readonly responses: readonly { readonly name: string; readonly about?: string; readonly headers: readonly DocsParameter[]; readonly media: readonly DocsMedia[] }[];
}

export interface DocsParameter {
  readonly name: string;
  /** Such as "query". */
  readonly in: string;
  readonly required: boolean;
  readonly deprecated: boolean;
  readonly about?: string;
  readonly schema: DocsSchema;
}

export interface DocsMedia {
  readonly type: string;
  readonly schema?: DocsSchema;
}

export interface DocsSchema {
  /** Such as "integer" or "array of Pet". */
  readonly type: string;
  readonly about?: string;
  /** Limits, such as "at most 100". */
  readonly facts: readonly string[];
  /** The only values that are allowed, as JSON. */
  readonly values?: readonly string[];
  readonly example?: string;
  readonly deprecated?: boolean;
  /** "read-only" or "write-only". */
  readonly access?: string;
  readonly properties?: readonly { readonly name: string; readonly required: boolean; readonly schema: DocsSchema }[];
  /** Choices. With several, each of them counts. */
  readonly variants?: readonly { readonly how: string; readonly list: readonly DocsSchema[] }[];
  /** What is known about each item of a list. What is inside of the items is in `properties` and `variants`. */
  readonly items?: DocsSchema;
  /** There is more inside: ask for the schema with this key. */
  readonly more?: string;
  /** Why it can't be shown. */
  readonly problem?: string;
}

export interface ApiDocs {
  overview(): DocsOverview;
  operation(index: number): DocsOperation | undefined;
  schema(key: string): DocsSchema | undefined;
  /** Where an operation is written, then what it belongs to, such as its path, and then where that is named: it can be in another file. */
  writtenAt(index: number): readonly { readonly uri: string; readonly pointer: readonly PointerSegment[] }[];
}
