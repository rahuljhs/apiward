/** What teams use to put the documentation into their own pages. Published as `apiward/docs`. */

export interface DocsOptions {
  /** The address of a Swagger 2.0 or OpenAPI 3 description, in YAML or JSON. */
  src?: string;
  /** The description itself, instead of `src`: its text, or the object that it stands for. */
  spec?: string | object;
  /** Your own pages in Markdown, below the overview: addresses, or texts with a title. */
  pages?: readonly DocsOwnPage[];
  /** The page to open, by its address as it is in `pages`, or by its title if it is a text. */
  page?: string;
  /** Without one, it is light or dark as the page's `color-scheme` says. `auto` follows the system. */
  theme?: "light" | "dark" | "auto";
  /** A button for readers to change between light and dark. Their choice is remembered. */
  themeToggle?: boolean;
  /** The operation to open, such as "GET /pets/{petId}". */
  operation?: string;
  /** `client` shows the request on top and its answer below, as API clients do. Readers can switch, and their choice is remembered. */
  layout?: "docs" | "client";
  /** `false` leaves out the form that tries an operation. */
  tryIt?: boolean;
}

/** Without a title, a file has the one in its first heading. */
export type DocsOwnPage = string | { readonly src: string; readonly title?: string } | { readonly title: string; readonly text: string };

/** `<apiward-docs src="/openapi.yaml"></apiward-docs>` */
export interface ApiwardDocsElement extends HTMLElement {
  src: string | null;
  spec: string | object | undefined;
  theme: "light" | "dark" | "auto" | null;
  operation: string | null;
  pages: readonly DocsOwnPage[];
  page: string | null;
  layout: "docs" | "client";
  themeToggle: boolean;
  tryIt: boolean;
}

export interface ApiwardDocsEventMap {
  /** The description is there and shown. */
  "apiward-ready": CustomEvent<{ title: string; operations: string[] }>;
  /** A reader opened an operation, or a page of your own. Both are `null` for the overview. */
  "apiward-operation": CustomEvent<{ operation: string | null; page: string | null }>;
  /** A reader chose light or dark, so that the page around can follow. */
  "apiward-theme": CustomEvent<{ theme: "light" | "dark" }>;
  /** The description can't be shown. */
  "apiward-error": CustomEvent<{ message: string }>;
}
