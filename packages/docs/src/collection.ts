/** The operations as a collection for Postman or Bruno. */
import type { ApiDocs, ApiMock, DocsOperation, DocsOverview, MockField, MockListing } from "@apiward/engine";

export const COLLECTIONS = { postman: "Postman", bruno: "Bruno" } as const;
export type CollectionKind = keyof typeof COLLECTIONS;
export interface CollectionFile {
  readonly name: string;
  readonly text: string;
  /** Operations that aren't in it: a text of theirs isn't valid, or the file would be too large. */
  readonly skipped: readonly string[];
}

interface Pair {
  readonly name: string;
  readonly value: string;
  readonly about?: string | undefined;
  /** What isn't required is there, but isn't sent until somebody wants it. */
  readonly on: boolean;
}
type Auth = { readonly kind: "none" } | { readonly kind: "bearer" } | { readonly kind: "basic" } | { readonly kind: "key"; readonly name: string; readonly value: string; readonly where: "header" | "query" };
type Body = { readonly kind: "text"; readonly type: string; readonly text: string } | { readonly kind: "pairs"; readonly pairs: readonly Pair[] } | { readonly kind: "parts"; readonly parts: readonly (Omit<Pair, "value"> & { readonly value?: string })[] } | { readonly kind: "file"; readonly type: string };
interface Request {
  readonly name: string;
  readonly method: string;
  readonly base: string;
  /** With names such as ":petId" for the parameters in it. */
  readonly path: string;
  /** These two as they are sent: the tools don't encode everything themselves. */
  readonly inPath: readonly Pair[];
  readonly query: readonly Pair[];
  readonly headers: readonly Pair[];
  readonly auth: Auth;
  readonly body?: Body | undefined;
  readonly about: string;
}
interface Folder {
  readonly name: string;
  readonly about: string;
  readonly requests: readonly Request[];
}
interface Collection {
  readonly name: string;
  readonly about: string;
  readonly variables: ReadonlyMap<string, string>;
  readonly servers: DocsOverview["servers"];
  readonly folders: readonly Folder[];
  readonly skipped: readonly string[];
}

