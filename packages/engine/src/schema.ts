import type { Issue } from "./issue.ts";
import type { Document, Node } from "./model.ts";

/**
 * Reserved public API shapes (NFR-EXT-4). Implemented in roadmap Phase 2 together
 * with the JSON Schema validator; used by FR-SC-3, quick fixes and, later,
 * contract-aware mocking (ADR 0008). Declared now so the shapes are designed
 * up front rather than retrofitted.
 */
export interface SchemaRef {
  readonly doc: Document;
  readonly node: Node;
  /** JSON Schema dialect, e.g. "https://json-schema.org/draft/2020-12/schema" or "oas3.0". */
  readonly dialect: string;
}

export interface GenerateOptions {
  /** Same seed and schema always give the same value. */
  readonly seed: number;
  readonly prefer?: "examples" | "generated";
}

/** `input` forbids readOnly properties; `output` forbids writeOnly properties. */
export type Direction = "input" | "output";

export type GenerateExample = (schema: SchemaRef, options: GenerateOptions) => unknown;
export type ValidateInstance = (schema: SchemaRef, value: unknown, options?: { readonly direction?: Direction }) => Issue[];
