# 0010: Documentation for readers of an API, in the playground and in other pages

- Status: Accepted
- Date: 2026-12-23

## Context

The playground showed a description as its authors see it: text, problems and fixes. People who use the API want its operations, their schemas, and a way to try them. Teams also want that in their own portals.

Existing tools do this with a framework inside, and take seconds with large descriptions. The mock already gives requests and answers without a server (ADR 0008).

## Decision

- **A model between the format and the page.** `FormatPack.docs(graph, version)` gives an `ApiDocs` (`packages/engine/src/docs.ts`): an overview, one operation, or one schema. It is plain data, so that it can come from a worker. The page knows nothing about OpenAPI.
- **A little at a time.** The overview has names only. A schema has two levels, and a key for what is deeper. So schemas that contain themselves need no special case, and the size of a page doesn't depend on the size of the description.
- **One package for both places.** `packages/docs` has the view. The playground gives it a source that asks its worker. `<apiward-docs>` gives it one in the page.
- **A custom element with a shadow root.** It works with every framework and with none, and styles don't mix. Styles are constructed sheets, which a strict content security policy allows. The layout uses container queries, because in another page the window's width says little.
- **One file in the npm package**, `apiward/docs`, made by `scripts/build-docs.ts`. `tsc` writes CommonJS, and the script puts the files into one with a few lines that connect them. A bundler would be a new dependency (ADR 0002).
- **`reading.ts` in the OpenAPI pack** has what it takes to read a description. The file for other pages imports only this, which halves its size, because the rules stay out.
- **Descriptions are untrusted.** Markdown becomes a tree and then elements, never HTML. There are no pictures, and links only to `http`, `https` and `mailto`.
- **Try it answers from the mock only.** Requests to real servers would need credentials in the page and CORS on the server.

## Consequences

- The model is a new, optional part of `FormatPack`. GraphQL can have one later without changes to the page.
- The names of the element, its attributes, events and `--apiward-*` properties are public, and changing them breaks other people's pages.
- Speed has budgets in `bench/ui.ts`, which CI checks in Chrome.

## Alternatives considered

- **Render everything, and scroll.** It is simple, and find in page works, but GitHub's description has over a thousand operations.
- **An `iframe` of the playground.** Its height, colours and links don't fit into another page, and it would load from our site.
- **React or another framework.** It would be a dependency, and teams with another framework would load two.
