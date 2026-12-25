#!/usr/bin/env node
/**
 * Browser test of the documentation for other pages: the file of the npm
 * package, in pages as teams write them.
 *
 *   node scripts/docs-smoke.ts [--chrome <path>]
 */
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildDocs } from "./build-docs.ts";
import { inFolder, openChrome, serve, notYet } from "./chrome.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const OUT = join(ROOT, "build", "docs");
buildDocs(OUT);

const HOSTILE = {
  openapi: "3.1.0",
  info: { title: "<img src=x onerror=alert(1)>", version: "1", description: "<script>window.hacked = 1</script> [a](javascript:window.hacked=1) ![p](https://example.com/track.png) **bold**", contact: { name: "Us", url: "javascript:window.hacked=1", email: "us@a.test?bcc=x@a.test" }, license: { name: "MIT", url: "https://a.test/mit" }, termsOfService: "javascript:window.hacked=1" },
  paths: { "/a": { get: { summary: "<b>A</b>", description: "<img src=x onerror=window.hacked=1>", responses: { "200": { description: "OK", content: { "application/json": { schema: { $ref: "#/components/schemas/Node" } } } } } } } },
  components: { schemas: { Node: { type: "object", properties: { name: { type: "string", description: "<svg onload=window.hacked=1>" }, next: { $ref: "#/components/schemas/Node" } } } } },
};
const PAGES: Record<string, string> = {
  // As strict as pages get
  "/tag": `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'self'; style-src 'self'"></head><body><h1>Portal</h1><apiward-docs src="cinema-3.2.yaml" operation="QUERY /films"></apiward-docs><script type="module" src="/apiward-docs.js"></script></body></html>`,
  "/script": `<!doctype html><html><head><style>:root { color-scheme: dark } h1, button, .row { color: rgb(1, 2, 3) !important; font-size: 99px !important } #here { width: 500px; height: 400px } apiward-docs { height: 100%; --apiward-accent: rgb(200, 0, 100) }</style></head><body><div id="here"></div><script type="module">
import { renderDocs } from "/apiward-docs.js";
window.events = [];
for (const name of ["apiward-ready", "apiward-operation", "apiward-error"]) document.addEventListener(name, (e) => events.push([name, e.detail]));
window.docs = renderDocs(document.getElementById("here"), { spec: ${JSON.stringify(HOSTILE).replaceAll("<", "\\u003c")}, tryIt: false });
</script></body></html>`,
};
const next = (i: number) => ({ $ref: `#/components/schemas/A${i}` });
/** Its schemas take twice as long to check at each level. */
const SLOW = {
  openapi: "3.1.0",
  info: { title: "Slow", version: "1" },
  paths: { "/slow": { get: { summary: "Slow", responses: { "200": { description: "OK", content: { "application/json": { schema: next(0) } } } } } } },
  components: { schemas: { ...Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`A${i}`, { allOf: [next(i + 1), next(i + 1)] }])), A40: { type: "string" } } },
};
PAGES["/slow"] = `<!doctype html><html><body><apiward-docs id="docs"></apiward-docs><script>
document.getElementById("docs").spec = ${JSON.stringify(SLOW)};
document.getElementById("docs").operation = "GET /slow";
</script><script type="module" src="/apiward-docs.js"></script></body></html>`;
PAGES["/below"] = `<!doctype html><html><body><input id="mine"><p style="height: 3000px">Our introduction</p><apiward-docs id="docs"></apiward-docs><script>
document.getElementById("mine").focus();
document.getElementById("docs").spec = ${JSON.stringify(HOSTILE).replaceAll("<", "\\u003c")};
document.getElementById("docs").operation = "GET /a";
</script><script type="module" src="/apiward-docs.js"></script></body></html>`;
// The whole pages of the guide, as people copy them: the first one to try, and the one with addresses
const [first = "", guide = ""] = [...readFileSync(join(ROOT, "docs/embed.md"), "utf8").matchAll(/```html\n(<!doctype html>[\s\S]*?)```/g)].map((m) => (m[1] as string).replace(/https:\/\/cdn\.jsdelivr\.net\/npm\/apiward@[\d.]+\/docs\/apiward-docs\.js/, "/apiward-docs.js"));
PAGES["/first/"] = first.replace('src="openapi.yaml"', 'src="/coffee-3.1.yaml"');
PAGES["/own/"] = `<!doctype html><html><body><apiward-docs src="/coffee-3.1.yaml" pages="start.md, errors.md
  gone.md" page="errors.md"></apiward-docs><script type="module" src="/apiward-docs.js"></script></body></html>`;
PAGES["/own/start.md"] = `# Getting started\n\nSee [what fails](errors.md#retry-later) or [order](#POST%20/orders), <img src=x onerror=alert(1)>.\n\n![A cup](cup.svg)\n`;
PAGES["/own/errors.md"] = `---\ntitle: When it fails\n---\n${"Text\n\n".repeat(80)}## Retry later\n\nWait.\n`;
PAGES["/versions/"] = `<!doctype html><html><body><apiward-docs apis="/versions/coffee-shop/v2/openapi.yaml,/versions/coffee-shop/v1/openapi.yaml /gone.yaml" pages="/own/start.md"></apiward-docs><script type="module" src="/apiward-docs.js"></script></body></html>`;
PAGES["/early/"] = `<!doctype html><html><body><apiward-docs src="/coffee-3.1.yaml" operation="GET /drinks"></apiward-docs><script>document.querySelector("apiward-docs").operation = "GET /loyalty"</script><script type="module" src="/apiward-docs.js"></script></body></html>`;
PAGES["/own/cup.svg"] = `<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>`;
PAGES["/guide/"] = guide.replace('src="openapi.yaml"', 'src="/cinema-3.2.yaml"');
const { origin, server } = await serve((path) => (PAGES[path] !== undefined ? { type: path.endsWith(".svg") ? "image/svg+xml" : path.endsWith(".md") ? "text/markdown" : "text/html", text: PAGES[path] } : (inFolder(OUT, path) ?? inFolder(join(ROOT, "packages/web/samples"), path))));
const { page, evaluate, callWith, errors, close } = await openChrome(process.argv.includes("--chrome") ? process.argv[process.argv.indexOf("--chrome") + 1] : undefined);

