# Documentation in your own pages

Apiward shows an API as documentation in three panels: the operations, what one of them does, and a form that tries it against a mock. It is one file without dependencies, for Swagger 2.0 and OpenAPI 3.0, 3.1 and 3.2.

To see it with your API first, open a description in the [playground](https://rahuljhs.github.io/apiward/?sample=coffee&view=docs) and choose **Docs**, or play with the examples there. **Share link** gives a link to the operation that is open.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="images/docs-dark.png">
  <img src="images/docs-light.png" alt="The documentation of an API: its operations on the left, the body and the responses of one in the middle, and on the right a form with the mock's answer">
</picture>

## Try it on your computer

All you need is a page and a description. Save this as `index.html` in a new folder:

```html
<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Coffee shop API</title>
    <style>
      :root { color-scheme: light dark; }
      body { margin: 0; }
      apiward-docs { height: 100vh; }
    </style>
    <script type="module" src="https://cdn.jsdelivr.net/npm/apiward@0.36/docs/apiward-docs.js"></script>
  </head>
  <body>
    <apiward-docs src="openapi.yaml"></apiward-docs>
  </body>
</html>
```

Then get an example, or put your own `openapi.yaml` next to the page, and start a web server in that folder:

```bash
curl -o openapi.yaml https://raw.githubusercontent.com/rahuljhs/apiward/main/packages/web/samples/coffee-3.1.yaml
python3 -m http.server 8123 --bind 127.0.0.1
```

Open <http://127.0.0.1:8123/>, choose **Place an order** and press **Send**: the mock answers, without any setup. The web server is needed because a browser doesn't let a page that is opened from a folder read the file next to it.

## Which way fits

| You have | Use |
|---|---|
| A portal, wiki or site where you can add HTML | [The tag](#an-html-page) |
| An app in React, Vue, Angular or another framework | [The npm package](#an-app) |
| Nothing yet | [A page of its own](#a-page-of-its-own), for example on GitHub Pages |
| A place that allows no scripts, only frames | [A frame](#a-frame) around such a page |

## An HTML page

```html
<script type="module" src="https://cdn.jsdelivr.net/npm/apiward@0.36/docs/apiward-docs.js"></script>

<apiward-docs src="/openapi.yaml"></apiward-docs>
```

`src` is the address of your description. Files that it refers to are loaded too. If it is on another server, that server must allow your page to read it (CORS).

`@0.36` follows corrections of this version. To decide about each update yourself, name an exact version, such as `@0.36.0`. Or serve the file from your own site: it is `docs/apiward-docs.js` in the [npm package](https://www.npmjs.com/package/apiward), and needs nothing else.

## An app

```bash
npm install apiward
```

In all of these, `src` can be replaced by `spec` with the description itself, for example when your app loads it with a login.

### JavaScript or TypeScript

```ts
import { renderDocs } from "apiward/docs";

const docs = renderDocs(document.getElementById("api")!, {
  src: "/openapi.yaml",
  operation: "GET /orders",
});
docs.addEventListener("apiward-operation", (e) => console.log((e as CustomEvent).detail.operation));
```

### React

```tsx
import { useEffect, useRef } from "react";
import { renderDocs } from "apiward/docs";

export function ApiDocs({ src }: { src: string }) {
  const place = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const docs = renderDocs(place.current!, { src });
    return () => docs.remove();
  }, [src]);
  return <div ref={place} />;
}
```

In Next.js, put `"use client"` at the top of this file.

### Vue

```vue
<script setup>
import "apiward/docs";
</script>

<template>
  <apiward-docs src="/openapi.yaml" />
</template>
```

Tell Vue that this is not one of its components, in `vite.config.js`:

```js
vue({ template: { compilerOptions: { isCustomElement: (tag) => tag === "apiward-docs" } } })
```

### Angular

```ts
import { Component, CUSTOM_ELEMENTS_SCHEMA } from "@angular/core";
import "apiward/docs";

@Component({
  selector: "app-api-docs",
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
  template: `<apiward-docs src="/openapi.yaml"></apiward-docs>`,
})
export class ApiDocsComponent {}
```

## A page of its own

This is a whole site, where each operation has an address of its own. Put it next to your description as `index.html`:

```html
<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width">
    <title>Orders API</title>
    <style>:root { color-scheme: light dark } body { margin: 0 }</style>
    <script type="module" src="https://cdn.jsdelivr.net/npm/apiward@0.36/docs/apiward-docs.js"></script>
  </head>
  <body>
    <apiward-docs src="openapi.yaml"></apiward-docs>
    <script>
      // The address names the operation, so that people can share it
      const docs = document.querySelector("apiward-docs");
      const open = () => docs.setAttribute("operation", decodeURIComponent(location.hash.slice(1)));
      if (location.hash) open();
      addEventListener("hashchange", open);
      docs.addEventListener("apiward-operation", (e) => { location.hash = encodeURIComponent(e.detail.operation ?? ""); });
    </script>
  </body>
</html>
```

A web server has to deliver it, also [on your computer](#try-it-on-your-computer).

To publish it on GitHub Pages, set **Settings → Pages** to the branch and folder with these two files. Each change to the description is then in the documentation after a push. To publish only what passes the checks, run [`apiward check`](ci.md) on pull requests.

## A frame

```html
<iframe src="https://docs.example.com/#GET%20%2Forders" title="Orders API" style="width: 100%; height: 800px; border: 0"></iframe>
```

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

- **Try it** sends nothing. The [mock](mock.md) runs in the page, and answers with new data that fits the schema each time, or, with **Spec example**, with the example in the description. A `curl` command for the real API is below the answer.
- Descriptions can have Markdown. HTML in them appears as text, pictures aren't loaded, and links lead only to web pages and mail addresses. So you can show a description that you didn't write.
- It works with a strict content security policy: `script-src` for the file and `connect-src` for the description are enough.
- It needs a browser from the middle of 2024 or later (for `light-dark()`).

## Speed

Only the operation that is open is on the page, and nested schemas come when a reader opens them. Our [benchmark](../bench/README.md#documentation-in-a-browser) runs in CI with the descriptions of Stripe and GitHub.

## When it doesn't show

| What you see | Why |
|---|---|
| "can't be loaded: … (CORS)" | The server of the description doesn't let your page read it. Put the description on the same site, or let that server send `Access-Control-Allow-Origin` |
| "answered HTTP 404" | `src` starts from the address of the page. `/openapi.yaml` starts from the site |
| Nothing at all | The script didn't load. The browser's console says why, for example a content security policy without `https://cdn.jsdelivr.net` in `script-src` |
| "This is not a Swagger 2.0 or OpenAPI 3 description" | The address gave something else, often a login page |
