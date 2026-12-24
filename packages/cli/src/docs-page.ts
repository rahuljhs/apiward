/** `--docs`: a page of a service that shows its APIs, with a form that calls them. */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export interface PageApi {
  readonly name: string;
  /** Its description, from the page. */
  readonly src: string;
  /** Where "Try it" sends requests: a mock of ours, or the API itself. */
  readonly mock?: string;
  readonly server?: string;
}

export interface PageFile {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

/** In the npm package, and in a checkout after `npm run build:docs`. */
const PLACES = ["../../docs/apiward-docs.js", "../../../build/docs/apiward-docs.js"];

/** Scripts and data from this service only, and in nobody's frame. */
const POLICY = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="color-scheme" content="light dark">
    <title>API documentation</title>
    <link rel="icon" href="data:,">
    <link rel="stylesheet" href="page.css">
    <script type="module" src="page.js"></script>
  </head>
  <body><main id="docs"><p>Loading…</p></main></body>
</html>
`;

const CSS = `:root { color-scheme: light dark; font: 15px/1.5 system-ui, sans-serif; }
body { margin: 0; }
apiward-docs { height: 100vh; }
main > :is(p, form) { max-width: 40rem; margin: 3rem auto; padding: 0 1rem; }
input, button { font: inherit; padding: 6px 10px; }
`;

const SCRIPT = `import { renderDocs } from "./apiward-docs.js";
const place = document.getElementById("docs");
const KEY = "apiward-mock-token";
const say = (text) => { const p = document.createElement("p"); p.textContent = text; place.replaceChildren(p); };

function askForToken(wrong) {
  const form = document.createElement("form");
  const label = document.createElement("label");
  const input = Object.assign(document.createElement("input"), { type: "password", id: "token", autocomplete: "off", required: true });
  const button = Object.assign(document.createElement("button"), { textContent: "Open" });
  label.append(wrong ? "That token is wrong. " : "", "Token for the mocks (APIWARD_MOCK_TOKEN): ", input);
  form.append(label, " ", button);
  form.addEventListener("submit", (e) => { e.preventDefault(); void open(input.value); });
  place.replaceChildren(form);
  input.focus();
}

async function open(token) {
  const headers = token ? { "x-mock-token": token } : {};
  const res = await fetch("apis.json", { headers });
  if (res.status === 401) { sessionStorage.removeItem(KEY); askForToken(Boolean(token)); return; }
  if (!res.ok) throw new Error("the list of APIs answered HTTP " + res.status);
  if (token) sessionStorage.setItem(KEY, token); // until the tab is closed
  const { apis } = await res.json();
  if (apis.length === 0) { say("There are no APIs here yet. Reload this page when there are."); return; }
  const names = ["api", "operation", "page"];
  const at = () => new URLSearchParams(location.hash.slice(1));
  const start = Object.fromEntries([...at()].filter(([k]) => names.includes(k)));
  const docs = renderDocs(place, { apis, headers, themeToggle: true, ...start });
  // Each operation has an address, so that people can share it
  addEventListener("hashchange", () => { for (const name of names) docs[name] = at().get(name); });
  docs.addEventListener("apiward-operation", (e) => { location.hash = new URLSearchParams(names.flatMap((n) => (e.detail[n] ? [[n, e.detail[n]]] : []))); });
  docs.addEventListener("apiward-ready", (e) => { document.title = e.detail.title || "API documentation"; });
}
open(sessionStorage.getItem(KEY)).catch((err) => say("The documentation can't be shown: " + err.message));
`;

export class DocsPage {
  private readonly viewer: string;

  /** Throws if the viewer isn't there. */
  constructor() {
    const found = PLACES.map((p) => {
      try {
        return readFileSync(fileURLToPath(new URL(p, import.meta.url)), "utf8");
      } catch {
        return undefined;
      }
    }).find((text) => text !== undefined);
    if (found === undefined) throw new Error("--docs needs apiward-docs.js, which isn't there; in a checkout of Apiward, run npm run build:docs first");
    this.viewer = found;
  }

  static has(path: string): boolean {
    return path === "/docs" || path.startsWith("/docs/");
  }

  /** The files of the page itself, which have nothing to hide. */
  file(path: string): PageFile | undefined {
    if (path === "/docs") return { status: 308, headers: { location: "docs/" }, body: "" };
    const found = ({ "/docs/": ["text/html", HTML], "/docs/page.css": ["text/css", CSS], "/docs/page.js": ["text/javascript", SCRIPT], "/docs/apiward-docs.js": ["text/javascript", this.viewer] } as const)[path as "/docs/"];
    return found === undefined ? undefined : { status: 200, headers: { "content-type": `${found[0]}; charset=utf-8`, "content-security-policy": POLICY, "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" }, body: found[1] };
  }

  list(apis: readonly PageApi[]): PageFile {
    return { status: 200, headers: { "content-type": "application/json" }, body: `${JSON.stringify({ apis }, null, 2)}\n` };
  }

  /** As text: a description must not become a page of this service. */
  description(text: string): PageFile {
    return { status: 200, headers: { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff", "content-security-policy": "sandbox" }, body: text };
  }
}

export interface DescribedFiles {
  /** The path of the first one. */
  readonly entry: string;
  /** The file at a path that a browser made of a reference. */
  read(path: string): string | undefined;
}

/**
 * The files of one description. References such as "../specs/a.yaml" work as on the disk, because all folders
 * above the files are there. They are called "_": who reads the page has no need to know their names.
 */
export function filesOf(entry: string, texts: ReadonlyMap<string, string>): DescribedFiles {
  // "file:///specs/a.yaml" has three parts before the folders
  const partsOf = (uri: string) => uri.split("/").slice(3);
  const all = [...texts.keys()].map(partsOf);
  let shared = all[0]?.slice(0, -1) ?? [];
  for (const parts of all) {
    let n = 0;
    while (n < shared.length && n < parts.length - 1 && shared[n] === parts[n]) n++;
    shared = shared.slice(0, n);
  }
  // A name counts only if a file has it in a reference, or people could find out the others by asking for them
  const written = [...texts.values()].map((text) => text.replaceAll("\\/", "/"));
  const known = (part: string) => written.some((text) => text.includes(`/${part}/`) || text.includes(`/${decoded(part)}/`));
  const files = new Map([...texts].map(([uri, text]) => [partsOf(uri).map(decoded).join("/"), text]));
  return {
    entry: partsOf(entry).map((part, i) => (i < shared.length ? "_" : part)).join("/"),
    read(path) {
      const parts = path.split("/");
      let i = 0;
      for (; i < shared.length && parts[i] === "_"; i++) parts[i] = shared[i] as string;
      if (parts.slice(i, shared.length).some((part) => !known(part))) return undefined;
      return files.get(parts.map(decoded).join("/"));
    },
  };
}

export function decoded(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}
