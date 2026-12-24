# Documentation in your own pages

Apiward shows an API as documentation in three panels: the operations, what one of them does, and a form that tries it against a mock. It is one file without dependencies, for Swagger 2.0 and OpenAPI 3.0, 3.1 and 3.2.

To see it with your API first, open a description in the [playground](https://rahuljhs.github.io/apiward/?sample=coffee&view=docs) and choose **Docs**, or play with the examples there. **Share link** gives a link to the operation that is open.

For a finished page, see the [live example](https://rahuljhs.github.io/apiward-demo/). It is [one HTML file](https://github.com/rahuljhs/apiward-demo/blob/main/index.html), with two versions and a guide, and is published [when the checks pass](https://github.com/rahuljhs/apiward-demo/blob/main/.github/workflows/docs.yml).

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
    <script type="module" src="https://cdn.jsdelivr.net/npm/apiward@0.46/docs/apiward-docs.js"></script>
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
<script type="module" src="https://cdn.jsdelivr.net/npm/apiward@0.46/docs/apiward-docs.js"></script>

<apiward-docs src="/openapi.yaml"></apiward-docs>
```

`src` is the address of your description. Files that it refers to are loaded too. If it is on another server, that server must allow your page to read it (CORS).

`@0.46` follows corrections of this version. To decide about each update yourself, name an exact version, such as `@0.46.0`. Or serve the file from your own site: it is `docs/apiward-docs.js` in the [npm package](https://www.npmjs.com/package/apiward), and needs nothing else.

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

## Your own pages

Guides that aren't part of the description can be next to it. List their Markdown files in `pages`, with spaces between them:

```html
<apiward-docs src="openapi.yaml" pages="guides/getting-started.md guides/errors.md"></apiward-docs>
```

They are in the list on the left under **Guides**, after the overview and in this order. The operations are below them, under **API reference**. The search finds them by their headings. The title of a page is the `title` in its front matter, or else its first heading, or else the name of the file.

From JavaScript, a page can also have a title of its own, or be a text:

```ts
renderDocs(place, {
  src: "/openapi.yaml",
  pages: ["guides/getting-started.md", { src: "guides/errors.md", title: "When it fails" }, { title: "Limits", text: "At most **100** requests a minute." }],
});
```

In these pages, an address starts from the file that it is in:

| Write | It leads to |
|---|---|
| `[Errors](errors.md)` | Another page of the list. `errors.md#retries` is a heading there |
| `[Place an order](#POST%20/orders)` | An operation |
| `[Status](https://status.example.com)` | Any other page, in a new tab |
| `![How it works](flow.png)` | A picture |

HTML in Markdown appears as text. List only pages that you trust, because their pictures are loaded.

## Two layouts

Readers choose above the list how an operation is shown:

- **Docs**: the documentation, with a form next to it.
- **Client**: the request on top, its parameters, authorization, headers and body behind tabs, and the answer below, as many know it from API clients. The documentation and the `curl` command for the real API are tabs too. The line between the request and the answer can be dragged; a double-click brings back the height that fits.

What was typed stays when they switch, and their browser remembers the choice for your site. To start with the second one:

```html
<apiward-docs src="openapi.yaml" layout="client"></apiward-docs>
```

## Versions, or several APIs

Give a list instead of `src`, and readers get a menu to choose from. The first one is shown at first:

```html
<apiward-docs apis="v2/openapi.yaml v1/openapi.yaml"></apiward-docs>
```

Put spaces or commas between the addresses. A comma in an address is written as `%2C`.

They are called by what tells their addresses apart, here `v2` and `v1`. In JavaScript you can give them names:

```js
renderDocs(document.getElementById("docs"), {
  apis: [
    { src: "/v2/openapi.yaml", name: "v2" },
    { src: "/v1/openapi.yaml", name: "v1 (ends in June)" },
  ],
});
```

- Only the one that is shown is loaded, so a long list costs nothing.
- Who reads an operation and chooses another version stays on that operation. If it isn't there, the overview opens. A version in the path, such as `/v1/pets`, doesn't matter.
- [Your own pages](#your-own-pages) are the same for all of them.
- `api` is the name of the one that is shown. Set it to open another one.

For links that name the version too, use this script in [a page of its own](#a-page-of-its-own):

```html
<script>
  const docs = document.querySelector("apiward-docs");
  const names = ["api", "operation", "page"];
  const open = () => {
    const at = new URLSearchParams(location.hash.slice(1));
    for (const name of names) docs[name] = at.get(name);
  };
  if (location.hash) open();
  addEventListener("hashchange", open);
  docs.addEventListener("apiward-operation", (e) => {
    location.hash = new URLSearchParams(names.flatMap((name) => (e.detail[name] ? [[name, e.detail[name]]] : [])));
  });
</script>
```

Try it in the [playground](https://rahuljhs.github.io/apiward/?sample=versions&view=docs), with the two versions of a small API.

## A collection for Postman or Bruno

Below the list, **Export for** saves all operations as a file that [Postman](https://www.postman.com/) or [Bruno](https://www.usebruno.com/) can import. It is made in the browser.

- The groups are folders, and each request has the examples of the description filled in. Parameters that aren't required are there, but switched off.
- The address is in the variable `baseUrl`, and those of operations with a server of their own in others, such as `baseUrl_2`. In Bruno, each server is an environment.
- Credentials aren't in the file. Fill in the variables that it has for them, such as `credential_token`, or `credential_key_X-Api-Key`. They have names of their own, so that a description can't ask for a variable that you use elsewhere.
- Files that a request sends have to be chosen in the tool.
- To offer only one of them, name it: `export="postman"` or `export="bruno"`. `export="none"` leaves out the buttons.
- A file has room for about 20 MB of requests. If some operations don't fit or can't be written, the docs say which.

## Where the overview comes from

The first page is made from the description. To change it, change these parts:

| In the overview | OpenAPI 3 | Swagger 2.0 |
|---|---|---|
| Title and version | `info.title`, `info.version` | the same |
| Text, with headings, lists and tables | `info.description`, in Markdown | the same |
| Servers | `servers`, with the `description` of each | `schemes`, `host` and `basePath` |
| Security | `components.securitySchemes`, with the `description` of each | `securityDefinitions` |
| Text about each group of operations | `tags`, with the `description` of each | the same |
| Contact, licence and terms, at the end | `info.contact`, `info.license`, `info.termsOfService` | the same |
| A link to more, at the end | `externalDocs` | the same |

For example:

```yaml
info:
  title: Coffee shop
  version: 1.4.0
  description: |
    Order coffee before you get there.

    ## How an order works

    1. Look at the **menu** and choose drinks.
    2. Place an order.
```

The groups on the left are the `tags` of the operations. Use the overview for what everybody has to know, because other tools show it too, and [your own pages](#your-own-pages) for longer guides.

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
    <script type="module" src="https://cdn.jsdelivr.net/npm/apiward@0.46/docs/apiward-docs.js"></script>
  </head>
  <body>
    <apiward-docs src="openapi.yaml"></apiward-docs>
    <script>
      // The address names the operation or your own page, so that people can share it
      const docs = document.querySelector("apiward-docs");
      const open = () => {
        const name = decodeURIComponent(location.hash.slice(1));
        docs.setAttribute(name.includes(" ") ? "operation" : "page", name);
      };
      if (location.hash) open();
      addEventListener("hashchange", open);
      docs.addEventListener("apiward-operation", (e) => { location.hash = encodeURIComponent(e.detail.operation ?? e.detail.page ?? ""); });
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
| `apis` | `apis` | [Several descriptions](#versions-or-several-apis) to choose from, instead of `src` |
| `api` | `api` | The name of the one to show. It changes when a reader chooses another |
| `operation` | `operation` | The operation to open, such as `GET /pets/{petId}`. It changes when a reader opens another |
| `pages` | `pages` | [Your own pages](#your-own-pages) in Markdown |
| `page` | `page` | The one of them to open, as it is in `pages`, or its title if it is a text. It changes like `operation` |
| `theme` | `theme` | `light`, `dark`, or `auto` for what the system has. Without it, the page's [`color-scheme`](https://developer.mozilla.org/en-US/docs/Web/CSS/color-scheme) decides |
| `themeToggle` | `theme-toggle` | Gives readers a button for light and dark, and remembers their choice. Without it, there is no button, because many sites have their own |
| `layout` | `layout` | `docs`, or `client` for [the look of an API client](#two-layouts) |
| `export` | `export` | The tools to [export for](#a-collection-for-postman-or-bruno): `postman`, `bruno` or `none`. Without it, both. In JavaScript, a list such as `["bruno"]`, or `false` |
| `tryIt` | `try-it` | `false` leaves out the form |
| `server` | `server` | The address of the real API, such as `https://api.example.com/v1`. **Try it** then [sends requests there](#requests-to-a-server) |
| `mock` | `mock` | The address of the API in [`apiward mock`](mock.md), to send requests there |
| `headers` | (property only) | Headers for the requests to `server` or `mock`, and for loading descriptions from your own site |

| Event | `detail` |
|---|---|
| `apiward-ready` | `title`, `operations` as a list of names, and `api` if there are several |
| `apiward-operation` | `operation` or `page`: what a reader opened. Both are `null` for the overview. With several descriptions, `api` is the name of the one |
| `apiward-theme` | `theme`: `light` or `dark`, when a reader changes it with the button. The page around can follow |
| `apiward-error` | `message`: why the description can't be shown |

A button for light and dark is one word in the tag:

```html
<apiward-docs src="openapi.yaml" theme-toggle></apiward-docs>
```

## Requests to a server

Without `server` or `mock`, the form is answered in the page. With one of them, **Send** makes a real request:

```html
<apiward-docs src="openapi.yaml" server="https://api.example.com/v1"></apiward-docs>
```

- Nothing is sent before a reader presses **Send**. With `server`, a request does what it says, also if it deletes something.
- If the API is on another site, it has to allow your page (CORS).
- A description can't lead a request to another place than below that address. Redirects aren't followed for the same reason.
- A browser can't send everything: files, multipart bodies, cookies and bodies with `GET`. The page then says so, and the `curl` command below it can.
- An answer has 60 seconds.
- In a list of `apis`, each one has its own: `{ src: "/v2/openapi.yaml", name: "v2", server: "https://api.example.com/v2" }`.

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

- **Try it** sends nothing, unless you name [a server](#requests-to-a-server). The [mock](mock.md) runs in the page, and answers with new data that fits the schema each time, or, with **Spec example**, with the example in the description. A `curl` command for the real API is below the answer.
- Descriptions can have Markdown. HTML in them appears as text, pictures aren't loaded, and links lead only to web pages and mail addresses. So you can show a description that you didn't write.
- It works with a strict content security policy: `script-src` for the file and `connect-src` for the description are enough, and `img-src` for pictures in your own pages.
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