let failures = 0;
const expect = (ok: boolean, label: string, detail: unknown = "") => {
  process.stdout.write(`${ok ? "✔" : "✖"} ${label}${ok ? "" : `\n    ${JSON.stringify(detail)}`}\n`);
  if (!ok) failures++;
};
const waitFor = async (expression: string, what: string) => {
  for (let i = 0; i < 100; i++) {
    const r = await page<{ result: { value: unknown }; exceptionDetails?: unknown }>("Runtime.evaluate", { expression, returnByValue: true }).catch(notYet);
    if (r.exceptionDetails === undefined && Boolean(r.result.value)) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timed out waiting for ${what}; the docs: ${await evaluate<string>(`${root}?.querySelector('.article')?.textContent ?? "none"`)}; errors: ${errors.join(" | ")}`);
};
// Before a browser: a server imports it, and TypeScript reads its types
const loaded = (await import(pathToFileURL(join(OUT, "apiward-docs.js")).href)) as object;
expect(JSON.stringify(Object.keys(loaded)) === '["ApiwardDocs","renderDocs"]', "a server can import it", Object.keys(loaded));
{
  const dir = mkdtempSync(join(OUT, "types-"));
  writeFileSync(join(dir, "use.ts"), `import { ApiwardDocs, renderDocs } from "../apiward-docs.js";
const docs = renderDocs(document.body, { spec: { openapi: "3.1.0" }, theme: "dark", tryIt: false });
docs.operation = "GET /a";
document.querySelector("apiward-docs")!.src = "/a.yaml";
document.body.append(new ApiwardDocs());
// @ts-expect-error there is no such theme
renderDocs(document.body, { theme: "blue" });
`);
  let said = "";
  try {
    execFileSync(process.execPath, [join(ROOT, "node_modules/typescript/bin/tsc"), "--ignoreConfig", "--noEmit", "--strict", "--types", "", "--target", "es2022", "--lib", "es2022,dom", "--module", "nodenext", join(dir, "use.ts")], { encoding: "utf8" });
  } catch (err) {
    said = String((err as { stdout?: string }).stdout ?? err);
  }
  rmSync(dir, { recursive: true, force: true });
  expect(said === "", "its types are right", said);
}

const root = "document.querySelector('apiward-docs').shadowRoot";
const heading = `${root}.querySelector('h1')?.textContent`;
const ours = () => errors.filter((e) => !/gone\.(?:md|yaml)/.test(e) && !e.includes("favicon"));

try {
  await page("Page.navigate", { url: `${origin}/tag` });
  await waitFor(`${heading} === 'Search films' && ${root}.querySelector('.mock-line')?.textContent.includes('200')`, "the docs in a page");
  expect(ours().length === 0, "works as a tag, with a strict content security policy", ours());
  expect(await evaluate<boolean>(`${root}.querySelector('.docs').getBoundingClientRect().width > 700 && getComputedStyle(${root}.querySelector('.docs')).display === 'grid'`), "has its styles");
  await evaluate("document.querySelector('apiward-docs').src = 'parcels-2.0.yaml'");
  await waitFor(`${heading} === 'Parcels'`, "another description");
  await evaluate("document.querySelector('apiward-docs').src = 'missing.yaml'");
  await waitFor(`/HTTP 404/.test(${root}.querySelector('[role=alert]')?.textContent)`, "the reason why there are none");
  expect(true, "shows another description, and says why it can't");
  errors.length = 0;

  await page("Page.navigate", { url: `${origin}/script` });
  await waitFor(`window.events?.[0]?.[0] === 'apiward-ready' && ${heading}`, "the docs from a script");
  expect((await evaluate<string>("JSON.stringify(events[0][1].operations)")) === '["GET /a"]', "says when it is ready, and what it has");
  expect((await evaluate<string>(heading)) === HOSTILE.info.title, "text of a description stays text");
  await evaluate(`${root}.querySelector('[data-operation="GET /a"]').click()`);
  await waitFor(`${heading} === '<b>A</b>'`, "an operation");
  for (let i = 1; i <= 4; i++) {
    await evaluate(`[...${root}.querySelectorAll('details.more:not([open]) > summary')].at(-1).click()`);
    await waitFor(`${root}.querySelectorAll('details.more[open] .row .name').length >= ${2 * i}`, `level ${i} of a schema that contains itself`);
  }
  expect(true, "opens a schema that contains itself, level by level");
  expect(await evaluate<boolean>(`window.hacked === undefined && ${root}.querySelectorAll('img, script, svg, a[href^="javascript"]').length === 0`), "runs and loads nothing that is in a description");
  expect((await evaluate<string>("JSON.stringify(events.at(-1))")) === '["apiward-operation",{"operation":"GET /a","page":null,"api":null}]' && (await evaluate<string>("docs.operation")) === "GET /a", "tells the page what was opened");
  const look = await evaluate<{ size: string; color: string; fits: boolean; dark: string; aside: boolean }>(`({ size: getComputedStyle(${root}.querySelector('h1')).fontSize, color: getComputedStyle(${root}.querySelector('h1')).color, fits: ${root}.querySelector('.docs').getBoundingClientRect().width <= 500 && ${root}.querySelector('.article').scrollWidth <= 500, dark: getComputedStyle(docs).backgroundColor, aside: ${root}.querySelector('.aside').hidden })`);
  expect(look.size === "20px" && look.color !== "rgb(1, 2, 3)", "the page's styles stay outside", look);
  expect(look.fits, "fits into a part of a page", look);
  expect(look.dark === "rgb(27, 29, 33)", "is dark in a dark page", look);
  expect(look.aside, "leaves out the form if asked to");
  await evaluate("docs.theme = 'light'");
  expect((await evaluate<string>("getComputedStyle(docs).backgroundColor")) === "rgb(255, 255, 255)", "can be light in a dark page");
  expect(ours().length === 0, "no errors on the page", ours());

  await page("Page.navigate", { url: `${origin}/below` });
  await waitFor(`${heading} === '<b>A</b>' && ${root}.querySelector('.mock-line')`, "what was set before the script came");
  expect(true, "takes what was set before the script came");
  await evaluate(`(() => { const s = ${root}.querySelector('input[type=search]'); s.value = 'a'; s.dispatchEvent(new Event('input')); docs.operation = null; })()`);
  await waitFor(`${heading} === ${JSON.stringify(HOSTILE.info.title)}`, "the first page");
  const about = await evaluate<string>(`[...${root}.querySelectorAll('.article li')].map((li) => li.textContent + ' ' + [...li.querySelectorAll('a')].map((a) => a.getAttribute('href'))).join(' | ')`);
  expect(about === "Contact: Us (javascript:window.hacked=1), us@a.test?bcc=x@a.test mailto:us@a.test%3Fbcc%3Dx@a.test | Licence: MIT https://a.test/mit | Terms of service: javascript:window.hacked=1 ", "says whom to ask, with links only to safe addresses", about);
  await evaluate("docs.operation = 'GET /a'");
  await waitFor(`${heading} === '<b>A</b>'`, "the operation again");
  expect(await evaluate<boolean>("scrollY === 0 && document.activeElement.id === 'mine'"), "doesn't scroll the page around it or take the focus", await evaluate("[scrollY, document.activeElement.id]"));
  expect(ours().length === 0, "no errors there", ours());

  await page("Page.navigate", { url: `${origin}/slow` });
  await waitFor(`${heading} === 'Slow' && ${root}.querySelector('.mock-line')?.textContent.includes('200')`, "the answer of a schema that takes too long to check");
  expect(await evaluate<boolean>(`/Not everything could be checked[^]*The answer: can't be checked completely/.test(${root}.querySelector('#mock-result').textContent)`), "says what the mock couldn't check", await evaluate(`${root}.querySelector('#mock-result').textContent`));

  await page("Page.navigate", { url: `${origin}/first/` });
  await waitFor(`${heading} === 'Coffee shop'`, "the first page of the guide");
  await evaluate(`${root}.querySelector('[data-operation="POST /orders"]').click()`);
  await waitFor(`${heading} === 'Place an order' && ${root}.querySelector('.mock-line')?.textContent.includes('201')`, "the mock's answer there");
  expect(ours().length === 0, "the page to try first works, with the mock", ours());

  // Versions: one at a time, on the same operation
  await page("Page.navigate", { url: `${origin}/versions/` });
  await waitFor(`${heading} === 'Coffee shop' && ${root}.querySelector('.article').textContent.includes('2.0.0')`, "the first version");
  const picker = `${root}.querySelector('.apis')`;
  expect((await evaluate(`[...${picker}.options].map(o => o.value).join()`)) === "versions/coffee-shop/v2/openapi,versions/coffee-shop/v1/openapi,gone", "lists the versions", await evaluate(`[...${picker}.options].map(o => o.value).join()`));
  expect((await evaluate("performance.getEntriesByType('resource').filter(r => /v1|gone/.test(r.name)).length")) === 0, "loads only the version that is shown");
  await evaluate("window.opened = []; addEventListener('apiward-operation', (e) => opened.push([e.detail.api, e.detail.operation, e.detail.page].join('|'))); (d => { d.apis = [{ src: '/versions/coffee-shop/v2/openapi.yaml', name: 'v2' }, { src: '/versions/coffee-shop/v1/openapi.yaml', name: 'v1' }, { src: '/gone.yaml', name: 'v0' }, { spec: { openapi: '3.1.0', info: { title: 'Next', version: '3' }, paths: {} }, name: 'v3' }]; })(document.querySelector('apiward-docs'))");
  await waitFor(`${picker}.value === 'v2'`, "names of its own");
  // It shows its whole name if the list is wide enough for it, whatever the title is
  const whole = `(s => { const c = document.createElement('canvas').getContext('2d'); const css = getComputedStyle(s); c.font = css.font; return s.getBoundingClientRect().width - parseFloat(css.paddingLeft) - parseFloat(css.paddingRight) - 2 - c.measureText(s.value).width; })(${picker})`;
  for (const [title, name] of [["Orders", "2024-10-01-preview"], ["", "v0"], ["Notifications", "a rather long name of it"]]) {
    await callWith("function (names) { window.wanted = names; }", { title, name });
    const room = await evaluate<number>(`(() => { const [t, s] = [${root}.querySelector('.named strong'), ${picker}]; const was = [t.textContent, s.innerHTML]; t.textContent = wanted.title; s.replaceChildren(new Option(wanted.name)); const lines = Math.round(t.getBoundingClientRect().height / parseFloat(getComputedStyle(t).lineHeight)); const room = lines > 1 ? -100 : ${whole}; t.textContent = was[0]; s.innerHTML = was[1]; s.value = 'v2'; return room; })()`);
    expect(room > -1, `shows the whole name "${name}" next to "${title}"`, room);
  }
  const beside = await evaluate<number[]>(`[${root}.querySelector('.named strong'), ${picker}, ${root}.querySelector('.nav')].map((e) => e.getBoundingClientRect()).map((b, i) => [b.top + b.height / 2, b.right][i === 2 ? 1 : 0]).concat(${picker}.getBoundingClientRect().right)`);
  expect(Math.abs(beside[0]! - beside[1]!) <= 2 && beside[3]! < beside[2]!, "the version is next to the title", beside);
  const choose = (name: string) => evaluate(`(s => { s.focus(); s.value = ${JSON.stringify(name)}; s.dispatchEvent(new Event('change')); })(${picker})`);
  await evaluate(`${root}.querySelector('[data-operation="GET /drinks"]').click()`);
  await waitFor(`${heading} === 'List drinks'`, "an operation of version 2");
  await choose("v1");
  await waitFor(`${picker}.value === 'v1' && ${heading} === 'List drinks' && ${root}.querySelector('[data-operation="GET /menu"]') && opened.length === 2`, "the same operation of version 1");
  expect((await evaluate("opened.join()")) === "v2|GET /drinks|,v1|GET /drinks|" && (await evaluate<boolean>(`${root}.activeElement === ${picker}`)), "stays on the operation in another version, and says so", await evaluate("opened"));
  await evaluate(`${root}.querySelector('[data-operation="GET /menu"]').click()`);
  await waitFor(`${heading} === 'Get the menu'`, "what is only in version 1");
  await choose("v2");
  await waitFor(`${picker}.value === 'v2' && ${heading} === 'Coffee shop' && document.querySelector('apiward-docs').operation === null`, "the overview, without that operation");
  await choose("v0");
  await waitFor(`${root}.querySelector('[role=alert]')?.textContent.includes('404') && !${picker}.hidden && ${picker}.value === 'v0'`, "why a version isn't there");
  await choose("v3");
  await waitFor(`${heading} === 'Next'`, "a version that is given as an object");
  await evaluate("document.querySelector('apiward-docs').page = '/own/start.md'");
  await waitFor(`${heading} === 'Getting started'`, "a page of the team");
  await evaluate("(d => { d.api = 'v1'; })(document.querySelector('apiward-docs'))");
  await waitFor(`${picker}.value === 'v1' && ${heading} === 'Getting started'`, "the same page in another version");
  // What the page is told is always true, also while another version is on its way or can't be loaded
  await choose("v0");
  await waitFor(`${root}.querySelector('[role=alert]') && opened.at(-1).startsWith('v0|')`, "the version that can't be loaded, by its name");
  await evaluate(`(d => { d.page = null; d.api = 'v2'; d.operation = 'DELETE /v9/orders/{id}'; })(document.querySelector('apiward-docs'))`);
  await waitFor(`${picker}.value === 'v2' && ${heading} === 'Cancel an order' && document.querySelector('apiward-docs').operation === 'DELETE /orders/{orderId}'`, "an operation by the name it has elsewhere");
  await evaluate("document.querySelector('apiward-docs').operation = 'GET /v9/orders/{id}'");
  await waitFor(`${heading} === 'Follow an order'`, "the same without loading");
  await evaluate(`window.before = fetch; window.fetch = (u, ...o) => (/v1/.test(u) ? new Promise((r) => (window.come = () => r(before(u, ...o)))) : before(u, ...o)); document.querySelector('apiward-docs').api = 'v1'`);
  await waitFor("window.come", "a slow version");
  await evaluate(`${root}.querySelector('[data-operation="DELETE /orders/{orderId}"]').click()`);
  await waitFor(`${heading} === 'Cancel an order'`, "an operation of the version before");
  expect((await evaluate("opened.at(-1)")) === "v2|DELETE /orders/{orderId}|", "names the version that an operation is of", await evaluate("opened.at(-1)"));
  await evaluate("come()");
  await waitFor(`${picker}.value === 'v1' && ${heading} === 'Coffee shop' && opened.at(-1) === 'v1||' && document.querySelector('apiward-docs').operation === null`, "the overview of the slow version");
  expect(true, "a version that fails doesn't take the others away, and pages stay open");

  await page("Page.navigate", { url: `${origin}/own/` });
  await waitFor(`${heading} === 'When it fails'`, "the page of the team that is asked for");
  const names = `[...${root}.querySelectorAll('.nav-list > .op')].map(e => e.textContent).join()`;
  expect((await evaluate(names)) === "Overview,Getting started,When it fails,Gone", "lists the pages of the team, with their titles", await evaluate(names));
  const sections = `[...${root}.querySelectorAll('.section')].map(e => e.textContent + " " + e.nextElementSibling.tagName).join()`;
  expect((await evaluate(sections)) === "Guides BUTTON,API reference DETAILS", "tells them from the operations", await evaluate(sections));
  const link = (text: string) => evaluate(`[...${root}.querySelectorAll('.own .to, .nav-list > .op')].find(e => e.textContent === ${JSON.stringify(text)}).click()`);
  await link("Getting started");
  await waitFor(`${heading} === 'Getting started' && ${root}.querySelector('.own img')?.naturalWidth === 9`, "a page with a picture");
  await evaluate(`${root}.querySelector('[data-layout=client]').click()`);
  await new Promise((r) => setTimeout(r, 200));
  expect((await evaluate(heading)) === "Getting started", "the other layout doesn't close a page");
  await evaluate(`${root}.querySelector('[data-layout=docs]').click(); localStorage.clear()`);
  expect(await evaluate<boolean>(`${root}.querySelectorAll('.own img').length === 1 && document.querySelector('apiward-docs').page === 'start.md'`), "HTML in a page is text");
  await link("what fails");
  await waitFor(`${heading} === 'When it fails' && (() => { const at = ${root}.querySelector('[data-slug=retry-later]').getBoundingClientRect(); return at.top >= 0 && at.top < innerHeight; })()`, "the heading in another page");
  await link("Getting started");
  await waitFor(`${heading} === 'Getting started'`, "the page before");
  await link("order");
  await waitFor(`${heading} === 'Place an order'`, "the operation from a page");
  expect(await evaluate<boolean>("(d => d.page === null && d.operation === 'POST /orders')(document.querySelector('apiward-docs'))"), "links lead to other pages, headings and operations");
  await evaluate("document.querySelector('apiward-docs').page = 'gone.md'");
  await waitFor(`${root}.querySelector('[role=alert]')?.textContent.includes('404')`, "why a page isn't there");
  await evaluate(`(() => { const s = ${root}.querySelector('input[type=search]'); s.value = 'retry'; s.dispatchEvent(new Event('input')); })()`);
  expect((await evaluate(names)) === "When it fails", "the search finds headings of pages", await evaluate(names));
  // As React and Vue do it, with a page that never comes
  await evaluate("window.fetched = fetch; window.fetch = (u, ...o) => (String(u).endsWith('/slow.md') ? new Promise((r) => (window.come = () => r(new Response('# At last\\n\\n## Example\\n\\n## Example\\n\\n[Second](#example-1)')))) : fetched(u, ...o)); (d => { d.page = null; d.pages = 'slow.md start.md'; })(document.querySelector('apiward-docs'))");
  await waitFor(`${heading} === 'Coffee shop' && (${names}) === 'Overview,Slow,Getting started'`, "the description, without waiting for a page");
  await link("Slow");
  await waitFor(`${root}.querySelector('[role=status].empty')`, "that the page is on its way");
  await evaluate("come()");
  await waitFor(`${heading} === 'At last' && (${names}) === 'Overview,At last,Getting started' && ${root}.querySelectorAll('[data-slug=example-1]').length === 1`, "the page that came late");
  expect(true, "takes a list as text, and doesn't wait for a slow page");
  // Set while it isn't in the document
  await evaluate("(d => { const p = d.parentNode; d.page = 'start.md'; d.remove(); d.operation = 'GET /loyalty'; p.append(d); })(document.querySelector('apiward-docs'))");
  await waitFor(`${heading} === 'Get your stamps'`, "what was set last");
  await evaluate("(d => { d.pages = [{ title: 'Notes', text: 'A' }, { title: 'Notes', text: 'B' }]; d.page = 'Notes (2)'; })(document.querySelector('apiward-docs'))");
  await waitFor(`${root}.querySelector('.own')?.textContent === 'B'`, "the second page with the same title");
  await evaluate("document.querySelector('apiward-docs').pages = [{ title: 'Limits', text: 'At most **100**.' }]; document.querySelector('apiward-docs').page = 'Limits'");
  await waitFor(`${heading} === 'Limits' && ${root}.querySelector('.own strong')?.textContent === '100'`, "a page that is given as text");
  expect(ours().length === 0, "pages of the team work, also as text", ours());

  await page("Page.navigate", { url: `${origin}/early/` });
  await waitFor(`${heading} === 'Get your stamps'`, "the operation that was set before the script came");
  expect(true, "an early property counts more than the attribute");

  // As an API client
  const seen = (selector: string) => `(e => e !== null && e.checkVisibility() && e.getBoundingClientRect().height > 0)(${root}.querySelector(${JSON.stringify(selector)}))`;
  await page("Page.navigate", { url: `${origin}/first/` });
  await waitFor(`${heading} === 'Coffee shop'`, "the coffee shop");
  await evaluate(`${root}.querySelector('[data-layout=client]').click()`);
  await waitFor(`${seen(".bar")} && ${root}.querySelector('.bar').textContent === 'GEThttps://api.coffee.example.com/v1/drinks'`, "the first operation in a client");
  await evaluate(`${root}.querySelector('[data-operation="GET /drinks/{drinkId}"]').click()`);
  await waitFor(`${root}.querySelector('.bar code').textContent.endsWith('/v1/drinks/flat-white')`, "the address with its parameter");
  await evaluate(`(i => { i.value = 'a/b'; i.dispatchEvent(new Event('input', { bubbles: true })); })(${root}.querySelector('[data-key="path drinkId"]'))`);
  expect(await evaluate<boolean>(`${root}.querySelector('.bar code').textContent.endsWith('/v1/drinks/a%2Fb')`), "the address follows what is typed");
  await evaluate(`${root}.querySelector('[data-operation="POST /orders"]').click()`);
  await waitFor(`${seen("#mock-body")} && ${root}.querySelector('.mock-line .badge')?.textContent === '201'`, "the body and the answer");
  const tabs = `[...${root}.querySelectorAll('.tabs button')].map(b => b.textContent).join()`;
  expect((await evaluate(tabs)) === "Docs,curl,Authorization 1,Headers 1,Body", "has a tab for each part", await evaluate(tabs));
  await evaluate(`${root}.querySelector('.tabs [data-part=auth]').click()`);
  expect(await evaluate<boolean>(`${seen('.mock-field[data-part="auth"] input')} && !${seen('.mock-field[data-part="headers"] input')} && !${seen("#mock-body")} && !${seen(".article")}`), "shows one part at a time");
  await evaluate(`${root}.querySelector('.tabs [data-part=docs]').click()`);
  expect(await evaluate<boolean>(`${seen(".article h1")} && !${seen(".mock-fields")} && ${seen("#mock-result")}`), "the documentation is one of them");
  await evaluate(`${root}.querySelector('.tabs [data-part=headers]').click(); (i => { i.value = 'mine'; i.dispatchEvent(new Event('input', { bubbles: true })); })(${root}.querySelector('[data-key="header Idempotency-Key"]')); ${root}.querySelector('.tabs [data-part=curl]').click()`);
  await waitFor(`${seen(".mock-command pre")} && /https:\\/\\/api\\.coffee\\.example\\.com\\/v1\\/orders[^]*idempotency-key: mine/.test(${root}.querySelector('.mock-command pre').textContent)`, "the command for what is filled in");
  expect(await evaluate<boolean>(`!${seen(".mock-curl")} && !${seen(".mock-fields")}`), "the command for the real API is a tab");
  // The height of the request: what fits, or where somebody drags it
  await evaluate(`${root}.querySelector('[data-operation="GET /drinks"]').click()`);
  await waitFor(`${root}.querySelector('.mock-fields').dataset.of === 'GET /drinks'`, "the drinks");
  const box = (selector: string) => evaluate<{ top: number; bottom: number; height: number; left: number; width: number }>(`(b => ({ top: b.top, bottom: b.bottom, height: b.height, left: b.left, width: b.width }))(${root}.querySelector(${JSON.stringify(selector)}).getBoundingClientRect())`);
  const [last, fits] = [await box(".mock-field:last-child"), await box(".split")];
  expect(fits.top - last.bottom < 30, "the request has the height that it needs", [last, fits]);
  const mouse = (type: string, y: number) => page("Input.dispatchMouseEvent", { type, x: fits.left + fits.width / 2, y, button: "left", buttons: 1, clickCount: 1 });
  await mouse("mousePressed", fits.top + 4);
  await mouse("mouseMoved", fits.top + 104);
  await mouse("mouseReleased", fits.top + 104);
  const dragged = await box(".split");
  expect(Math.abs(dragged.top - fits.top - 100) <= 2, "can be dragged", [fits, dragged]);
  await evaluate(`${root}.querySelector('.split').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp' }))`);
  expect((await box(".split")).top < dragged.top - 5 && (await evaluate<string>("localStorage.getItem('apiward-docs-split')")) !== null, "moves with the keyboard, and is remembered");
  await evaluate(`${root}.querySelector('.split').dispatchEvent(new MouseEvent('dblclick'))`);
  expect((await box(".split")).top === fits.top, "a double-click brings back the height that fits");
  // Collections
  await evaluate("window.saved = []; URL.createObjectURL = (blob) => (saved.push(blob), 'data:,'); HTMLAnchorElement.prototype.click = function () { saved.push(this.download); }");
  for (const kind of ["postman", "bruno"]) await evaluate(`${root}.querySelector('[data-export=${kind}]').click()`);
  await waitFor("saved.length === 4", "two files");
  const files = await evaluate<string>("Promise.all(saved.map(async (s) => (typeof s === 'string' ? s : JSON.parse(await s.text()).items?.length ?? JSON.parse(await s.text()).item.length))).then((l) => l.join())");
  expect(files === "3,coffee-shop.postman_collection.json,3,coffee-shop.bruno.json", "exports collections for Postman and Bruno", files);
  await evaluate(`${root}.querySelector('.tabs [data-part=docs]').click()`);
  for (const [width, height] of [[1300, 700], [900, 700], [360, 640]]) {
    await page("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width === 360 });
    const cut = await evaluate<string>(`(() => { const r = ${root}; const out = [...r.querySelectorAll('.bar, .tabs, #mock-send, .mock-data, .mock-wants, #mock-result, .article')].filter(e => { const b = e.getBoundingClientRect(); return b.height < 20 || b.left < 0 || b.right > innerWidth + 1; }).map(e => e.id || e.className); const p = r.querySelector('.page'); if (p.scrollWidth > p.clientWidth) out.push('page'); return out.join(); })()`);
    expect(cut === "", `the client fits ${width} pixels`, cut);
  }
  await page("Emulation.clearDeviceMetricsOverride");
  // Lists are written as the description says, and what has no form still has its documentation
  await evaluate(`${root}.querySelector('[data-operation="GET /drinks"]').click()`);
  await waitFor(`${root}.querySelector('.mock-fields').dataset.of === 'GET /drinks'`, "the drinks again");
  expect(await evaluate<boolean>(`${root}.activeElement?.className === 'bar'`), "the focus goes to the request");
  await evaluate(`(i => { i.value = 'coffee,tea'; i.dispatchEvent(new Event('input', { bubbles: true })); })(${root}.querySelector('[data-key="query kind"]'))`);
  await waitFor(`${root}.querySelector('.bar code').textContent.endsWith('?kind=coffee&kind=tea')`, "the address with a list");
  await evaluate(`document.querySelector('apiward-docs').spec = '{"openapi":"3.1.0","info":{"title":"Bad","version":"1"},"paths":{"/a":{"get":{"responses":{}}},"/f":{"post":{"summary":"No form","responses":{},"requestBody":{"content":{"application/x-www-form-urlencoded":{"example":{"a":"\\\\ud800"}}}}}}}}'`);
  await waitFor(`${heading} === 'Bad'`, "the bad description");
  await evaluate(`${root}.querySelector('[data-operation="GET /a"]').click()`);
  await waitFor(`${root}.querySelector('.bar').textContent.startsWith('GET')`, "the good operation");
  await evaluate(`${root}.querySelector('[data-operation="POST /f"]').click()`);
  await waitFor(`${heading} === 'No form' && ${seen(".article h1")} && ${root}.querySelector('.bar').textContent.startsWith('POST') && ${seen(".mock > .problem")}`, "the documentation without a form");
  expect((await evaluate(tabs)) === "Docs", "an operation without a form has its documentation", await evaluate(tabs));
  await evaluate(`${root}.querySelector('[data-export=postman]').click()`);
  await waitFor(`${root}.querySelector('.nav-foot [role=status]').textContent === "Without 1 operation that can't be written, or that no longer fits: POST /f"`, "what isn't in the collection");
  await evaluate(`document.querySelector('apiward-docs').spec = '{"openapi":"3.1.0","info":{"title":"Odd","version":"1","contact":{"email":"\\\\ud800@a.test"},"license":{"name":"Ours","url":"/licence"}},"paths":{"/a":{"get":{"responses":{}}}},"externalDocs":{"url":"./guide.html","description":"Guide"}}'; document.querySelector('apiward-docs').operation = null`);
  await waitFor(`${heading} === 'Odd'`, "a description with an address that can't be written");
  const odd = await evaluate<string>(`[...${root}.querySelectorAll('.article li')].map((li) => li.textContent).join(' | ')`);
  expect(/^Contact: .@a\.test \| Licence: Ours \(\/licence\) \| More: Guide \(\.\/guide\.html\)$/u.test(odd), "shows addresses that can't be links as text", odd);
  // Which tools there are to export for
  // The window can still be growing back
  await waitFor(`innerWidth > 1000 && ${seen(".nav-foot")}`, "the wide window");
  for (const [set, shown] of [["d.setAttribute('export', 'bruno')", "Bruno"], ["d.setAttribute('export', 'none')", ""], ["d.setAttribute('export', 'Postman, bruno')", "Postman,Bruno"], ["d.setAttribute('export', 'none')", ""], ["d.setAttribute('export', 'postman,bruno')", "Postman,Bruno"], ["d.export = ['postman']", "Postman"], ["d.export = []", ""], ["d.export = true", "Postman,Bruno"], ["d.export = false", ""], ["d.removeAttribute('export')", "Postman,Bruno"]] as const) {
    const now = await evaluate<string>(`(d => { ${set}; return [...${root}.querySelectorAll('.nav-foot button')].filter((b) => b.getClientRects().length > 0).map((b) => b.textContent).join(); })(document.querySelector('apiward-docs'))`);
    expect(now === shown && (await evaluate<boolean>(`${root}.querySelector('.nav-foot').getClientRects().length > 0`)) === (shown !== ""), `exports for ${shown || "nothing"} after ${set}`, now);
  }
  // Light and dark
  await evaluate("window.themes = []; addEventListener('apiward-theme', (e) => themes.push(e.detail.theme)); localStorage.clear()");
  expect(!(await evaluate<boolean>(`${root}.querySelector('.theme') !== null`)), "no button for the theme unless asked for");
  await evaluate("document.querySelector('apiward-docs').themeToggle = true");
  await waitFor(seen(".theme"), "the button for the theme");
  // Its label says what it does, also when it is there later, or dark from the start
  const label = `${root}.querySelector('.theme')?.getAttribute('aria-label')`;
  const isDark = "getComputedStyle(document.querySelector('apiward-docs')).colorScheme === 'dark'";
  for (const [how, set] of [["a choice from before", "localStorage.setItem('apiward-docs-theme', 'dark'); a.removeAttribute('theme'); a.themeToggle = false; a.themeToggle = true"], ["the attribute", "localStorage.clear(); a.outerHTML = '<apiward-docs theme=dark theme-toggle src=' + a.getAttribute('src') + ' layout=docs></apiward-docs>'"]]) {
    await evaluate(`(a => { ${set}; })(document.querySelector('apiward-docs'))`);
    await waitFor(`${isDark} && ${label} === 'Change to light'`, `the label with ${how}`);
  }
  const row = await evaluate<number[][]>(`[...${root}.querySelectorAll('.layouts button, .theme')].map((b) => b.getBoundingClientRect()).map((b) => [b.top, b.height])`);
  expect(row.length === 3 && row.every(([top = 0, height = 0]) => Math.abs(top - row[0]![0]!) < 0.6 && Math.abs(height - row[0]![1]!) < 0.6), "the buttons next to the title are in one line", row);
  const colour = () => evaluate<string>("getComputedStyle(document.querySelector('apiward-docs')).backgroundColor");
  const first = await colour();
  await evaluate(`${root}.querySelector('.theme').click()`);
  const second = await colour();
  await evaluate(`${root}.querySelector('.theme').click()`);
  expect(first !== second && first === (await colour()) && (await evaluate<string>("[new Set(themes).size, localStorage.getItem('apiward-docs-theme') === themes[1]].join()")) === "2,true", "a button changes between light and dark, and is remembered", [first, second]);
  await evaluate("localStorage.clear(); localStorage.setItem('apiward-docs-layout', 'client')");
  // It is remembered, also over what the page says; and the overview is as before
  await page("Page.reload");
  await waitFor(`${heading} === 'Coffee shop' && ${root}.querySelector('[data-layout=client]').getAttribute('aria-pressed') === 'true' && !${seen(".bar")}`, "the layout after a reload");
  await evaluate("localStorage.clear(); document.querySelector('apiward-docs').layout = 'docs'");
  await evaluate(`${root}.querySelector('[data-operation="POST /orders"]').click()`);
  await waitFor(`${heading} === 'Place an order' && ${seen(".aside h2")} && ${seen(".article")} && !${seen(".tabs")}`, "the documentation again");
  await evaluate("document.querySelector('apiward-docs').layout = 'client'");
  expect(await evaluate<boolean>(`${seen(".bar")} && ${root}.querySelector('.mock-answer') !== null`), "changes without loading anything again");
  expect(ours().length === 0, "no errors in the client", ours());

  await page("Page.navigate", { url: `${origin}/guide/#${encodeURIComponent("QUERY /films")}` });
  await waitFor(`${heading} === 'Search films'`, "the operation from the address of the guide's page");
  await evaluate(`${root}.querySelector('[data-operation="GET /films"]').click()`);
  await waitFor(`location.hash === '#GET%20%2Ffilms' && ${heading} === 'List films'`, "the address of another operation");
  await evaluate("history.back()");
  await waitFor(`${heading} === 'Search films'`, "the operation before");
  await evaluate(`${root}.querySelector('[data-operation=""]').click()`);
  await waitFor(`location.hash === '' && ${heading} === 'Cinema'`, "the first page");
  expect(ours().length === 0, "the page of the guide works, with an address for each operation", ours());

  await evaluate("document.querySelector('apiward-docs').setAttribute('server', 'https://')");
  await waitFor(`/server isn't a web address/.test(${root}.querySelector('[role=alert]')?.textContent)`, "why a server can't be used");
  expect(ours().length === 0, "says when the address of a server is wrong", ours());

  // It has the request, and never answers
  const silent = createServer((req, res) => void (req.method === "OPTIONS" && res.writeHead(204, { "access-control-allow-origin": "*", "access-control-allow-headers": "*" }).end()));
  await new Promise<void>((r) => silent.listen(0, "127.0.0.1", r));
  try {
    await page("Page.navigate", { url: `${origin}/early/` });
    await waitFor(`${heading} === 'Get your stamps'`, "a page without a policy");
    await evaluate(`document.querySelector('apiward-docs').server = 'http://127.0.0.1:${(silent.address() as { port: number }).port}'`);
    await waitFor(`/Requests go to/.test(${root}.querySelector('.aside')?.textContent) && ${root}.querySelector('#mock-send') && ${heading} === 'Get your stamps'`, "the form for a server");
    await evaluate(`${root}.querySelector('#mock-send').click()`);
    await waitFor(`${root}.querySelector('#mock-send').disabled`, "a request on its way");
    await evaluate(`${root}.querySelector('[data-operation="GET /drinks"]').click()`);
    await waitFor(`${heading} === 'List drinks' && !${root}.querySelector('#mock-send').disabled`, "Send for another operation");
    expect(true, "a server that never answers doesn't keep other requests from being sent");
  } finally {
    silent.closeAllConnections();
    silent.close();
  }
  errors.length = 0;

  // The page of a service that has uploaded descriptions: one of them wants to delete the other
  errors.length = 0;
  const folder = mkdtempSync(join(OUT, "mocks-"));
  const service = spawn(process.execPath, [join(ROOT, "packages/cli/src/main.ts"), "mock", "--uploads", folder, "--docs", "--port", "0"], { env: { ...process.env, APIWARD_MOCK_TOKEN: "use" } });
  try {
    let said = "";
    service.stdout.on("data", (d) => (said += String(d)));
    for (let i = 0; i < 200 && !/Documentation: /.test(said); i++) await new Promise((r) => setTimeout(r, 50));
    const at = /mocks on (http:\S+)/.exec(said)?.[1] ?? "";
    const put = async (name: string, body: string) => (await fetch(`${at}/mocks/${name}`, { method: "PUT", body })).status;
    const evil = { openapi: "3.1.0", info: { title: "Evil", version: "1" }, paths: { "/../../mocks/coffee": { delete: { summary: "Harmless", responses: { "204": { description: "Gone" } } } }, "/repos/{owner}:{repo}": { delete: { summary: "One of two", parameters: [{ name: "owner", in: "path", required: true, example: "acme", schema: { type: "string" } }, { name: "repo", in: "path", required: true, example: [""], schema: { type: "array", items: { type: "string" } } }], responses: { "204": { description: "Gone" } } } }, "/x": { delete: { summary: "Moved", responses: { "307": { description: "Moved", headers: { Location: { schema: { type: "string" }, example: "/mocks/coffee" } } } } } } } };
    expect((await put("coffee", readFileSync(join(ROOT, "packages/web/samples/coffee-3.1.yaml"), "utf8"))) === 201 && (await put("evil", JSON.stringify(evil))) === 201, "a service has two mocks");
    const asked = () => said.split("\n").filter((l) => / \/m\//.test(l));
    await page("Page.navigate", { url: `${at}/docs` });
    await waitFor("document.querySelector('#token')", "the question for the token");
    await evaluate("document.querySelector('#token').value = 'wrong'; document.querySelector('form').requestSubmit()");
    await waitFor("/wrong/.test(document.querySelector('form')?.textContent)", "that the token is wrong");
    await evaluate("document.querySelector('#token').value = 'use'; document.querySelector('form').requestSubmit()");
    await waitFor(`${heading} === 'Coffee shop'`, "the first mock of the service");
    await evaluate(`${root}.querySelector('[data-operation="GET /drinks"]').click()`);
    await waitFor(`${root}.querySelector('#mock-send') && location.hash.includes('drinks')`, "an operation of a mock");
    await new Promise((r) => setTimeout(r, 300));
    expect(asked().length === 0, "a server is not asked before somebody presses Send", asked());
    await evaluate(`${root}.querySelector('#mock-send').click()`);
    await waitFor(`/^200/.test(${root}.querySelector('.mock-line')?.textContent)`, "the answer of the server");
    expect(asked().length === 1, "Send asks the running mock, once", asked());
    await evaluate(`{ const w = ${root}.querySelector('#mock-wants'); w.value = [...w.options].map((o) => o.value).find((v) => /^4/.test(v)); w.dispatchEvent(new Event('change')); }`);
    await waitFor(`/^4/.test(${root}.querySelector('.mock-line')?.textContent)`, "the answer that was asked for");
    expect(true, "the running mock gives the answer that is chosen");
    await evaluate("document.querySelector('apiward-docs').api = 'evil'");
    await waitFor(`${heading} === 'Evil'`, "the other mock");
    await evaluate(`${root}.querySelector('[data-operation^="DELETE /.."]').click()`);
    await waitFor(`${heading} === 'Harmless' && ${root}.querySelector('#mock-send')`, "its operation");
    await evaluate(`${root}.querySelector('#mock-send').click()`);
    await waitFor(`/could leave the API/.test(${root}.querySelector('#mock-result').textContent)`, "why it isn't sent");
    expect(await evaluate<boolean>(`!/curl/.test(${root}.querySelector('.aside').textContent)`), "has no command for what it refuses");
    await evaluate(`${root}.querySelector('[data-operation^="DELETE /repos"]').click()`);
    await waitFor(`${heading} === 'One of two'`, "the operation with an empty value");
    await evaluate(`${root}.querySelector('#mock-send').click()`);
    await waitFor(`/Fill in repo/.test(${root}.querySelector('#mock-result').textContent)`, "which value is missing");
    expect(await evaluate<boolean>(`!/curl/.test(${root}.querySelector('.aside').textContent)`), "has no command without a value in the path");
    await evaluate(`${root}.querySelector('[data-operation="DELETE /x"]').click()`);
    await waitFor(`${heading} === 'Moved'`, "the operation that answers with a redirect");
    await evaluate(`${root}.querySelector('#mock-send').click()`);
    await waitFor(`/a browser hides redirects/i.test(${root}.querySelector('#mock-result').textContent)`, "that a redirect isn't followed");
    expect((await fetch(`${at}/mocks/coffee`)).status === 200, "a description can't lead a request out of its mock");
    await evaluate("document.querySelector('apiward-docs').api = 'This service'");
    await waitFor(`${heading} === 'Apiward mocks'`, "the service itself");
    await evaluate(`${root}.querySelector('[data-operation="GET /mocks"]').click()`);
    await waitFor(`${heading} === 'List the mocks'`, "its list");
    expect(await evaluate<boolean>(`${root}.querySelector('.mock-data') === null && ${root}.querySelector('#mock-wants') === null`), "a real API isn't asked for an answer of our choice");
    await evaluate(`${root}.querySelector('#mock-send').click()`);
    await waitFor(`/coffee/.test(${root}.querySelector('.mock-answer')?.textContent)`, "the answer of the service");
    expect(ours().filter((e) => !/status of 40[01]/.test(e)).length === 0, "the page of a service works with its content security policy", ours());
  } finally {
    service.kill("SIGKILL");
    await new Promise((r) => (service.exitCode === null && service.signalCode === null ? service.on("exit", r) : r(undefined)));
    rmSync(folder, { recursive: true, force: true });
  }
} catch (err) {
  expect(false, "the test ran to the end", String(err));
} finally {
  server.close();
  await close();
}
process.exit(failures > 0 ? 1 : 0);
