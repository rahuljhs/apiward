/**
 * How fast the documentation is in a browser, with very large descriptions:
 * on this computer, and with its processor made slower, as on a phone. Exit
 * code 1 if a budget is exceeded.
 *
 *   npm run bench:fetch && npm run bench:ui [-- --chrome <path>]
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildDocs } from "../scripts/build-docs.ts";
import { inFolder, openChrome, serve } from "../scripts/chrome.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SPECS = join(ROOT, "bench", "specs");
const OUT = join(ROOT, "build", "docs");

/** In milliseconds. What people notice: 100 ms feels immediate, and a frame has 16. */
const BUDGET = {
  fast: { ready: 1000, open: 100, find: 50 },
  slow: { ready: 3000, open: 200, find: 100 },
};
const MOST_NODES = 6000;
const MOST_KB = 170;

interface Measured {
  readonly operations: number;
  readonly ready: number;
  readonly open: readonly number[];
  readonly find: readonly number[];
  readonly nodes: number;
}

/** Runs in the page. Reading a size makes the browser do its layout, so that it counts. */
const MEASURE = `(async () => {
  const docs = document.querySelector("apiward-docs");
  const start = performance.now();
  const { detail } = await new Promise((done, fail) => {
    docs.addEventListener("apiward-ready", done, { once: true });
    docs.addEventListener("apiward-error", (e) => fail(new Error(e.detail.message)), { once: true });
    docs.src = docs.dataset.src;
  });
  const root = docs.shadowRoot;
  const drawn = () => root.querySelector(".page").getBoundingClientRect().height + root.querySelector(".nav").scrollHeight + root.querySelector(".article").scrollHeight;
  drawn();
  const ready = performance.now() - start;
  const rest = () => new Promise((r) => setTimeout(r, 5));
  const open = [];
  let nodes = root.querySelectorAll("*").length;
  const names = detail.operations;
  for (let i = 0; i < 40; i++) {
    const name = names[Math.floor((i * names.length) / 40)];
    await rest();
    const t = performance.now();
    await docs.view.open(name);
    drawn();
    open.push(performance.now() - t);
    // Fast only counts if it is all there
    const address = root.querySelector(".address")?.textContent.replace("deprecated", "");
    if (address !== name.replace(" ", "")) throw new Error("not opened: " + name + ", but " + address);
    if (!root.querySelector(".aside").hidden && root.querySelector(".mock-line") === null) throw new Error("no answer: " + name);
    nodes = Math.max(nodes, root.querySelectorAll("*").length);
  }
  const find = [];
  const box = root.querySelector("input[type=search]");
  for (const word of ["repos", "list", "zzz"]) for (let i = 1; i <= word.length; i++) {
    await rest();
    const t = performance.now();
    box.value = word.slice(0, i);
    box.dispatchEvent(new Event("input"));
    drawn();
    find.push(performance.now() - t);
  }
  return { operations: names.length, ready, open, find, nodes };
})()`;

const at = (list: readonly number[], part: number) => [...list].sort((a, b) => a - b)[Math.min(list.length - 1, Math.floor(list.length * part))] as number;

const { packed } = buildDocs(OUT);
const kb = Math.round(packed / 1024);
const { origin, server } = await serve((path) =>
  path.startsWith("/page-") ? { type: "text/html", text: `<!doctype html><meta name="viewport" content="width=device-width"><body style="margin:0"><apiward-docs data-src="/${path.slice(6)}.json"></apiward-docs><script type="module" src="/apiward-docs.js"></script>` } : (inFolder(OUT, path) ?? inFolder(SPECS, path)),
);
const chrome = await openChrome(process.argv.includes("--chrome") ? process.argv[process.argv.indexOf("--chrome") + 1] : undefined);
let over = kb > MOST_KB;
const say = (value: number, budget: number) => {
  if (value > budget) over = true;
  return `${Math.round(value)} ms${value > budget ? ` ✖ (budget ${budget})` : ""}`;
};
try {
  process.stdout.write(`Script: ${kb} kB compressed (budget ${MOST_KB})\n\n| description | operations | processor | shown after | open an operation (median, 95%) | find, for each letter (95%) | elements |\n|---|---:|---|---:|---:|---:|---:|\n`);
  for (const name of ["stripe", "github"]) {
    if (!existsSync(join(SPECS, `${name}.json`))) throw new Error(`missing ${name}.json; run "npm run bench:fetch" first`);
    for (const speed of ["fast", "slow"] as const) {
      await chrome.page("Emulation.setDeviceMetricsOverride", speed === "fast" ? { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false } : { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
      await chrome.page("Emulation.setCPUThrottlingRate", { rate: speed === "fast" ? 1 : 4 });
      await chrome.page("Page.navigate", { url: `${origin}/page-${name}` });
      for (let i = 0; i < 200 && !(await chrome.evaluate<boolean>("customElements.get('apiward-docs') !== undefined")); i++) await new Promise((r) => setTimeout(r, 50));
      const m = await chrome.evaluate<Measured>(MEASURE);
      const b = BUDGET[speed];
      if (m.nodes > MOST_NODES) over = true;
      process.stdout.write(`| ${name} | ${m.operations} | ${speed === "fast" ? "this one" : "4 times slower, phone size"} | ${say(m.ready, b.ready)} | ${Math.round(at(m.open, 0.5))} ms, ${say(at(m.open, 0.95), b.open)} | ${say(at(m.find, 0.95), b.find)} | ${m.nodes}${m.nodes > MOST_NODES ? ` ✖ (budget ${MOST_NODES})` : ""} |\n`);
    }
  }
} finally {
  server.close();
  await chrome.close();
}
if (over) process.stdout.write("\n✖ A budget is exceeded\n");
process.exit(over ? 1 : 0);
