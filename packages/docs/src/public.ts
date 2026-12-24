/** What teams use to put the documentation into their own pages. Published as `apiward/docs`. */

export interface DocsOptions {
  /** The address of a Swagger 2.0 or OpenAPI 3 description, in YAML or JSON. */
  src?: string;
  /** The description itself, instead of `src`: its text, or the object that it stands for. */
  spec?: string | object;
  /** Several descriptions instead of one, such as the versions of an API, with a list to choose from. The first is shown at first. */
  apis?: readonly DocsApi[];
  /** The one of `apis` to show, by its name. */
  api?: string;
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
  /** The tools that readers can export all operations for. `false` or an empty list leaves out the buttons, and without it both are there. */
  export?: readonly DocsExport[] | boolean;
  /** `false` leaves out the form that tries an operation. */
  tryIt?: boolean;
  /** The address of the real API. "Try it" sends requests there, and not to the mock in the page. */
  server?: string;
  /** The address of the API in `apiward mock`, to send requests there. */
  mock?: string;
  /** Sent with requests to `server` or `mock`, and for descriptions on this site. */
  headers?: Readonly<Record<string, string>>;
}

export type DocsExport = "postman" | "bruno";

/** Without a name, it is what tells the addresses apart: "v1" and "v2" for "v1/openapi.yaml" and "v2/openapi.yaml". */
export type DocsApi = string | (({ readonly src: string; readonly name?: string } | { readonly spec: string | object; readonly name: string }) & { readonly server?: string; readonly mock?: string });

/** Without a title, a file has the one in its first heading. */
export type DocsOwnPage = string | { readonly src: string; readonly title?: string } | { readonly title: string; readonly text: string };

/** `<apiward-docs src="/openapi.yaml"></apiward-docs>` */
export interface ApiwardDocsElement extends HTMLElement {
  src: string | null;
  spec: string | object | undefined;
  apis: readonly DocsApi[];
  api: string | null;
  theme: "light" | "dark" | "auto" | null;
  operation: string | null;
  pages: readonly DocsOwnPage[];
  page: string | null;
  layout: "docs" | "client";
  get export(): readonly DocsExport[];
  set export(value: readonly DocsExport[] | boolean | string | null | undefined);
  themeToggle: boolean;
  tryIt: boolean;
  server: string | null;
  mock: string | null;
  headers: Readonly<Record<string, string>>;
}

export interface ApiwardDocsEventMap {
  /** The description is there and shown. */
  "apiward-ready": CustomEvent<{ title: string; operations: string[]; api: string | null }>;
  /** A reader opened an operation, a page of your own, or another one of `apis`. The first two are `null` for the overview, and `api` without a list. */
  "apiward-operation": CustomEvent<{ operation: string | null; page: string | null; api: string | null }>;
  /** A reader chose light or dark, so that the page around can follow. */
  "apiward-theme": CustomEvent<{ theme: "light" | "dark" }>;
  /** The description can't be shown. */
  "apiward-error": CustomEvent<{ message: string }>;
}
