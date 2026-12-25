#!/usr/bin/env node
/**
 * Browser smoke test for the playground: serves build/site, opens it in
 * headless Chrome over the DevTools protocol (Node's built-in WebSocket, no
 * dependencies), and checks that every sample is checked in the worker and
 * the expected findings appear on the page.
 *
 *   node scripts/build-web.ts && node scripts/web-smoke.ts [--chrome <path>] [--screenshot <dir>] [--docs-images]
 */
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { inFolder, openChrome, serve, notYet } from "./chrome.ts";
import { UNREADABLE } from "./readable.ts";

const SITE = fileURLToPath(new URL("../build/site/", import.meta.url));
const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
};
const SHOTS = arg("--screenshot");
/** Also take the screenshots of the documentation. */
const DOCS_IMAGES = process.argv.includes("--docs-images");
if (arg("--url") === undefined && !existsSync(join(SITE, "index.html"))) throw new Error("build/site is missing: run node scripts/build-web.ts");

// ---- static server ----
let broken = false; // leave out a file of the engine
const { server, origin: here } = await serve((path) => (broken && path.endsWith("/engine/src/index.js") ? undefined : inFolder(SITE, path)));
const origin = (arg("--url") ?? here).replace(/\/$/, "");
const { page: s, evaluate, callWith, errors, close } = await openChrome(arg("--chrome"));
const waitFor = async (expression: string, what: string, ms = 20_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const r = await s<{ result: { value: unknown }; exceptionDetails?: unknown }>("Runtime.evaluate", { expression, returnByValue: true }).catch(notYet);
    if (r.exceptionDetails === undefined && Boolean(r.result.value)) return;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}; status: ${await evaluate<string>("document.getElementById('status')?.textContent ?? ''")}; errors: ${errors.join(" | ")}`);
    await new Promise((r) => setTimeout(r, 100));
  }
};
const page = () =>
  evaluate<{ status: string; title: string; issues: string[]; problems: string; notes: string; files: string[] }>(`({
    status: document.getElementById('status').textContent,
    title: document.getElementById('results-title').textContent,
    issues: [...document.querySelectorAll('.issue')].map(e => e.querySelector('.rid').textContent + ' ' + e.querySelector('.msg').textContent),
    problems: document.getElementById('problems').textContent,
    notes: document.getElementById('notes').textContent,
    files: [...document.querySelectorAll('#tree li')].map(e => e.title),
  })`);
/** In every state that has a picture. */
const unreadable = new Set<string>();
const shot = async (name: string) => {
  for (const problem of await evaluate<string[]>(UNREADABLE)) unreadable.add(`${problem} (${name})`);
  if (!SHOTS) return;
  const { data } = await s<{ data: string }>("Page.captureScreenshot", { format: "png" });
  writeFileSync(join(SHOTS, `${name}.png`), Buffer.from(data, "base64"));
};
/** In light and dark, without the version, which would soon look old. */
const docsImage = async (name: string) => {
  if (!DOCS_IMAGES) return;
  await evaluate("document.getElementById('version').style.visibility = 'hidden'");
  for (const value of ["dark", "light"]) {
    await s("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value }] });
    const { data } = await s<{ data: string }>("Page.captureScreenshot", { format: "png" });
    writeFileSync(join(import.meta.dirname, "../docs/images", `${name}-${value}.png`), Buffer.from(data, "base64"));
  }
  await evaluate("document.getElementById('version').style.visibility = ''");
};
const checked = "document.getElementById('status').textContent.startsWith('Checked')";

let failures = 0;
const expect = (ok: boolean, label: string, detail = "") => {
  process.stdout.write(`${ok ? "✔" : "✖"} ${label}${ok ? "" : `\n    ${detail}`}\n`);
  if (!ok) failures++;
};

try {
  // 1. Start page: the pet store sample, checked in the worker.
  await s("Page.navigate", { url: `${origin}/` });
  if (arg("--url")) process.stdout.write(`(testing ${origin})\n`);
  await waitFor(checked, "the first check");
  let p = await page();
  expect(p.files.join() === "petstore-3.0.yaml", "loads the pet store sample", p.files.join());
  const loaded = await evaluate<string[]>("performance.getEntriesByType('resource').map(e => new URL(e.name)).filter(u => u.origin === location.origin && !u.pathname.endsWith('/favicon.ico')).map(u => u.pathname)");
  const folders = new Set(loaded.map((u) => /\/v-[0-9a-f]{12}\//.exec(u)?.[0]));
  expect(loaded.length > 2 && folders.size === 1 && !folders.has(undefined), "loads every file from this version's folder", loaded.join("\n    "));
  expect(p.issues.some((i) => i.startsWith("oas3.0/operation-id-unique")), "reports a duplicate operationId", p.issues.join("\n    "));
  expect(p.issues.some((i) => i.startsWith("oas3.0/path-params-declared")), "reports an undeclared path parameter");
  expect(p.issues.some((i) => i.startsWith("apiward/")), "runs apiward:recommended");
  const current = "[...document.querySelectorAll('.sample[aria-current=true]')].map(e => e.dataset.sample).join()";
  expect((await evaluate<string>(current)) === "petstore", "marks the sample that is loaded", await evaluate<string>(current));
  const cut = "[...document.querySelectorAll('.sample .what')].filter(e => e.scrollWidth > e.clientWidth).map(e => e.textContent).join()";
  expect((await evaluate<string>(cut)) === "", "shows the whole text of every sample", await evaluate<string>(cut));
  const columns = await evaluate<{ starts: number[]; tight: string[] }>(`({
    starts: [...new Set([...document.querySelectorAll('.sample .what')].map(e => Math.round(e.getBoundingClientRect().left)))],
    tight: [...document.querySelectorAll('.sample > :first-child')].filter(e => e.scrollWidth > e.clientWidth).map(e => e.textContent),
  })`);
  expect(columns.starts.length === 1 && columns.tight.length === 0, "the samples' descriptions are in one column", JSON.stringify(columns));
  await shot("1-petstore");
  const lines = await evaluate<string[]>("['#gutter-lines .ln', '#text'].map((e) => getComputedStyle(document.querySelector(e)).lineHeight)");
  expect(lines[0] === lines[1] && lines[0] !== "normal", "line numbers are as high as their lines", lines.join());
  for (const value of ["dark", "light"]) {
    await s("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value }] });
    const look = await evaluate<{ background: string; columns: number; editor: number }>("({ background: getComputedStyle(document.body).backgroundColor, columns: getComputedStyle(document.querySelector('.main')).gridTemplateColumns.split(' ').length, editor: document.getElementById('text').clientHeight })");
    expect(look.columns === 3 && look.editor > 300 && look.background === (value === "dark" ? "rgb(20, 21, 24)" : "rgb(247, 247, 248)"), `looks right in ${value} mode`, JSON.stringify(look));
    await shot(`1-${value}`);
  }

  // The Docs view
  {
    const docs = "document.getElementById('docs').shadowRoot";
    const heading = `${docs}.querySelector('h1')?.textContent`;
    const press = (text: string) => evaluate(`[...${docs}.querySelectorAll('button, a, summary')].find(b => b.textContent.includes(${JSON.stringify(text)})).click()`);
    await evaluate("document.getElementById('mode-docs').click()");
    await waitFor(`${heading} === 'Pet Store'`, "the docs");
    await press("Get a pet");
    await waitFor(`${heading} === 'Get a pet' && ${docs}.querySelector('.mock-line')?.textContent.includes('500')`, "an operation");
    expect(await evaluate<boolean>("location.search === '?sample=petstore&view=docs&op=GET+/pets/%7BpetId%7D'"), "the address names the operation", await evaluate<string>("location.search"));
    expect(await evaluate<boolean>(`/leads nowhere/.test(${docs}.querySelector('.article').textContent)`), "the docs say what is wrong in the description");
    await shot("1-docs");
    // Every size, without anything that is wider than the screen
    for (const [width, height] of [[320, 568], [390, 844], [768, 1024], [1024, 768], [1440, 900], [2560, 1300]] as const) {
      await s("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 700 });
      const size = await evaluate<{ page: number; article: boolean; nav: boolean; columns: number }>(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => { const d = ${docs}; const box = (q) => d.querySelector(q).getBoundingClientRect(); r({ page: document.documentElement.scrollWidth, article: d.querySelector('.article').scrollWidth <= d.querySelector('.article').clientWidth && box('.article').right <= innerWidth && box('.aside').right <= innerWidth, nav: box('.nav').width > 0, columns: 1 + (box('.nav').width > 0 ? 1 : 0) + (box('.aside').left >= box('.article').right ? 1 : 0) }); })))`);
      expect(size.page <= width && size.article && size.columns === (width < 700 ? 1 : width < 1080 ? 2 : 3), `the docs fit ${width} × ${height}`, JSON.stringify(size));
      await shot(`1-docs-${width}`);
    }
    await s("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await press("Operations");
    expect(await evaluate<boolean>(`${docs}.querySelector('.nav').getBoundingClientRect().height > 300`), "on a phone, a button shows the operations");
    await press("List pets");
    await waitFor(`${heading} === 'List pets' && ${docs}.querySelector('.nav').getBoundingClientRect().height === 0`, "the list to close");
    await s("Emulation.clearDeviceMetricsOverride");
    await evaluate("history.back()");
    await waitFor(`${heading} === 'Get a pet'`, "the operation before");
    // Light and dark by choice, against what the system has
    await s("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] });
    const colour = `getComputedStyle(${docs}.querySelector('.article')).color`;
    const auto = await evaluate<string>(colour);
    await evaluate("document.getElementById('theme').click()");
    const light = await evaluate<string>(colour);
    await evaluate("document.getElementById('theme').click()");
    expect(light !== auto && auto === (await evaluate<string>(colour)), "light and dark can be chosen", `${auto} ${light}`);
    await evaluate("document.getElementById('theme').click()");
    await s("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
    await press("Fix: ");
    await waitFor(`${docs}.querySelector('.mock-line')?.textContent.includes('200') && !/leads nowhere/.test(${docs}.querySelector('.article').textContent)`, "the docs without the mistake");
    expect(true, "a fix in the docs corrects the description, and the docs show it");
    await s("Page.navigate", { url: `${origin}/?sample=orders&view=docs&op=POST+/orders` });
    await waitFor(`${heading} === 'Create an order' && ${docs}.querySelector('.mock-line')?.textContent.includes('201')`, "an operation from the address");
    await docsImage("docs");
    await press("Show what is inside");
    await waitFor(`${docs}.querySelector('details.more[open] .row .name')?.textContent === 'amount'`, "what is inside");
    expect(/^curl -X 'POST' --url 'https:\/\/api\.example\.com\/v2\/orders\?key=mock-key'/.test(await evaluate<string>(`${docs}.querySelector('.mock-curl pre').textContent`)), "has the command for the real API", await evaluate<string>(`${docs}.querySelector('.mock-curl pre').textContent`));
    // Two APIs with the same operation: links and Back know which
    const load = (names: string[]) => callWith("function (names) { const files = new DataTransfer(); for (const name of names) files.items.add(new File([`openapi: 3.1.0\\ninfo: { title: ${name}, version: '1' }\\npaths:\\n  /same:\\n    get: { summary: In ${name}, responses: { '200': { description: OK } } }\\n`], `${name}.yaml`)); const input = document.getElementById('file-input'); input.files = files.files; input.dispatchEvent(new Event('change')); }", names);
    await load(["one", "two"]);
    await waitFor(`${heading} === 'one'`, "two APIs");
    await press("In one");
    await waitFor(`${heading} === 'In one'`, "the operation of the first");
    await evaluate(`(() => { const s = ${docs}.querySelector('.nav select'); s.selectedIndex = 1; s.dispatchEvent(new Event('change')); })()`);
    await waitFor(`${heading} === 'In two'`, "the same operation of the second");
    await evaluate("(() => { navigator.clipboard.writeText = async (t) => { window.copied = t; }; document.getElementById('share').click(); })()");
    await waitFor("window.copied", "the link");
    const both = await evaluate<string>("window.copied");
    await evaluate("history.go(-1)");
    await waitFor(`${heading} === 'In one'`, "the first API again");
    expect(true, "Back goes to the operation of the other API");
    // Something is opened while other files are on their way
    await load(["three"]);
    // On a fast computer they are there already, and the button isn't
    await evaluate(`[...${docs}.querySelectorAll('button, a, summary')].find(b => b.textContent.includes("In one"))?.click()`);
    await waitFor(`${heading} === 'three' || ${heading} === 'In three'`, "the new files");
    expect(true, "opening something doesn't stop new files from being shown");
    await s("Page.navigate", { url: both });
    await waitFor(`${heading} === 'In two'`, "the shared operation of the second API");
    await evaluate("document.getElementById('mode-check').click()");
    expect(await evaluate<boolean>("location.hash.startsWith('#s=')"), "a shared link opens the right API, and stays in the address in Check");
    await s("Page.navigate", { url: `${origin}/` });
    await waitFor(checked, "the start page");
  }

  // Try it, in the docs
  const sampleOf = async (name: string) => {
    await evaluate(`document.getElementById('status').textContent = ''`);
    await evaluate(`document.querySelector('[data-sample=${name}]').click()`);
    await waitFor(checked, name);
  };
  const D = "document.getElementById('docs').shadowRoot";
  const answer = `${D}.querySelector('#mock-result .badge')?.textContent`;
  const body = `${D}.querySelector('.mock-answer')?.textContent`;
  const shows = (operation: string) => waitFor(`${D}.querySelector('.mock-fields')?.dataset.of === ${JSON.stringify(operation)} && ${answer}`, operation);
  const pick = async (operation: string) => {
    await evaluate(`${D}.querySelector('[data-operation="${operation}"]').click()`);
    await shows(operation);
  };
  const type = (selector: string, value: string) => callWith("function ([selector, value]) { const e = document.querySelector(selector) ?? document.getElementById('docs').shadowRoot.querySelector(selector); e.value = value; e.dispatchEvent(new Event('input')); }", [selector, value]);
  const sendIt = () => evaluate(`${D}.getElementById('mock-send').click()`);
  const from = (data: string) => evaluate(`${D}.querySelector('[data-from=${data}]').click()`);
  const button = (label: string) => evaluate(`[...${D}.querySelectorAll('#mock-result button')].find(b => b.textContent.startsWith(${JSON.stringify(label)})).click()`);
  const toDocs = "document.getElementById('to-docs')";
  await sampleOf("graphql");
  expect(await evaluate<boolean>(`${toDocs}.hidden && document.getElementById('tabs').hidden`), "no way to the docs for GraphQL");
  await sampleOf("petstore");
  /** The cursor, at the first place with this text. */
  const cursor = (text: string) => callWith("function (text) { const t = document.getElementById('text'); const at = t.value.indexOf(text); t.setSelectionRange(at, at); }", text);
  await cursor("/pets/{petId}");
  await evaluate(`${toDocs}.click()`);
  await shows("GET /pets/{petId}");
  expect(await evaluate<boolean>("location.search.endsWith('&op=GET+/pets/%7BpetId%7D')"), "Open in Docs opens the operation at the cursor", await evaluate<string>("location.search"));
  expect((await evaluate<string>(`${D}.querySelector('.mock-cli code').textContent`)) === "npx apiward mock petstore-3.0.yaml", "names the command for other programs");
  await button("Show line 36");
  expect(await evaluate<boolean>("!document.getElementById('hl').hidden && !document.getElementById('main').hidden"), "shows the mistake in the editor");
  // Going back checks again, and the button comes anew with it
  const fix = `[...${D}.querySelectorAll('#mock-result button')].find(b => b.textContent.startsWith('Fix: '))`;
  await evaluate(`window.fixBefore = ${fix}; document.getElementById('mode-docs').click()`);
  await waitFor(`${fix} && ${fix} !== window.fixBefore`, "the fix");
  await button("Fix: ");
  await waitFor(`${answer} === '200'`, "the answer after the fix");
  await type(".mock-field input[data-key^=path]", "");
  await sendIt();
  await waitFor(`${answer} === '404'`, "404 without the value in the path");
  expect(true, "an empty value in the path gives 404");
  await pick("GET /pets");
  await evaluate(`window.before = ${body}`);
  await sendIt();
  await waitFor(`${body} && ${body} !== window.before`, "other data");
  expect(/"name"/.test(await evaluate<string>(body)), "Send gives other data that fits each time");
  // From an example to made-up data, and back
  await sampleOf("orders");
  await waitFor(`${D}.querySelector('[data-operation="GET /orders"]')`, "the orders");
  await pick("GET /orders");
  await waitFor(`${body} && !${body}.includes('MUG-RED')`, "generated data, also with an example");
  await from("example");
  await waitFor(`${body}?.includes('MUG-RED')`, "the example");
  await evaluate(`window.line = ${D}.querySelector('.mock-line')`);
  await sendIt();
  await waitFor(`${D}.querySelector('.mock-line') !== window.line`, "the same example, sent again");
  expect(await evaluate<boolean>(`${body}.includes('MUG-RED')`), "the example stays when it is sent again");
  await shot("1-docs-example");
  await from("generated");
  await waitFor(`${body} && !${body}.includes('MUG-RED')`, "generated data");
  await evaluate(`window.before = ${body}`);
  await sendIt();
  await waitFor(`${body} && ${body} !== window.before`, "other generated data");
  expect(true, "changes between the example and generated data");
  // An edit of the description changes the answer, and what was typed stays
  const spec = `openapi: 3.1.0
info: { title: A, version: "1" }
servers: [{ url: https://a.example.com/v1 }]
paths:
  /n:
    get:
      parameters: [{ name: q, in: query, required: true, schema: { type: integer, maximum: 5 } }]
      responses:
        "200": { description: OK, content: { application/json: { example: before } } }
        "404": { description: Gone, content: { application/json: { examples: { gone: { value: "<img src=x onerror=alert(1)>" } } } } }
    post:
      responses: { "204": { description: Done } }
`;
  await sampleOf("petstore");
  await type("#text", spec);
  await waitFor(`${D}.querySelector('[data-operation="GET /n"]')`, "the edited description");
  await pick("GET /n");
  await type(".mock-field input", "3");
  await sendIt();
  await waitFor(`${body}?.includes('before')`, "the example");
  expect(await evaluate<boolean>(`/No other data/.test(${D}.querySelector('.mock-from').textContent)`), "says why the example answers without a schema");
  await type("#text", spec.replace("before", "after"));
  await waitFor(`${body}?.includes('after')`, "the new example");
  expect((await evaluate<string>(`${D}.querySelector('.mock-field input').value`)) === "3" && (await evaluate<string>(`${D}.querySelector('.mock-line code').textContent`)) === "GET /v1/n?q=3", "an edit of the description changes the answer, and keeps what was typed");
  await type(".mock-field input", "77");
  await sendIt();
  await waitFor(`${answer} === '422'`, "422");
  expect(/must be <= 5/.test(await evaluate<string>(`${D}.querySelector('.mock-issues').textContent`)), "says what breaks the contract");
  await shot("1-docs-422");
  await evaluate(`(() => { const s = ${D}.getElementById('mock-wants'); s.selectedIndex = s.options.length - 1; s.dispatchEvent(new Event('change')); })()`);
  await waitFor(`${answer} === '404'`, "the example that was asked for");
  expect(await evaluate<boolean>(`${D}.querySelector('[data-from=example]').getAttribute('aria-pressed') === 'true'`), "an example that is chosen by name is used");
  expect(await evaluate<boolean>(`${body}.includes('<img') && !${D}.querySelector('#mock-result img')`), "answers are shown as text");
  // Two APIs with the same operation
  await callWith("function (spec) { const files = new DataTransfer(); for (const name of ['one.yaml', 'two.yaml']) files.items.add(new File([spec], name)); const input = document.getElementById('file-input'); input.files = files.files; input.dispatchEvent(new Event('change')); }", spec);
  await waitFor(`${D}.querySelectorAll('.nav select option').length === 2`, "two APIs");
  await pick("GET /n");
  expect((await evaluate<string>(`${D}.getElementById('mock-wants').value`)) === "", "a new description starts without a chosen answer");
  await type(".mock-field input", "4");
  await evaluate("document.getElementById('mode-check').click()");
  await evaluate("[...document.querySelectorAll('#tree li, #tree li *')].find(e => e.textContent.includes('two.yaml')).click()");
  await waitFor("document.getElementById('editor-title').textContent === 'two.yaml'", "the other file");
  await cursor("204");
  await evaluate(`${toDocs}.click()`);
  await shows("POST /n");
  expect(await evaluate<boolean>("new URLSearchParams(location.search).get('api') === null && history.state.api === 'two'") && /two\.yaml$/.test(await evaluate<string>(`${D}.querySelector('.mock-cli code').textContent`)), "Open in Docs knows the API of the file", JSON.stringify(await evaluate("history.state")));
  await pick("GET /n");
  expect((await evaluate<string>(`${D}.querySelector('.mock-field input').value`)) !== "4", "each API has its own values");
  await sampleOf("petstore");
  await type("#text", "openapi: [");
  await waitFor(`${D}.querySelector('[role=alert]')`, "why there are no docs");
  // Well-made examples, also from there
  const title = `${D}.querySelector('h1')?.textContent`;
  for (const [name, heading] of [["trains", "Train tickets"], ["versions", "Coffee shop"], ["coffee", "Coffee shop"]]) {
    await evaluate(`${D}.querySelector('[data-example=${name}]').click()`);
    await waitFor(`${title} === '${heading}' && ${D}.querySelector('[data-example=${name}]').getAttribute('aria-pressed') === 'true' && ${D}.querySelector('.apis').hidden === ${name !== "versions"}`, heading as string); // two have the same title
    if (name === "versions") {
      const versions = await evaluate<string>(`[...${D}.querySelectorAll('.apis option')].map((o) => o.value).join()`);
      expect(versions === "v1,v2", "a sample with two versions", versions);
    }
  }
  expect(await evaluate<boolean>(`${D}.querySelector('.apis').hidden`), "nothing to choose with one description");
  await pick("POST /orders");
  expect((await evaluate<string>(answer)) === "201" && (await evaluate<string>("location.search")) === "?sample=coffee&view=docs&op=POST+/orders", "the docs have examples to play with", await evaluate<string>("location.search"));
  await shot("1-docs-coffee");
  // Back, to the other example and to files that are nowhere else
  await evaluate("history.go(-3)");
  await waitFor(`${title} === 'Train tickets' && location.search.startsWith('?sample=trains')`, "the example before");
  await evaluate("history.back()");
  await waitFor(`${D}.querySelector('[role=alert]') && document.getElementById('text').value === 'openapi: ['`, "the text before the examples");
  expect(true, "Back shows the description that was open");
  // The operation at the cursor, in a text that isn't checked yet, with the list left open on a phone
  await evaluate("document.getElementById('mode-check').click()");
  await sampleOf("petstore");
  await s("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await evaluate("document.getElementById('mode-docs').click()");
  await waitFor(`${title} === 'Pet Store'`, "the pet store");
  await evaluate(`${D}.querySelector('.menu button').click(); document.getElementById('mode-check').click()`);
  await callWith("function (text) { const t = document.getElementById('text'); t.value = t.value.replace('paths:\\n', text); t.dispatchEvent(new Event('input')); const at = t.value.indexOf('/new'); t.setSelectionRange(at, at); document.getElementById('to-docs').click(); }", "paths:\n  /new:\n    get:\n      summary: Just written\n      responses: { '204': { description: Done } }\n");
  await waitFor(`${title} === 'Just written'`, "the new operation");
  expect(await evaluate<boolean>(`getComputedStyle(${D}.querySelector('.page')).visibility === 'visible' && history.state.operation === 'GET /new' && location.search === ''`), "Open in Docs knows what was just written, and closes the list", await evaluate<string>("JSON.stringify([history.state, location.search])"));
  await s("Emulation.clearDeviceMetricsOverride");
  await evaluate("document.getElementById('mode-check').click()");
  await sampleOf("petstore");
  await waitFor(`${checked} && document.querySelectorAll('.issue').length > 0`, "the problems");
  const text = await evaluate<string>("document.getElementById('text').value");

  await s("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await evaluate("document.querySelector('.main').scrollTo(0, 0)");
  const phone = await evaluate<{ panes: number[][]; first: number[]; wide: string[] }>(`({
    panes: [...document.querySelectorAll('.main > .pane')].map(e => e.getBoundingClientRect()).map(r => [Math.round(r.top), Math.round(r.bottom)]),
    first: (e => [e.scrollHeight, e.clientHeight])(document.querySelector('.main > .pane')),
    wide: [...document.querySelectorAll('.topbar > *, .sample')].filter(e => e.getBoundingClientRect().right > innerWidth).map(e => e.textContent),
  })`);
  const apart = phone.panes.every(([top = 0], i) => i === 0 || top >= (phone.panes[i - 1]?.[1] ?? 0));
  expect(phone.panes.length === 3 && apart && phone.first[0] === phone.first[1] && phone.wide.length === 0, "shows everything below each other on a phone", JSON.stringify(phone));
  await shot("1-phone");
  const top = await evaluate<{ rows: number; rules: number }>("(() => { const seen = [...document.querySelectorAll('.topbar button, .topbar select')].map((e) => e.getBoundingClientRect()).filter((b) => b.width > 1); return { rows: new Set(seen.map((b) => Math.round((b.top + b.height / 2) / 12))).size, rules: document.getElementById('ruleset').getBoundingClientRect().width }; })()");
  expect(top.rows <= 2 && top.rules > 200, "on a phone, the header has two rows at most, and the rules can be read", JSON.stringify(top));
  const inView = "(() => { const m = document.querySelector('.main').getBoundingClientRect(), e = document.querySelector('.editor-pane').getBoundingClientRect(); return e.top >= m.top - 1 && e.bottom <= m.bottom + 1; })()";
  await evaluate("[...document.querySelectorAll('.issue')].at(-1).scrollIntoView()");
  const away = !(await evaluate<boolean>(inView));
  const header = await evaluate<number>("document.querySelector('.results .pane-h').getBoundingClientRect().top - document.querySelector('.main').getBoundingClientRect().top");
  expect(away && Math.abs(header) <= 1, "the results' header stays in view on a phone", JSON.stringify({ away, header }));
  await evaluate("[...document.querySelectorAll('.issue')].at(-1).click()");
  expect(await evaluate<boolean>(inView), "a tap on a problem shows the editor");
  await evaluate("[...document.querySelectorAll('.issue')].at(-1).scrollIntoView()");
  const covered = "(() => { const h = document.querySelector('.results .pane-h').getBoundingClientRect(); return [...document.querySelectorAll('.file-h')].map(e => e.getBoundingClientRect()).filter(r => r.bottom > h.top + 1 && r.top < h.bottom - 1).length; })()";
  expect((await evaluate<number>(covered)) === 0, "no file name is stuck under the results' header on a phone");
  await evaluate("(() => { const t = document.getElementById('text'); t.value = t.value.replaceAll('listPets', 'W'.repeat(90)); t.dispatchEvent(new Event('input')); })()");
  await waitFor(`${checked} && [...document.querySelectorAll('.issue')].some(e => e.textContent.includes('W'.repeat(90)))`, "a problem with a long name");
  const wide = await evaluate<number[]>("(e => [e.scrollWidth, e.clientWidth])(document.querySelector('.main'))");
  expect(wide[0] === wide[1], "a long name doesn't make the page wider than a phone", wide.join(" > "));
  await shot("1-phone-long");
  await evaluate(`(() => {
    const files = new DataTransfer();
    for (let i = 0; i < 300; i++) files.items.add(new File(["type: string\\n"], "schema-" + i + ".yaml"));
    const input = document.getElementById('file-input');
    input.files = files.files;
    input.dispatchEvent(new Event('change'));
  })()`);
  await waitFor("document.querySelectorAll('#tree li').length === 300", "300 files");
  const tall = await evaluate<number>("document.querySelector('.main > .pane').getBoundingClientRect().height");
  expect(tall < 1100, "many files don't push the editor away on a phone", String(tall));
  await evaluate("(() => { const li = document.querySelectorAll('#tree li')[200]; li.scrollIntoView(); li.click(); })()");
  await waitFor(`${inView} && document.getElementById('tree').scrollTop > 1000`, "the editor after a tap on a file, with the list where it was");
  expect(true, "a tap on a file shows the editor, and the list stays where it is");
  await evaluate("document.querySelector('[data-sample=petstore]').click()");
  await waitFor(`document.getElementById('editor-title').textContent === 'petstore-3.0.yaml' && ${checked} && document.querySelector('.issue')`, "the pet store sample after the phone");
  await s("Emulation.clearDeviceMetricsOverride");

  // 2. Spec compliance only.
  await evaluate("(() => { const s = document.getElementById('ruleset'); s.value = 'compliance'; s.dispatchEvent(new Event('change')); })()");
  await waitFor(`![...document.querySelectorAll('.rid')].some(e => e.textContent.startsWith('apiward/'))`, "recommended rules to go away");
  p = await page();
  expect(p.issues.length >= 3 && p.issues.every((i) => i.startsWith("oas3.0/")), "compliance-only shows only spec rules", p.issues.join("\n    "));
  await evaluate("(() => { const s = document.getElementById('ruleset'); s.value = 'recommended'; s.dispatchEvent(new Event('change')); })()");

  // 3. Editing re-checks: fix the duplicate operationId.
  await evaluate(`(() => { const t = document.getElementById('text'); t.value = t.value.replace('operationId: listPets\\n      responses', 'operationId: getPet\\n      responses'); t.dispatchEvent(new Event('input')); })()`);
  await waitFor(`![...document.querySelectorAll('.rid')].some(e => e.textContent === 'oas3.0/operation-id-unique')`, "the edit to clear the duplicate operationId");
  expect(true, "editing the spec re-checks it");

  // 4. Multi-file sample with a config and a custom rule.
  await evaluate("document.querySelector('[data-sample=orders]').click()");
  await waitFor(`document.getElementById('status').textContent.includes('.apiward.yaml')`, "the orders sample");
  p = await page();
  expect((await evaluate<string>(current)) === "orders", "marks the other sample instead", await evaluate<string>(current));
  expect(p.files.length === 5, "loads 5 files of the orders sample", p.files.join());
  expect(p.title === "Results · orders-v2", "takes the API from .apiward.yaml", p.title);
  expect(p.issues.some((i) => i.startsWith("acme/operation-tags")), "runs the config's custom rule", p.issues.join("\n    "));
  expect(p.issues.some((i) => i.startsWith("oas3.1/path-params-declared")), "follows $refs across files");
  await evaluate("document.querySelector('.issue').click()");
  expect((await evaluate<string>("document.getElementById('editor-title').textContent")) !== "", "clicking an issue opens its file");
  await shot("2-orders");

  // 5. OpenAPI 3.2 and GraphQL.
  await evaluate("document.querySelector('[data-sample=kong]').click()");
  await waitFor(`[...document.querySelectorAll('.rid')].some(e => e.textContent === 'kong/security-enforced')`, "the Kong sample");
  p = await page();
  expect(p.issues.some((i) => i.startsWith("kong/plugin-scope")), "checks the plugin file of the Kong sample", p.issues.join("\n    "));
  await evaluate("document.querySelector('[data-sample=agents]').click()");
  await waitFor(`[...document.querySelectorAll('.rid')].some(e => e.textContent === 'agents/operation-id-is-tool-name')`, "the sample for AI agents");
  p = await page();
  expect(["oas3.1/pattern-valid", "apiward/pattern-portable"].every((id) => p.issues.some((i) => i.startsWith(id))), "finds both patterns that agents can't use", p.issues.join("\n    "));
  await evaluate("document.querySelector('[data-sample=spectral]').click()");
  await waitFor(`[...document.querySelectorAll('.rid')].some(e => e.textContent === 'spectral/paths-kebab-case')`, "the Spectral sample");
  p = await page();
  expect(p.files.length === 2 && p.issues.some((i) => i.startsWith("spectral/must-have-owner")), "uses a Spectral ruleset as it is", p.issues.join("\n    "));
  await shot("2-spectral");
  await evaluate("document.querySelector('[data-sample=cinema]').click()");
  await waitFor(`[...document.querySelectorAll('.rid')].some(e => e.textContent.startsWith('oas3.2/'))`, "the 3.2 sample");
  p = await page();
  for (const rule of ["querystring-parameter-valid", "tag-parent-valid", "discriminator-default-mapping", "path-params-declared", "examples-valid"]) {
    expect(p.issues.some((i) => i.startsWith(`oas3.2/${rule}`)), `the 3.2 sample shows ${rule}`, p.issues.join("\n    "));
  }
  await shot("3-cinema");
  await evaluate("document.querySelector('[data-sample=swagger]').click()");
  await waitFor(`[...document.querySelectorAll('.rid')].some(e => e.textContent.startsWith('swagger2/'))`, "the Swagger 2.0 sample");
  const before = await evaluate<string>("document.getElementById('text').value");
  await waitFor(`${checked} && !document.getElementById('upgrade').hidden && document.getElementById('upgrade-to').value === '3.1'`, "the Upgrade button");
  await evaluate("document.getElementById('upgrade-go').click()");
  await waitFor(`document.getElementById('text').value.includes('openapi: "3.1.0"') && ${checked} && [...document.querySelectorAll('.rid')].some(e => e.textContent.startsWith('oas3.1/'))`, "the upgrade");
  const told = await evaluate<string>("document.getElementById('upgraded').textContent");
  expect(/Upgraded from 2\.0 to 3\.1\.0/.test(told) && /Nothing changes for clients/.test(told), "upgrades Swagger 2.0 to OpenAPI 3.1", told);
  await shot("3-upgraded");
  await evaluate("[...document.querySelectorAll('#upgraded button')].find(b => b.textContent === 'Undo').click()");
  await waitFor(`document.getElementById('text').value === ${JSON.stringify(before)} && document.getElementById('upgraded').hidden && ${checked}`, "undoing the upgrade");
  expect(true, "an upgrade can be undone");
  await evaluate("document.querySelector('[data-sample=graphql]').click()");
  await waitFor("document.getElementById('upgrade').hidden", "no upgrade for GraphQL");
  await waitFor(`[...document.querySelectorAll('.rid')].some(e => e.textContent.startsWith('graphql/'))`, "the GraphQL sample");
  p = await page();
  expect(p.issues.some((i) => i.startsWith("graphql/known-types")), "checks a GraphQL schema", p.issues.join("\n    "));
  expect(p.issues.some((i) => i.startsWith("graphql/default-values-valid")), "type-checks GraphQL default values", p.issues.join("\n    "));
  await evaluate("[...document.querySelectorAll('.fixes button')].find(b => b.textContent.includes('String')).click()");
  await waitFor(`${checked} && document.getElementById('text').value.includes('note: String') && !document.getElementById('problems').textContent.includes('Strng')`, "the GraphQL fix");
  expect(true, "a Fix button fixes a GraphQL schema");

  // 6. The rules box.
  await evaluate("document.querySelector('[data-sample=petstore]').click()");
  await waitFor(`document.getElementById('editor-title').textContent === 'petstore-3.0.yaml' && ${checked}`, "the pet store sample again");
  await evaluate("(() => { const d = document.getElementById('try'); d.open = true; d.dispatchEvent(new Event('toggle')); })()");
  await waitFor(`[...document.querySelectorAll('.rid')].some(e => e.textContent === 'my/operation-description') || document.getElementById('rule-errors').textContent !== ''`, "the example rule");
  p = await page();
  const ruleErrors = await evaluate<string>("document.getElementById('rule-errors').textContent");
  expect(ruleErrors === "", "the example rule compiles", ruleErrors);
  await evaluate(`(() => { const r = document.getElementById('rules'); r.value = 'rules:\\n  my/x:\\n    given: $.paths[\\n    then: { function: truthy }\\n'; r.dispatchEvent(new Event('input')); })()`);
  await waitFor("document.getElementById('rule-errors').textContent !== ''", "a rule error");
  expect(/JSONPath/.test(await evaluate<string>("document.getElementById('rule-errors').textContent")), "a broken rule shows a plain-language error");
  await shot("3-rules");

  // 7. Share link round trip.
  const link = await evaluate<string>(`(async () => {
    const files = { "api.yaml": "openapi: 3.1.0\\ninfo: { title: shared, version: '1' }\\npaths: {}\\n" };
    const bytes = new TextEncoder().encode(JSON.stringify({ v: 1, files, rules: "", ruleset: "compliance", selected: "api.yaml" }));
    const packed = new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'))).arrayBuffer());
    let bin = ''; for (const b of packed) bin += String.fromCharCode(b);
    return location.origin + location.pathname + '#s=' + btoa(bin).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
  })()`);
  await s("Page.navigate", { url: link });
  await waitFor(`document.getElementById('editor-title').textContent === 'api.yaml' && ${checked}`, "the shared link");
  p = await page();
  expect(p.files.join() === "api.yaml" && (await evaluate<string>("document.getElementById('ruleset').value")) === "compliance", "share links restore files and settings", p.files.join());
  expect((await evaluate<string>(current)) === "", "marks no sample for files of your own", await evaluate<string>(current));

  // Breaking changes: the sample, an edit, and a share link with both versions.
  const cards = "[...document.querySelectorAll('.issue .rid')].map(e => e.textContent)";
  const tab = "document.getElementById('tab-changes').textContent";
  await s("Page.navigate", { url: `${origin}/?b` });
  await waitFor(checked, "the start page");
  await evaluate("document.getElementById('mode-compare').click()");
  expect(await evaluate<boolean>("document.getElementById('check-panel').hidden && document.getElementById('old-keep').textContent.includes('petstore-3.0.yaml') && /Choose the old version/.test(document.getElementById('issues').textContent)"), "comparing starts by asking for the old version");
  await shot("6-compare");
  await evaluate("document.querySelector('[data-sample=changes]').click()");
  await waitFor(`${tab} === 'Breaking changes (4)' && ${cards}.length === 5`, "the breaking changes sample");
  expect((await evaluate<string[]>(cards)).includes("operation-removed"), "shows the breaking changes of the sample");
  expect((await evaluate<number>("document.querySelectorAll('.ln.brk').length")) > 0, "marks them in the editor", await evaluate<string>(`(() => {
    const t = document.getElementById('text');
    return JSON.stringify({ chrome: navigator.userAgent, window: [innerWidth, innerHeight], text: [t.clientHeight, t.scrollTop, t.value.length], boxes: [...document.querySelectorAll(".app, .topbar, .main, .pane, .editor, .code, .statusbar")].map(e => e.className + " " + [e.getBoundingClientRect().top, e.getBoundingClientRect().height].map(Math.round)), lines: [...document.querySelectorAll('.ln')].map(e => e.textContent + e.className.slice(2)).join(), selected: document.querySelector('#tree .sel')?.title, editor: document.getElementById('editor-title').textContent, at: [...document.querySelectorAll('.issue .loc')].map(e => e.title + e.textContent) });
  })()`));
  await evaluate("[...document.querySelectorAll('.issue')].find(e => e.textContent.includes('type-changed')).click()");
  expect((await evaluate<string>("(() => { const t = document.getElementById('text'); return t.value.slice(t.selectionStart).split('\\n')[0]; })()")).startsWith("price:"), "clicking one goes to it");
  const heading = await evaluate<number[]>("(() => { const h = document.querySelector('.results .pane-h'); const box = h.getBoundingClientRect(); const inside = [...h.children].map(e => e.getBoundingClientRect()); return [box.top, Math.min(...inside.map(r => r.top)), Math.max(...inside.map(r => r.bottom)), box.bottom].map(Math.round); })()");
  expect(heading[1]! - heading[0]! >= 6 && heading[3]! - heading[2]! >= 6, "a heading with two lines keeps its space", JSON.stringify(heading));
  await shot("6-changes");
  await docsImage("playground");
  await s("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] });
  await shot("6-changes-dark");
  await s("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
  await evaluate("(() => { const b = document.querySelector('[data-cls=safe]'); b.click(); })()");
  expect((await evaluate<string[]>(cards)).length === 6, "safe changes can be shown");
  await evaluate("(() => { navigator.clipboard.writeText = async (t) => { window.copied = t; }; document.getElementById('share').click(); })()");
  await waitFor("window.copied", "the share link");
  const shared = await evaluate<string>("window.copied");
  await evaluate("document.getElementById('tab-problems').click()");
  expect((await evaluate<string[]>(cards)).every((c) => c.includes("/")), "the other tab has the problems");
  await evaluate("document.getElementById('mode-check').click()");
  expect(await evaluate<boolean>("document.getElementById('tab-changes').hidden && document.getElementById('tab-problems').getAttribute('aria-selected') === 'true'"), "checking hides the comparison");
  await evaluate("document.getElementById('mode-compare').click()");
  await waitFor(`${tab} === 'Breaking changes (4)'`, "the comparison to come back");
  await s("Page.navigate", { url: `${origin}/?sample=changes` });
  await waitFor(`${tab} === 'Breaking changes (4)'`, "a link to the example");
  expect(true, "a link can open the example");
  await s("Page.navigate", { url: "about:blank" });
  await s("Page.navigate", { url: shared });
  await waitFor(`${tab} === 'Breaking changes (4)'`, "the shared comparison");
  expect(true, "a share link has both versions");

  // Keep the loaded files, then edit them. Fix buttons, and undo.
  await evaluate("document.querySelector('[data-sample=petstore]').click()");
  await waitFor(`document.getElementById('tab-changes').hidden && ${checked} && document.querySelector('.fixes button')`, "a Fix button");
  await evaluate("document.getElementById('mode-compare').click(); document.getElementById('old-change').click(); document.getElementById('old-keep').click()");
  await waitFor(`document.getElementById('issues').textContent.includes('Nothing changed')`, "no changes yet");
  const original = await evaluate<string>("document.getElementById('text').value");
  await evaluate("(() => { const t = document.getElementById('text'); t.value = t.value.replace(/operationId: listPets/, 'deprecated: true\\n      operationId: listPets').replace(\"'200'\", \"'203'\").replace('\"200\"', '\"203\"'); t.dispatchEvent(new Event('input')); })()");
  await waitFor(`/\\([1-9]/.test(${tab})`, "an edit that breaks clients");
  expect(true, "an edit to the kept files shows what it breaks");
  await callWith("function (text) { const t = document.getElementById('text'); t.value = text; t.dispatchEvent(new Event('input')); document.getElementById('mode-check').click(); }", original);
  const fixes = "document.querySelectorAll('.fixes button').length";
  await waitFor(`${checked} && ${fixes} > 0 && document.getElementById('tab-changes').hidden`, "the Fix buttons again");
  await new Promise((r) => setTimeout(r, 600));
  const count = await evaluate<number>(fixes);
  await shot("7-fixes");
  await evaluate("document.querySelector('.fixes button').click()");
  await waitFor(`document.getElementById('text').value !== ${JSON.stringify(original)} && ${checked} && ${fixes} < ${count}`, "the fix");
  expect(true, "a Fix button fixes the problem");
  await evaluate("document.execCommand('undo')");
  expect((await evaluate<string>("document.getElementById('text').value")) === original, "undo takes the fix back");
  await waitFor(`${checked} && ${fixes} === ${count}`, "the problems to come back");
  expect(await evaluate<boolean>("[...document.querySelectorAll('.issue:not(.suppressed)')].every(e => e.querySelector('.fixes button') || /How to fix:/.test(e.textContent))"), "every problem has a Fix button or says how to fix it");
  await new Promise((r) => setTimeout(r, 400));
  await evaluate("document.getElementById('fix-all').click()");
  await waitFor(`/Fixed [0-9]+ problems/.test(document.getElementById('fixed').textContent) && ${checked} && document.getElementById('fix-all').hidden`, "Fix all");
  await shot("8-fixed-all");
  await evaluate("document.querySelector('#fixed button').click()");
  await waitFor(`document.getElementById('text').value === ${JSON.stringify(original)} && document.getElementById('fixed').hidden`, "undo");
  expect(true, "Fix all fixes them, and can be undone");

  // 8. Optional: a real spec by URL (needs the network, so not in CI).
  if (process.argv.includes("--online")) {
    const url = "https://raw.githubusercontent.com/OAI/learn.openapis.org/main/examples/v3.0/petstore-expanded.yaml";
    await s("Page.navigate", { url: `${origin}/?url=${encodeURIComponent(url)}` });
    await waitFor(checked, "the URL spec", 30_000);
    p = await page();
    expect(p.files.includes(url) && p.title === "Results · petstore-expanded" && p.issues.length > 0, "opens a real spec by URL (OAI petstore-expanded)", `${p.title} ${p.files.join()} ${p.issues.length}`);
    await shot("4-url");
  }

  // 9. Optional: time a large spec by URL (e.g. GitHub's REST API description).
  const big = arg("--big");
  if (big !== undefined) {
    const t0 = Date.now();
    await s("Page.navigate", { url: `${origin}/?url=${encodeURIComponent(big)}` });
    await waitFor(checked, "the large spec", 120_000);
    const status = await evaluate<string>("document.getElementById('status').textContent");
    const counts = await evaluate<string>("document.getElementById('counts').textContent");
    expect(true, `large spec: ${status} (${counts}); ${((Date.now() - t0) / 1000).toFixed(1)} s including download`);
    await shot("5-big");
  }

  expect(unreadable.size === 0, "all text has enough contrast, and all controls have a name", [...unreadable].slice(0, 12).join("\n      "));
  expect(errors.length === 0, "no errors in the browser console", errors.join("\n    "));

  // 10. A page that can't load the engine must say so, not look as if there were no problems.
  if (arg("--url") === undefined) {
    broken = true;
    await s("Network.enable");
    await s("Network.setCacheDisabled", { cacheDisabled: true });
    await s("Page.navigate", { url: `${origin}/?broken` });
    await waitFor("/could not start/.test(document.getElementById('problems').textContent)", "the message");
    await shot("9-broken");
    broken = false;
    await evaluate("document.querySelector('#problems button').click()");
    await waitFor(`${checked} && document.querySelectorAll('.issue').length > 0`, "the page to work again");
    expect(true, "says when the engine can't load, and Reload helps");
  }
} catch (err) {
  expect(false, "smoke test ran to the end", String(err));
} finally {
  server.close();
  await close();
}
process.exit(failures > 0 ? 1 : 0);