const FORM = "application/x-www-form-urlencoded";
const mediaType = (type: string) => (type.split(";", 1)[0] ?? "").trim().toLowerCase();
/** These tools replace `{{name}}` with what people keep in variables, such as passwords. A description must not ask for them. */
const safe = (text: string): string => text.replace(/\{(?=\{)/g, "{ ");
const decoded = (text: string): string => {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
};
const plain = (part: string) => decoded(part.replaceAll("+", " "));
/** As they are sent, or as they are meant. */
const pairsIn = (text: string, read = (part: string) => part): [string, string][] =>
  text === "" ? [] : text.split("&").map((pair) => {
    const at = pair.indexOf("=");
    return at === -1 ? [read(pair), ""] : [read(pair.slice(0, at)), read(pair.slice(at + 1))];
  });
const WEB = /^https?:\/\//i;
type Servers = DocsOverview["servers"];
/** The one that requests can go to, as in the docs. Some descriptions have those for sockets first. */
const serverOf = (servers: Servers): string | undefined => (servers.find((s) => WEB.test(s.url)) ?? servers.find((s) => s.url.startsWith("//")) ?? servers.find((s) => !s.url.includes("://")) ?? servers[0])?.url;
/** In characters, before it is indented. Many operations can share a long example, and each has a copy. */
const LARGEST = 20_000_000;

/** An address that starts from that of the description starts from `near` here. */
function addressOf(url: string | undefined, near = "http://localhost"): string {
  const whole = url === undefined || (/^[a-z][a-z\d+.-]*:\/\//i.test(url) && !WEB.test(url)) ? near : /^https?:\/\//i.test(url) ? url : url.startsWith("//") ? `https:${url}` : `${/^https?:\/\/[^/?#]*/i.exec(near)?.[0] ?? "http://localhost"}${url.startsWith("/") ? "" : "/"}${url}`;
  return safe(whole.replace(/\/$/, ""));
}

/**
 * The variables of a collection. A variable of the same name in somebody's own
 * environment counts more than the one here, and would be sent to the server
 * of the description. So the names start with what no description can choose.
 */
class Variables {
  readonly values = new Map<string, string>();
  private readonly names = new Map<string, string>();
  private readonly last = new Map<string, number>();

  /** `what` is the same for the same thing, and `name` is what it is called if that isn't taken. */
  use(what: string, name: string, value = ""): string {
    let known = this.names.get(what);
    if (known === undefined) {
      const plain = name.replace(/[^\w-]/g, "_").slice(0, 100);
      known = plain;
      let i = this.last.get(plain) ?? 1;
      while (this.values.has(known)) known = `${plain}_${++i}`;
      this.last.set(plain, i);
      this.names.set(what, known);
      this.values.set(known, value);
    }
    return `{{${known}}}`;
  }

  credential(name: string): string {
    return this.use(name, `credential_${name}`);
  }

  key(where: string, name: string): string {
    return this.use(`key ${where} ${name}`, `credential_key_${name}`);
  }
}

/** Bruno makes files of the names, and some systems don't tell "A" from "a". */
function names(): (name: string) => string {
  const taken = new Set<string>();
  const last = new Map<string, number>();
  return (name) => {
    const plain = safe(name).replace(/\s+/g, " ").trim().slice(0, 200) || "Request";
    let out = plain;
    let i = last.get(plain.toLowerCase()) ?? 1;
    while (taken.has(out.toLowerCase())) out = `${plain} (${++i})`;
    last.set(plain.toLowerCase(), i);
    taken.add(out.toLowerCase());
    return out;
  };
}

function requestOf(o: DocsOperation, mock: MockListing, variables: Variables, name: string, base: string): Request {
  const form = mock.form();
  const credentials = form.fields.filter((f) => f.credential === true);
  const fields = form.fields.filter((f) => f.credential !== true);
  const [body] = form.bodies;
  const wanted = (f: MockField) => ({ in: f.in, name: f.name, value: f.value !== "" ? f.value : (f.example ?? "") });
  const alone = (f: MockField) => mock.request([wanted(f)], undefined, false);
  // One at a time, so that each keeps its description, and is written as the description says
  const query = fields.filter((f) => f.in === "query" || f.in === "querystring").flatMap((f): Pair[] => {
    const pairs = pairsIn(alone(f).query);
    // An empty value isn't sent, but people have to know about it
    if (pairs.length === 0 && f.in === "query") pairs.push([encodeURIComponent(f.name), ""]);
    return pairs.map(([key, value]) => ({ name: safe(key), value: safe(value), about: f.about, on: f.required }));
  });
  const headers: Pair[] = fields.filter((f) => f.in === "header").map((f) => ({ name: safe(f.name), value: safe(alone(f).headers[f.name.toLowerCase()] ?? ""), about: f.about, on: f.required }));
  const cookiesOf = (required: boolean) => safe(mock.request(fields.filter((f) => f.in === "cookie" && f.required === required).map(wanted), undefined, false).headers["cookie"] ?? "");
  const cookie = [cookiesOf(true)].filter((c) => c !== "");

  let auth: Auth = { kind: "none" };
  // The tools have one place for credentials. `Authorization` fits there best
  const ordered = [...credentials].sort((a, b) => Number(b.name === "Authorization") - Number(a.name === "Authorization"));
  for (const c of ordered) {
    if (c.in === "header" && c.name === "Authorization" && auth.kind === "none" && /^(?:Bearer|Basic) /.test(c.value)) {
      auth = { kind: c.value.startsWith("Basic ") ? "basic" : "bearer" };
      for (const key of auth.kind === "basic" ? ["username", "password"] : ["token"]) variables.credential(key);
    } else if (c.in === "cookie") cookie.push(`${safe(c.name)}=${variables.key(c.in, c.name)}`);
    else if (auth.kind === "none" && c.name !== "Authorization") auth = { kind: "key", name: safe(c.name), value: variables.key(c.in, c.name), where: c.in === "query" ? "query" : "header" };
    else (c.in === "query" ? query : headers).push({ name: c.in === "query" ? encodeURIComponent(c.name) : safe(c.name), value: variables.key(c.in, c.name), about: c.about, on: true });
  }
  if (cookie.length > 0) headers.push({ name: "Cookie", value: cookie.join("; "), on: true });
  const optional = cookiesOf(false);
  if (optional !== "") headers.push({ name: "Cookie", value: optional, on: false });

  const formFields = fields.filter((f) => f.in === "formData");
  // Some descriptions have a body too, by mistake. Fields that nobody has to send don't replace it
  const inBody = body !== undefined && !formFields.some((f) => f.required) ? [] : formFields;
  const sent = mock.request([...fields.filter((f) => f.in === "path"), ...inBody.map((f) => ({ ...wanted(f), value: wanted(f).value || "0" }))], body);
  const type = sent.headers["content-type"] ?? "";
  // A name has to be a whole part of the path in these tools. Elsewhere, its value is there
  const route = (mock.path.split(/[?#]/, 1)[0] ?? "").split("/");
  const inPath = new Map<string, Pair>();
  const about = new Map(fields.filter((f) => f.in === "path").map((f) => [f.name, f.about]));
  const path = sent.path.split("/").map((value, i) => {
    const key = /^\{([\w-]+)\}$/.exec(route[i] ?? "")?.[1];
    if (key === undefined) return safe(value);
    if (!inPath.has(key)) inPath.set(key, { name: key, value: safe(value), about: about.get(key), on: true });
    return `:${key}`;
  });
  const { parts } = sent;
  const content = ((): Body | undefined => {
    if (inBody.length > 0) {
      // In Swagger 2.0, where the fields of a form are parameters
      const files = new Set(parts?.filter((p) => p.value === undefined).map((p) => p.name));
      if (parts === undefined) return { kind: "pairs", pairs: inBody.flatMap((f) => (wanted(f).value === "" ? [[f.name, ""] as const] : pairsIn(alone(f).body, plain)).map(([key, value]) => ({ name: safe(key), value: safe(value), about: f.about, on: f.required }))) };
      return { kind: "parts", parts: inBody.map((f) => ({ name: safe(f.name), ...(files.has(f.name) ? {} : { value: safe(wanted(f).value) }), about: f.about, on: f.required })) };
    }
    if (parts?.length === 1 && parts[0]?.name === "") return { kind: "file", type };
    if (parts !== undefined) return { kind: "parts", parts: parts.map((p) => ({ name: safe(p.name), ...(p.value !== undefined ? { value: safe(p.value) } : {}), on: true })) };
    if (sent.body === "") return undefined;
    return mediaType(type) === FORM ? { kind: "pairs", pairs: pairsIn(sent.body, plain).map(([key, value]) => ({ name: safe(key), value: safe(value), on: true })) } : { kind: "text", type, text: safe(sent.body) };
  })();
  if ((content?.kind === "text" || content?.kind === "file") && !headers.some((p) => p.name.toLowerCase() === "content-type")) headers.unshift({ name: "Content-Type", value: safe(type), on: true });
  return { name, method: o.method, base, path: path.join("/"), inPath: [...inPath.values()], query, headers, auth, body: content, about: [o.about, o.deprecated && "Deprecated."].filter(Boolean).join("\n\n") };
}

function collect(docs: ApiDocs, mock: ApiMock): Collection {
  const overview = docs.overview();
  const variables = new Variables();
  const skipped: string[] = [];
  let size = 0;
  const main = addressOf(serverOf(overview.servers));
  const baseOf = (url: string) => variables.use(`base ${url}`, "baseUrl", url);
  baseOf(main);
  const done = new Set<number>();
  const folderName = names();
  const folders = overview.groups.flatMap((group): Folder[] => {
    const requestName = names();
    const requests = group.operations.flatMap((i): Request[] => {
      const operation = overview.operations[i]?.webhook === false && !done.has(i) ? docs.operation(i) : undefined;
      const listing = mock.operations[i];
      if (operation === undefined || listing === undefined) return [];
      done.add(i);
      try {
        const base = baseOf(operation.servers === undefined ? main : addressOf(serverOf(operation.servers), main));
        if (size > LARGEST) throw new Error("too large");
        const request = requestOf(operation, listing, variables, requestName(operation.title ?? `${operation.method} ${operation.path}`), base);
        const length = JSON.stringify(request).length;
        size += length;
        if (size > LARGEST) throw new Error("too large");
        return [request];
      } catch {
        skipped.push(`${operation.method} ${operation.path}`);
        return [];
      }
    });
    return requests.length === 0 ? [] : [{ name: folderName(group.name === "" ? "Other" : group.name), about: group.about ?? "", requests }];
  });
  return { name: overview.title.trim() || "API", about: overview.about ?? "", variables: variables.values, servers: overview.servers.filter((s) => WEB.test(s.url) || !s.url.includes("://")).map((s) => ({ ...s, url: addressOf(s.url, main) })), folders, skipped };
}

// ---------- Postman, collection format 2.1 ----------

function postman(c: Collection): unknown {
  const pair = (p: Pair) => ({ key: p.name, value: p.value, ...(p.about !== undefined ? { description: p.about } : {}), ...(p.on ? {} : { disabled: true }) });
  const texts = (values: Readonly<Record<string, string>>) => Object.entries(values).map(([key, value]) => ({ key, value, type: "string" }));
  const auth = (a: Auth) => {
    switch (a.kind) {
      case "none":
        return { type: "noauth" };
      case "bearer":
        return { type: "bearer", bearer: texts({ token: "{{credential_token}}" }) };
      case "basic":
        return { type: "basic", basic: texts({ username: "{{credential_username}}", password: "{{credential_password}}" }) };
      case "key":
        return { type: "apikey", apikey: texts({ key: a.name, value: a.value, in: a.where }) };
    }
  };
  const body = (b: Body) => {
    switch (b.kind) {
      case "text":
        return { mode: "raw", raw: b.text, options: { raw: { language: /[/+]json$/.test(mediaType(b.type)) ? "json" : /[/+]xml$/.test(mediaType(b.type)) ? "xml" : "text" } } };
      case "pairs":
        return { mode: "urlencoded", urlencoded: b.pairs.map(pair) };
      case "parts":
        return { mode: "formdata", formdata: b.parts.map((p) => ({ key: p.name, ...(p.value === undefined ? { type: "file", src: [] } : { type: "text", value: p.value }), ...(p.about !== undefined ? { description: p.about } : {}), ...(p.on ? {} : { disabled: true }) })) };
      case "file":
        return { mode: "file", file: {} };
    }
  };
  const url = (r: Request) => {
    const on = r.query.filter((q) => q.on);
    return {
      raw: `${r.base}${r.path}${on.length > 0 ? `?${on.map((q) => `${q.name}=${q.value}`).join("&")}` : ""}`,
      host: [r.base],
      path: r.path.split("/").slice(1),
      ...(r.query.length > 0 ? { query: r.query.map(pair) } : {}),
      ...(r.inPath.length > 0 ? { variable: r.inPath.map(pair) } : {}),
    };
  };
  return {
    info: { name: c.name, ...(c.about !== "" ? { description: c.about } : {}), schema: "https://schema.getpostman.com/json/collection/v2.1.0/collection.json" },
    item: c.folders.map((f) => ({
      name: f.name,
      ...(f.about !== "" ? { description: f.about } : {}),
      item: f.requests.map((r) => ({ name: r.name, request: { method: r.method, header: r.headers.map(pair), auth: auth(r.auth), ...(r.body !== undefined ? { body: body(r.body) } : {}), url: url(r), ...(r.about !== "" ? { description: r.about } : {}) }, response: [] })),
    })),
    variable: [...c.variables].map(([key, value]) => ({ key, value, type: "string" })),
  };
}

// ---------- Bruno, the file that it exports and imports ----------

function bruno(c: Collection): unknown {
  const pair = (p: Pair) => ({ name: p.name, value: p.value, description: p.about ?? "", enabled: p.on });
  const auth = (a: Auth) => {
    switch (a.kind) {
      case "none":
        return { mode: "none" };
      case "bearer":
        return { mode: "bearer", bearer: { token: "{{credential_token}}" } };
      case "basic":
        return { mode: "basic", basic: { username: "{{credential_username}}", password: "{{credential_password}}" } };
      case "key":
        return { mode: "apikey", apikey: { key: a.name, value: a.value, placement: a.where === "query" ? "queryparams" : "header" } };
    }
  };
  const body = (b: Body | undefined) => {
    const lists = { formUrlEncoded: [], multipartForm: [], file: [] };
    switch (b?.kind) {
      case undefined:
        return { mode: "none", ...lists };
      case "text": {
        const mode = /[/+]json$/.test(mediaType(b.type)) ? "json" : /[/+]xml$/.test(mediaType(b.type)) ? "xml" : "text";
        return { mode, [mode]: b.text, ...lists };
      }
      case "pairs":
        return { mode: "formUrlEncoded", ...lists, formUrlEncoded: b.pairs.map(pair) };
      case "parts":
        return { mode: "multipartForm", ...lists, multipartForm: b.parts.map((p) => ({ type: p.value === undefined ? "file" : "text", name: p.name, value: p.value ?? [], description: p.about ?? "", enabled: p.on })) };
      case "file":
        return { mode: "file", ...lists, file: [{ filePath: "", contentType: b.type, selected: true }] };
    }
  };
  const variables = (values: Iterable<readonly [string, string]>) => [...values].map(([name, value]) => ({ name, value, enabled: true }));
  const environmentName = names();
  return {
    name: c.name,
    version: "1",
    items: c.folders.map((f, i) => ({
      type: "folder",
      name: f.name,
      seq: i + 1,
      root: { meta: { name: f.name }, docs: f.about },
      items: f.requests.map((r, n) => {
        const on = r.query.filter((q) => q.on);
        return {
          type: "http",
          name: r.name,
          seq: n + 1,
          settings: { encodeUrl: false },
          request: {
            url: `${r.base}${r.path}${on.length > 0 ? `?${on.map((q) => `${q.name}=${q.value}`).join("&")}` : ""}`,
            method: r.method,
            headers: r.headers.map(pair),
            params: [...r.query.map((q) => ({ ...pair(q), type: "query" })), ...r.inPath.map((p) => ({ ...pair(p), type: "path" }))],
            body: body(r.body),
            auth: auth(r.auth),
            docs: r.about,
          },
        };
      }),
    })),
    environments: c.servers.length < 2 ? [] : c.servers.map((s) => ({ name: environmentName((s.about ?? s.url).split(/[.\n]\s|\n/, 1)[0]?.slice(0, 60) || s.url), variables: [{ name: "baseUrl", value: addressOf(s.url), enabled: true, secret: false, type: "text" }] })),
    root: { docs: c.about, request: { vars: { req: variables(c.variables) } } },
    brunoConfig: { version: "1", name: c.name, type: "collection" },
  };
}

export function collectionOf(kind: CollectionKind, docs: ApiDocs, mock: ApiMock): CollectionFile {
  const c = collect(docs, mock);
  const file = c.name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "").slice(0, 80) || "api";
  return { name: `${file}.${kind === "postman" ? "postman_collection" : "bruno"}.json`, text: `${JSON.stringify(kind === "postman" ? postman(c) : bruno(c), null, 2)}\n`, skipped: c.skipped };
}
