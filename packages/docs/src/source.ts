/** Where the view gets its data: from this page, or from a worker. */
import type { DocsOperation, DocsSchema } from "@apiward/engine";
import type { CollectionFile, CollectionKind } from "./collection.ts";
import type { DocumentedApi, MockAsk, Session } from "./session.ts";

export interface DocsSource {
  list(): Promise<readonly DocumentedApi[]>;
  operation(api: string, index: number): Promise<DocsOperation | undefined>;
  schema(api: string, key: string): Promise<DocsSchema | undefined>;
  collection(api: string, kind: CollectionKind): Promise<CollectionFile | undefined>;
  readonly mock: MockAsk;
}

/** A question about the documentation, as a message. */
export type DocsWant = { readonly list: true } | { readonly operation: { readonly api: string; readonly index: number } } | { readonly schema: { readonly api: string; readonly key: string } } | { readonly collection: { readonly api: string; readonly kind: CollectionKind } } | { readonly at: { readonly path: string; readonly line: number } };

export function answerDocs(session: Session, want: DocsWant): readonly DocumentedApi[] | DocsOperation | DocsSchema | CollectionFile | ReturnType<Session["at"]> {
  if ("list" in want) return session.docs();
  if ("operation" in want) return session.api(want.operation.api)?.operation(want.operation.index);
  if ("collection" in want) return session.collection(want.collection.api, want.collection.kind);
  if ("at" in want) return session.at(want.at.path, want.at.line);
  return session.api(want.schema.api)?.schema(want.schema.key);
}

export function sourceOf(session: Session): DocsSource {
  const mock = async (what: { list?: true; form?: { api: string; operation: number }; send?: Parameters<Session["send"]>[0]; request?: Parameters<Session["send"]>[0] }) => ({
    ...(what.list ? { apis: session.apis } : {}),
    ...(what.form ? { form: session.form(what.form.api, what.form.operation) } : {}),
    ...(what.request ? { request: session.request(what.request) } : {}),
    ...(what.send ? { sent: session.send(what.send) } : {}),
  });
  return {
    list: async () => session.docs(),
    operation: async (api, index) => session.api(api)?.operation(index),
    schema: async (api, key) => session.api(api)?.schema(key),
    collection: async (api, kind) => session.collection(api, kind),
    mock: mock as unknown as MockAsk,
  };
}
