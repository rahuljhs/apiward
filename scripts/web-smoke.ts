#!/usr/bin/env node
/**
 * Browser smoke test for the playground: serves build/site, opens it in
 * headless Chrome over the DevTools protocol (Node's built-in WebSocket, no
 * dependencies), and checks that every sample is checked in the worker and
 * the expected findings appear on the page.
 *
 *   node scripts/build-web.ts && node scripts/web-smoke.ts [--chrome <path>] [--screenshot <dir>] [--docs-images]
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const SITE = fileURLToPath(new URL("../build/site/", import.meta.url));
const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
};
const CHROME =
  arg("--chrome") ??
  process.env["CHROME_PATH"] ??
  ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium"].find((p) => existsSync(p));
const SHOTS = arg("--screenshot");
/** Also take the screenshots of the documentation. */
const DOCS_IMAGES = process.argv.includes("--docs-images");
if (arg("--url") === undefined && !existsSync(join(SITE, "index.html"))) throw new Error("build/site is missing: run node scripts/build-web.ts");
if (CHROME === undefined) throw new Error("no Chrome found: pass --chrome <path> or set CHROME_PATH");

// ---- static server ----
const TYPES: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".yaml": "text/yaml", ".graphql": "text/plain" };
let broken = false; // leave out a file of the engine
const server = createServer((req, res) => {
  const path = normalize(decodeURIComponent((req.url ?? "/").split(/[?#]/)[0] ?? "/")).replace(/^(\.\.[/\\])+/, "");
  let file = join(SITE, path);
  if (existsSync(file) && statSync(file).isDirectory()) file = join(file, "index.html");
  if (!file.startsWith(SITE) || !existsSync(file) || (broken && path.endsWith("/engine/src/index.js"))) {
    res.writeHead(404).end();
    return;
  }
  res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" }).end(readFileSync(file));
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const port = (server.address() as { port: number }).port;
const origin = (arg("--url") ?? `http://127.0.0.1:${port}`).replace(/\/$/, "");

// ---- Chrome over CDP ----
const profile = mkdtempSync(join(tmpdir(), "apiward-chrome-"));
const chrome = spawn(CHROME, ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", `--user-data-dir=${profile}`, "--remote-debugging-port=0", "--window-size=1440,900", "about:blank"], {
  stdio: ["ignore", "ignore", "pipe"],
});
const wsUrl = await new Promise<string>((resolve, reject) => {
  let buf = "";
  chrome.stderr.on("data", (d: Buffer) => {
    buf += d.toString();
    const m = /DevTools listening on (ws:\/\/\S+)/.exec(buf);
    if (m?.[1]) resolve(m[1]);
  });
  chrome.on("exit", (code) => reject(new Error(`Chrome exited (${code}): ${buf.slice(-500)}`)));
  setTimeout(() => reject(new Error("Chrome didn't start")), 20_000);
});

const ws = new WebSocket(wsUrl);
await new Promise((r) => ws.addEventListener("open", r, { once: true }));
let seq = 0;
const waiting = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
const errors: string[] = [];
ws.addEventListener("message", (e) => {
  const msg = JSON.parse(String(e.data)) as { id?: number; result?: unknown; error?: { message: string }; method?: string; params?: Record<string, unknown> };
  if (msg.id !== undefined) {
    const w = waiting.get(msg.id);
    waiting.delete(msg.id);
    if (msg.error) w?.reject(new Error(msg.error.message));
    else w?.resolve(msg.result);
  } else if (msg.method === "Runtime.exceptionThrown") {
    const d = msg.params?.["exceptionDetails"] as { exception?: { description?: string }; text?: string };
    errors.push(d.exception?.description ?? d.text ?? "exception");
  } else if (msg.method === "Runtime.consoleAPICalled" && msg.params?.["type"] === "error") {
    errors.push(JSON.stringify((msg.params["args"] as { value?: unknown; description?: string }[]).map((a) => a.value ?? a.description)));
  } else if (msg.method === "Log.entryAdded") {
    const entry = msg.params?.["entry"] as { level: string; text: string; url?: string };
    if (entry.level === "error") errors.push(`${entry.text} ${entry.url ?? ""}`);
  }
});
const send = <T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}, sessionId?: string) =>
  new Promise<T>((resolve, reject) => {
    const id = ++seq;
    waiting.set(id, { resolve: resolve as (v: unknown) => void, reject });
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });

const { targetId } = await send<{ targetId: string }>("Target.createTarget", { url: "about:blank" });
const { sessionId } = await send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
const s = <T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}) => send<T>(method, params, sessionId);
await s("Runtime.enable");
await s("Log.enable");
await s("Page.enable");

const evaluate = async <T>(expression: string): Promise<T> => {
  const r = await s<{ result: { value: T }; exceptionDetails?: { text: string } }>("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(`${expression}: ${r.exceptionDetails.text}`);
  return r.result.value;
};
/** Calls a function in the page with a value, passed as data rather than written into code. */
const callWith = async (fn: string, value: unknown): Promise<void> => {
  const doc = await s<{ result: { objectId: string } }>("Runtime.evaluate", { expression: "document" });
  const r = await s<{ exceptionDetails?: { text: string } }>("Runtime.callFunctionOn", { functionDeclaration: fn, objectId: doc.result.objectId, arguments: [{ value }], awaitPromise: true });
  if (r.exceptionDetails) throw new Error(`${fn}: ${r.exceptionDetails.text}`);
};
const waitFor = async (expression: string, what: string, ms = 20_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const r = await s<{ result: { value: unknown }; exceptionDetails?: unknown }>("Runtime.evaluate", { expression, returnByValue: true });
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
const shot = async (name: string) => {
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
  for (const value of ["dark", "light"]) {
    await s("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value }] });
    const look = await evaluate<{ background: string; columns: number; editor: number }>("({ background: getComputedStyle(document.body).backgroundColor, columns: getComputedStyle(document.querySelector('.main')).gridTemplateColumns.split(' ').length, editor: document.getElementById('text').clientHeight })");
    expect(look.columns === 3 && look.editor > 300 && look.background === (value === "dark" ? "rgb(20, 21, 24)" : "rgb(247, 247, 248)"), `looks right in ${value} mode`, JSON.stringify(look));
    await shot(`1-${value}`);
  }

  // The Mock tab
  const sampleOf = async (name: string) => {
    await evaluate(`document.getElementById('status').textContent = ''`);
    await evaluate(`document.querySelector('[data-sample=${name}]').click()`);
    await waitFor(checked, name);
  };
  const answer = "document.querySelector('#mock-result .badge')?.textContent";
  const pick = async (label: string) => {
    await callWith("function (label) { window.picked = label; const s = document.getElementById('mock-operation'); s.value = [...s.options].find(o => o.textContent.startsWith(label)).value; s.dispatchEvent(new Event('change')); }", label);
    await waitFor("document.querySelector('.mock-fields').dataset.of === window.picked", label);
  };
  const type = (selector: string, value: string) => callWith("function ([selector, value]) { const e = document.querySelector(selector); e.value = value; e.dispatchEvent(new Event('input')); }", [selector, value]);
  const sendIt = () => evaluate("document.getElementById('mock-send').click()");
  await sampleOf("graphql");
  expect(await evaluate<boolean>("document.getElementById('tabs').hidden"), "no Mock tab for GraphQL");
  await sampleOf("petstore");
  await evaluate("document.getElementById('tab-mock').click()");
  await waitFor("document.querySelectorAll('#mock-operation option').length > 1 && document.querySelector('.mock-fields').dataset.of", "the operations");
  await sendIt();
  await waitFor(`${answer} === '200'`, "an answer");
  expect(true, "the Mock tab answers a request as it is filled in");
  await shot("1-mock");
  const button = (label: string) => callWith("function (label) { [...document.querySelectorAll('#mock-result button')].find(b => b.textContent.startsWith(label)).click(); }", label);
  const shownBody = () => evaluate<string>("document.querySelector('.mock-answer').textContent");
  const firstBody = await shownBody();
  await callWith("function (body) { window.before = body; }", firstBody);
  await button("New data");
  await waitFor("document.querySelector('.mock-answer')?.textContent !== window.before", "other data");
  expect(/"name"/.test(await shownBody()), "New data gives other data that fits");
  const operations = await evaluate<string[]>("[...document.querySelectorAll('#mock-operation option')].map(o => o.textContent)");
  const withPath = operations.find((o) => o.startsWith("GET") && o.includes("{")) as string;
  await pick(withPath);
  await sendIt();
  await waitFor(`${answer} === '500'`, "the mistake in the sample");
  expect(/leads nowhere/.test(await evaluate<string>("document.getElementById('mock-result').textContent")), "says what is wrong with the description");
  await shot("1-mock-mistake");
  await button("Show line 36");
  expect(await evaluate<boolean>("!document.getElementById('hl').hidden"), "shows the mistake in the editor");
  await button("Fix: ");
  await waitFor(`${answer} === '200'`, "the answer after the fix");
  expect(true, "a fix in the Mock tab gives an answer at once");
  await type(".mock-field input[data-key^=path]", "");
  await sendIt();
  await waitFor(`${answer} === '404'`, "404 without the value in the path");
  expect(true, "an empty value in the path gives 404");
  const text = await evaluate<string>("document.getElementById('text').value");
  await sampleOf("petstore");
  await waitFor("document.querySelector('.mock-fields').dataset.of && document.getElementById('mock-result').textContent === ''", "a new start");
  expect(await evaluate<boolean>("document.getElementById('tab-mock').getAttribute('aria-selected') === 'true'"), "the Mock tab stays when something else is loaded");
  // From an example to made-up data, and back
  await sampleOf("orders");
  await waitFor("document.querySelector('.mock-fields').dataset.of === 'GET /orders'", "the orders");
  await sendIt();
  await waitFor("document.querySelector('.mock-answer')?.textContent.includes('MUG-RED')", "the example");
  await shot("1-mock-example");
  await docsImage("mock");
  await button("Make up data");
  await waitFor("document.querySelector('.mock-answer') && !document.querySelector('.mock-answer').textContent.includes('MUG-RED')", "made-up data");
  await button("Use the example");
  await waitFor("document.querySelector('.mock-answer')?.textContent.includes('MUG-RED')", "the example again");
  expect(true, "changes between the example and made-up data");
  // What was chosen for one operation isn't for the one that takes its place
  await button("Make up data");
  await waitFor("[...document.querySelectorAll('#mock-result button')].some(b => b.textContent === 'Use the example')", "made-up data");
  const two = (first: string) => `openapi: 3.1.0
info: { title: A, version: "1" }
paths:
  /b: { get: { responses: { "200": { description: OK, content: { application/json: { schema: { type: string }, example: Rex } } } } } }
  ${first}: { get: { responses: { "200": { description: OK, content: { application/json: { schema: { type: string } } } } } } }
`;
  await sampleOf("petstore");
  await type("#text", two("/a"));
  await waitFor("document.querySelectorAll('#mock-operation option').length === 2 && document.querySelector('.mock-fields').dataset.of === 'GET /b'", "two operations");
  await pick("GET /a");
  await sendIt();
  await waitFor("document.querySelector('.mock-answer')", "made-up text");
  await button("New data");
  await type("#text", two("/c"));
  await waitFor("document.querySelector('.mock-fields').dataset.of === 'GET /b' && document.getElementById('mock-result').textContent === ''", "the other operation");
  await sendIt();
  await waitFor("document.querySelector('.mock-answer')", "its answer");
  expect(/Rex/.test(await shownBody()), "an operation that takes the place of another starts with its example");
  await sampleOf("petstore");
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
`;
  await type("#text", spec);
  await waitFor("document.querySelector('.mock-fields').dataset.of === 'GET /n'", "the edited description");
  await type(".mock-field input", "3");
  await sendIt();
  await waitFor("document.querySelector('.mock-answer')?.textContent.includes('before')", "the example");
  expect(await evaluate<boolean>("document.querySelectorAll('.mock-from button').length === 0"), "no button for made-up data without a schema to make it from");
  await type("#text", spec.replace("before", "after"));
  await waitFor("document.querySelector('.mock-answer')?.textContent.includes('after')", "the new example");
  expect((await evaluate<string>("document.querySelector('.mock-field input').value")) === "3" && (await evaluate<string>("document.querySelector('.mock-line code').textContent")) === "GET /v1/n?q=3", "an edit of the description changes the answer, and keeps what was typed");
  await type(".mock-field input", "77");
  await sendIt();
  await waitFor(`${answer} === '422'`, "422");
  expect(/must be <= 5/.test(await evaluate<string>("document.querySelector('.mock-issues').textContent")), "says what breaks the contract");
  await shot("1-mock-422");
  await evaluate("(() => { const s = document.getElementById('mock-wants'); s.selectedIndex = s.options.length - 1; s.dispatchEvent(new Event('change')); })()");
  await waitFor(`${answer} === '404'`, "the example that was asked for");
  expect(await evaluate<boolean>("document.querySelector('.mock-answer').textContent.includes('<img') && !document.querySelector('#mock-result img')"), "answers are shown as text");
  await evaluate("document.querySelector('#gutter-lines .warn, #gutter-lines .info').click()");
  expect(await evaluate<boolean>("document.getElementById('tab-problems').getAttribute('aria-selected') === 'true' && !document.getElementById('issues').hidden"), "a marked line shows its problem, also from the Mock tab");
  await evaluate("document.getElementById('tab-mock').click()");
  // Two APIs with the same operation
  await callWith("function (spec) { const files = new DataTransfer(); for (const name of ['one.yaml', 'two.yaml']) files.items.add(new File([spec], name)); const input = document.getElementById('file-input'); input.files = files.files; input.dispatchEvent(new Event('change')); }", spec);
  await waitFor("document.querySelectorAll('#mock-operation optgroup').length === 2 && document.querySelector('.mock-fields').dataset.api === 'one'", "two APIs");
  expect((await evaluate<string>("document.getElementById('mock-wants').value")) === "", "a new description starts without a chosen answer");
  await type(".mock-field input", "4");
  await evaluate("(() => { const s = document.getElementById('mock-operation'); s.selectedIndex = 1; s.dispatchEvent(new Event('change')); })()");
  await waitFor("document.querySelector('.mock-fields').dataset.api === 'two'", "the other API");
  expect((await evaluate<string>("document.querySelector('.mock-field input').value")) !== "4" && /two\.yaml$/.test(await evaluate<string>("document.querySelector('.mock-cli code').textContent")), "each API has its own values and command");
  await sampleOf("petstore");
  await waitFor("document.querySelectorAll('#mock-operation option').length > 1 && document.querySelector('.mock-fields').dataset.of", "the pet store again");
  await type("#text", "openapi: [");
  await waitFor("!document.querySelector('#mock .problem').hidden || document.getElementById('mock').hidden", "why there is no mock");
  await type("#text", text);
  await evaluate("document.getElementById('tab-problems').click()");
  await waitFor(`${checked} && document.querySelectorAll('.issue').length > 0`, "the problems");

  await s("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await waitFor("!document.getElementById('tab-mock').hidden", "the tabs");
  await evaluate("document.getElementById('tab-mock').click()");
  await waitFor("document.querySelector('.mock-fields').dataset.of && document.querySelectorAll('#mock-operation option').length > 1", "the operations");
  await sendIt();
  await waitFor(answer, "an answer on a phone");
  await evaluate("document.querySelector('#mock').scrollIntoView()");
  const mockWide = await evaluate<string[]>("[...document.querySelectorAll('#mock *')].filter(e => e.getBoundingClientRect().right > innerWidth + 1 && !e.closest('select')).map(e => e.tagName + '.' + e.className)");
  expect(mockWide.length === 0, "the Mock tab fits on a phone", mockWide.join());
  const past = await evaluate<number>("document.scrollingElement.scrollTop");
  expect(past === 0, "the page doesn't scroll past its footer on a phone", String(past));
  await shot("1-mock-phone");
  await evaluate("document.getElementById('tab-problems').click()");
  await evaluate("document.querySelector('.main').scrollTo(0, 0)");
  const phone = await evaluate<{ panes: number[][]; first: number[]; wide: string[] }>(`({
    panes: [...document.querySelectorAll('.main > .pane')].map(e => e.getBoundingClientRect()).map(r => [Math.round(r.top), Math.round(r.bottom)]),
    first: (e => [e.scrollHeight, e.clientHeight])(document.querySelector('.main > .pane')),
    wide: [...document.querySelectorAll('.topbar > *, .sample')].filter(e => e.getBoundingClientRect().right > innerWidth).map(e => e.textContent),
  })`);
  const apart = phone.panes.every(([top = 0], i) => i === 0 || top >= (phone.panes[i - 1]?.[1] ?? 0));
  expect(phone.panes.length === 3 && apart && phone.first[0] === phone.first[1] && phone.wide.length === 0, "shows everything below each other on a phone", JSON.stringify(phone));
  await shot("1-phone");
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
  expect((await evaluate<boolean>(inView)) && (await evaluate<number>("document.getElementById('tree').scrollTop")) > 1000, "a tap on a file shows the editor, and the list stays where it is");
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
  ws.close();
  chrome.kill();
  server.close();
  await new Promise((r) => setTimeout(r, 300));
  rmSync(profile, { recursive: true, force: true });
}
process.exit(failures > 0 ? 1 : 0);
