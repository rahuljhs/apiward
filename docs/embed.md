# Documentation in your own pages

Apiward shows an API as documentation in three panels: the operations, what one of them does, and a form that tries it against a mock. It is one file without dependencies, for Swagger 2.0 and OpenAPI 3.0, 3.1 and 3.2.

To see it with your API first, open a description in the [playground](https://rahuljhs.github.io/apiward/?sample=orders&view=docs) and choose **Docs**. **Share link** gives a link to the operation that is open.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="images/docs-dark.png">
  <img src="images/docs-light.png" alt="The documentation of an API: its operations on the left, the body and the responses of one in the middle, and on the right a form with the mock's answer">
</picture>

## As a tag

```html
<script type="module" src="https://cdn.jsdelivr.net/npm/apiward@0.35/docs/apiward-docs.js"></script>

<apiward-docs src="/openapi.yaml"></apiward-docs>
```

Files that the description refers to are loaded too. If it is on another server, that server must allow your page to read it (CORS).

For production, name an exact version, or serve the file yourself: it is `docs/apiward-docs.js` in the [npm package](https://www.npmjs.com/package/apiward).

## From JavaScript or TypeScript

```bash
npm install apiward
```

```ts
import { renderDocs } from "apiward/docs";

const docs = renderDocs(document.getElementById("api")!, {
  src: "/openapi.yaml",
  operation: "GET /orders",
});
docs.addEventListener("apiward-operation", (e) => console.log((e as CustomEvent).detail.operation));
```

In React, Vue, Angular and others, import `apiward/docs` once and use the tag. The import also works where pages are first made on a server; the documentation appears in the browser.

## Settings

| Option | Attribute | What it does |
|---|---|---|
| `src` | `src` | The address of the description, in YAML or JSON |
| `spec` | (property only) | The description itself, as text or as an object, instead of `src`. It can't refer to other files |
| `operation` | `operation` | The operation to open, such as `GET /pets/{petId}`. It changes when a reader opens another |
| `theme` | `theme` | `light`, `dark`, or `auto` for what the system has. Without it, the page's [`color-scheme`](https://developer.mozilla.org/en-US/docs/Web/CSS/color-scheme) decides |
| `tryIt` | `try-it` | `false` leaves out the form |

| Event | `detail` |
|---|---|
| `apiward-ready` | `title`, and `operations` as a list of names |
| `apiward-operation` | `operation`: what a reader opened, or `null` for the first page |
| `apiward-error` | `message`: why the description can't be shown |

## Size and colours

The panels follow the width of the element, not of the window: three next to each other, then two, then one with a button for the operations. The element is as high as the window unless you give it a height.

Your page's styles don't reach inside, and nothing inside changes your page. Set these properties on the element to match your colours and fonts:

```css
apiward-docs {
  height: 700px;
  --apiward-accent: light-dark(#7a3fd0, #b48cff);
  --apiward-font: "Inter", sans-serif;
}
```

There are also `--apiward-background`, `--apiward-background-2` (the panels at the sides), `--apiward-text`, `--apiward-muted`, `--apiward-border`, `--apiward-on-accent`, `--apiward-code-background`, `--apiward-mono` and `--apiward-radius`.

## What it does with a description

- **Try it** sends nothing. The [mock](mock.md) runs in the page, and answers with the description's examples or with made-up data. A `curl` command for the real API is below the answer.
- Descriptions can have Markdown. HTML in them appears as text, pictures aren't loaded, and links lead only to web pages and mail addresses. So you can show a description that you didn't write.
- It works with a strict content security policy: `script-src` for the file and `connect-src` for the description are enough.
- It needs a browser from the middle of 2024 or later (for `light-dark()`).

## Speed

Only the operation that is open is on the page, and nested schemas come when a reader opens them. Our [benchmark](../bench/README.md#documentation-in-a-browser) runs in CI with the descriptions of Stripe and GitHub.
