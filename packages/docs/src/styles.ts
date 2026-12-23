/** The request form and its answer. */
const TRY_CSS = `
/* Positioned, so that the hidden label scrolls with it and not with the page */
.mock { flex: 1; position: relative; }
.mock-field { display: grid; grid-template-columns: minmax(0, 40%) minmax(0, 1fr); gap: 8px; align-items: center; margin-top: 6px; }
.mock-field label { overflow-wrap: anywhere; }
.mock .req { color: var(--err); }
.text { width: 100%; font: 12px var(--mono); padding: 4px 8px; border: 1px solid var(--border); border-radius: var(--radius); background: var(--code-bg); color: var(--text); }
.mock-body { margin-top: 10px; }
.mock-body .rules { margin-top: 4px; min-height: 110px; }
.mock-body .select { max-width: 100%; min-width: 0; }
.mock-data { display: flex; gap: 8px; align-items: center; margin-top: 10px; font-size: 12px; }
.mock-data .codes { margin: 0; }
.mock-data .codes button { font-family: inherit; }
.mock-line time { margin-left: auto; white-space: nowrap; }
.mock-go { display: flex; flex-wrap: wrap; gap: 6px 12px; align-items: center; margin-top: 10px; font-size: 12px; }
.mock-go .btn { margin-left: auto; }
.mock-wants { display: flex; gap: 6px; align-items: center; min-width: 0; }
.mock-wants .select { min-width: 0; max-width: 200px; }
#mock-result:not(:empty) { border-top: 1px solid var(--border); margin-top: 12px; padding-top: 10px; }
.mock-line { display: flex; gap: 8px; align-items: baseline; }
.mock-line code, .mock-reason, .mock-issues, .mock details { overflow-wrap: anywhere; }
.mock-from { display: flex; flex-wrap: wrap; gap: 6px 8px; align-items: center; margin: 6px 0; }
.mock-reason { margin: 6px 0; }
.mock-issues { margin: 0 0 6px; padding-left: 18px; }
.mock-answer { margin: 6px 0 0; padding: 8px; background: var(--code-bg); border: 1px solid var(--border); border-radius: var(--radius); white-space: pre-wrap; overflow-wrap: anywhere; max-height: 420px; overflow-y: auto; }
.mock-cli { margin: 14px 0 0; }
.mock-curl pre { margin: 6px 0 0; padding: 8px; background: var(--code-bg); border: 1px solid var(--border); border-radius: var(--radius); white-space: pre-wrap; overflow-wrap: anywhere; }
.mock-curl { margin-top: 10px; }
`;

/** Shared with the playground's page, where they are in app.css. */
const BASE_CSS = `
* { box-sizing: border-box; }
[hidden] { display: none !important; }
code, pre, .mono { font-family: var(--mono); font-size: 12px; }
.sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
.muted { color: var(--muted); }
.small { font-size: 12px; }
.flex { display: flex; gap: 8px; align-items: center; }
.select, .btn { font: inherit; color: var(--text); background: var(--panel); border: 1px solid var(--border); border-radius: var(--radius); padding: 4px 10px; cursor: pointer; }
.select { max-width: 100%; }
.select.small { padding: 2px 6px; font-size: 12px; }
.btn:hover { background: var(--panel-2); }
.btn.primary { background: var(--accent); border-color: var(--accent); color: var(--on-accent); }
.btn.small { padding: 2px 8px; font-size: 12px; }
.badge { display: inline-block; font-size: 11px; padding: 0 6px; border-radius: 9px; font-weight: 600; white-space: nowrap; }
.b-err { background: var(--err-soft); color: var(--err); }
.b-warn { background: var(--warn-soft); color: var(--warn); }
.b-info { background: var(--info-soft); color: var(--info); }
.b-ok { background: var(--ok-soft); color: var(--ok); }
.b-mute { background: var(--panel-2); color: var(--muted); }
.problem { border-radius: var(--radius); padding: 6px 8px; margin-bottom: 6px; font-size: 12px; }
.problem.err { background: var(--err-soft); }
.rules { width: 100%; min-height: 150px; font: 12px/1.5 var(--mono); border: 1px solid var(--border); border-radius: var(--radius); padding: 8px; background: var(--code-bg); color: var(--text); resize: vertical; tab-size: 2; }
`;

/** Sizes depend on the room that the element has, not on the window: it can be a part of a page. */
export const DOCS_CSS = `
:host {
  --bg: var(--apiward-background, light-dark(#ffffff, #1b1d21));
  --panel: var(--bg);
  --panel-2: var(--apiward-background-2, light-dark(#f5f6f8, #23262b));
  --border: var(--apiward-border, light-dark(#dfe1e5, #33373e));
  --text: var(--apiward-text, light-dark(#1c1e21, #e4e6ea));
  --muted: var(--apiward-muted, light-dark(#5f6670, #9aa1ab));
  --accent: var(--apiward-accent, light-dark(#2f5fd0, #7aa2ff));
  --on-accent: var(--apiward-on-accent, light-dark(#ffffff, #10131a));
  --accent-soft: color-mix(in srgb, var(--accent) 13%, var(--bg));
  --err: light-dark(#c9302c, #ff7b72);
  --err-soft: light-dark(#fbe9e8, #3a1f1f);
  --warn: light-dark(#955800, #e3a64a);
  --warn-soft: light-dark(#fdf2e0, #3a2d17);
  --info: light-dark(#3b6ea8, #79b0f0);
  --info-soft: light-dark(#e7f0fa, #1b2a3c);
  --ok: light-dark(#2b7a3d, #6cc983);
  --ok-soft: light-dark(#e5f4e8, #18301f);
  --code-bg: var(--apiward-code-background, light-dark(#f7f8fa, #17191c));
  --radius: var(--apiward-radius, 6px);
  --mono: var(--apiward-mono, ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace);
  display: block;
  height: 100dvh;
  min-width: 0;
  container-type: inline-size;
  color: var(--text);
  background: var(--bg);
  --font: var(--apiward-font, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif);
  font: 14px/1.55 var(--font);
  text-align: start;
}
:host([hidden]) { display: none; }
:host([theme="light"]) { color-scheme: light; }
:host([theme="dark"]) { color-scheme: dark; }
:host([theme="auto"]) { color-scheme: light dark; }
${BASE_CSS}
a { color: var(--accent); text-decoration: none; }
a:hover { text-decoration: underline; }
h1, h2, h3, h4 { margin: 0; font-weight: 600; line-height: 1.3; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
h1:focus-visible { outline: none; }

.docs { display: grid; grid-template: minmax(0, 1fr) / 270px minmax(0, 1fr); height: 100%; }
.menu { display: none; }
.nav { border-right: 1px solid var(--border); display: flex; flex-direction: column; min-height: 0; background: var(--panel-2); }
.nav-top { padding: 12px; display: grid; gap: 8px; }
.nav-top strong { overflow-wrap: anywhere; }
/* The buttons go below the title when there is no room next to it */
.nav-title { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; justify-content: space-between; min-width: 0; }
.named, .tools { display: flex; gap: 8px; align-items: center; min-width: 0; max-width: 100%; }
/* A long name of a version has a line of its own, so that neither it nor the title is cut */
.named { flex-wrap: wrap; gap: 6px 8px; }
.tools:empty { display: none; }
.apis { appearance: none; box-sizing: border-box; flex: 0 1 auto; min-width: 44px; max-width: 100%; height: 20px; padding: 0 20px 0 9px; font: 600 11px/1 var(--font); color: var(--text); text-overflow: ellipsis; cursor: pointer; field-sizing: content; border: 1px solid var(--border); border-radius: 99px; background: linear-gradient(45deg, transparent 50%, currentColor 50%) right 11px center / 4px 4px no-repeat, linear-gradient(-45deg, transparent 50%, currentColor 50%) right 7px center / 4px 4px no-repeat, var(--bg); }
.apis:hover { border-color: var(--accent); }
.apis option { background: var(--panel); color: var(--text); }
.apis[hidden] { display: none; }
.nav-title .theme { flex: none; align-self: center; box-sizing: border-box; display: grid; place-items: center; width: 28px; height: 20px; padding: 0; border-radius: 99px; line-height: 1; }
.nav-title .layouts { margin: 0; align-items: center; flex: none; flex-wrap: nowrap; }
.layouts.codes button { box-sizing: border-box; height: 20px; font: 600 11px/1 var(--font); padding: 0 8px; }
.nav input { width: 100%; font: inherit; font-size: 13px; padding: 5px 9px; border: 1px solid var(--border); border-radius: var(--radius); background: var(--bg); color: var(--text); }
.examples { display: flex; flex-wrap: wrap; gap: 4px 6px; align-items: center; }
.examples [aria-pressed=true] { background: var(--accent-soft); border-color: var(--accent); }
.section { padding: 6px 6px 4px; font-size: 11px; font-weight: 600; letter-spacing: 0.05em; text-transform: uppercase; color: var(--muted); }
.section:not(:first-child) { margin-top: 10px; padding-top: 14px; border-top: 1px solid var(--border); }
.nav-list { flex: 1; overflow: auto; padding: 0 6px 16px; overscroll-behavior: contain; }
.nav summary { cursor: pointer; padding: 6px; font-weight: 600; font-size: 13px; overflow-wrap: anywhere; border-radius: var(--radius); }
.op { display: grid; grid-template-columns: 50px minmax(0, 1fr); gap: 6px; align-items: baseline; width: 100%; font: inherit; font-size: 13px; line-height: 1.35; text-align: start; color: var(--text); background: none; border: 0; padding: 5px 6px; border-radius: var(--radius); cursor: pointer; content-visibility: auto; contain-intrinsic-size: auto 28px; }
.op:hover { background: color-mix(in srgb, var(--text) 6%, transparent); text-decoration: none; }
.op[aria-current="page"] { background: var(--accent-soft); font-weight: 600; }
.op > :last-child { overflow-wrap: anywhere; }
.op.old > :last-child { text-decoration: line-through; color: var(--muted); }
.op.first { display: block; }
.verb { font: 700 10px var(--mono); text-align: end; color: var(--muted); overflow: hidden; text-overflow: ellipsis; }
.verb.GET, .verb.HEAD, .verb.QUERY { color: var(--ok); }
.verb.POST { color: var(--info); }
.verb.PUT, .verb.PATCH { color: var(--warn); }
.verb.DELETE { color: var(--err); }

.page { min-width: 0; min-height: 0; display: grid; grid-template: minmax(0, 1fr) / minmax(0, 1fr) minmax(340px, min(36%, 620px)); }
.page.wide { grid-template-columns: minmax(0, 1fr); }
/* In the middle of a very wide screen: long lines are hard to read */
.article { overflow: auto; padding: 24px max(clamp(16px, 4cqi, 48px), (100% - 980px) / 2) 64px; min-width: 0; }
.article h1 { font-size: 24px; overflow-wrap: anywhere; }
.article h2 { font-size: 16px; margin: 28px 0 8px; padding-bottom: 6px; border-bottom: 1px solid var(--border); }
.article h3 { font-size: 13px; margin: 16px 0 4px; color: var(--muted); }
.address { display: flex; flex-wrap: wrap; gap: 4px 8px; align-items: baseline; margin: 10px 0; padding: 7px 10px; background: var(--code-bg); border: 1px solid var(--border); border-radius: var(--radius); }
.address .verb { font-size: 12px; text-align: start; }
.address code { overflow-wrap: anywhere; font-size: 13px; }
.aside { overflow: auto; padding: 24px 16px; border-left: 1px solid var(--border); background: var(--panel-2); min-width: 0; font-size: 13px; }
.aside > h2 { font-size: 16px; margin-bottom: 2px; }
.aside .mock { margin-top: 12px; }

.md { overflow-wrap: anywhere; }
.md > :first-child { margin-top: 0; }
.md > :last-child { margin-bottom: 0; }
.md p, .md ul, .md ol, .md pre, .md blockquote, .md .scroll { margin: 8px 0; }
.md h4 { margin: 16px 0 4px; font-size: 14px; }
.md.own { margin-top: 14px; line-height: 1.6; }
.md.own h3 { margin: 20px 0 6px; font-size: 14px; }
.md.own img { max-width: 100%; height: auto; }
.md .to { padding: 0; border: 0; background: none; font: inherit; color: var(--accent); text-decoration: underline; cursor: pointer; text-align: left; }
.md code { background: var(--panel-2); border-radius: 4px; padding: 1px 4px; }
.md pre { padding: 10px; background: var(--code-bg); border: 1px solid var(--border); border-radius: var(--radius); overflow: auto; }
.md pre code { background: none; padding: 0; }
.md blockquote { padding-left: 12px; border-left: 3px solid var(--border); color: var(--muted); }
.md ul, .md ol { padding-left: 22px; }
.scroll { overflow-x: auto; overflow-wrap: normal; }
table { border-collapse: collapse; }
th, td { border: 1px solid var(--border); padding: 4px 8px; text-align: start; vertical-align: top; }

.rows { border: 1px solid var(--border); border-radius: var(--radius); }
.row { padding: 8px 12px; border-top: 1px solid var(--border); overflow-wrap: anywhere; }
.row:first-child { border-top: 0; }
.row-h { display: flex; flex-wrap: wrap; gap: 2px 8px; align-items: baseline; }
.row-h .name { font: 600 13px var(--mono); }
.row-h .type { color: var(--muted); font-size: 12px; }
.req { color: var(--err); font-size: 11px; font-weight: 600; }
.row .md { font-size: 13px; color: var(--muted); }
.facts { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 3px; }
.facts code { background: var(--panel-2); border-radius: 4px; padding: 0 5px; font-size: 11px; }
.more { margin-top: 5px; }
.more > summary { cursor: pointer; color: var(--accent); font-size: 12px; width: fit-content; }
.more > .rows { margin-top: 6px; }
.codes { display: flex; flex-wrap: wrap; gap: 4px; margin-bottom: 10px; }
.codes button { font: 600 12px var(--mono); padding: 3px 10px; border: 1px solid var(--border); border-radius: 12px; background: none; color: var(--text); cursor: pointer; }
.codes button[aria-pressed="true"] { background: var(--accent-soft); border-color: var(--accent); }
.media { display: flex; gap: 8px; align-items: center; margin: 8px 0; font-size: 12px; }
.empty { padding: 32px 16px; color: var(--muted); text-align: center; }
.each { margin-top: 4px; padding-left: 8px; border-left: 2px solid var(--border); }
.facts-list { list-style: none; padding: 0; margin: 0; }
.facts-list li { padding: 3px 0; overflow-wrap: anywhere; }
${TRY_CSS}
/* Two columns: the form comes after what it is about */
@container (max-width: 1080px) {
  .docs { grid-template-columns: 240px minmax(0, 1fr); }
  .page { display: block; overflow: auto; }
  .article { overflow: visible; padding-bottom: 24px; }
  .aside { overflow: visible; border-left: 0; border-top: 1px solid var(--border); padding: 20px clamp(16px, 4cqi, 48px) 48px; }
}
/* One column: the operations are behind a button */
@container (max-width: 700px) {
  .docs { grid-template: auto minmax(0, 1fr) / minmax(0, 1fr); position: relative; }
  .menu { display: flex; align-items: center; gap: 8px; padding: 6px 10px; border-bottom: 1px solid var(--border); background: var(--panel-2); min-width: 0; }
  .menu button { min-height: 36px; flex: none; }
  .menu span { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; }
  .nav { grid-area: 2 / 1; z-index: 2; border-right: 0; display: none; }
  .docs.open .nav { display: flex; }
  .page { grid-area: 2 / 1; }
  .docs.open .page { visibility: hidden; }
  .op { padding: 9px 6px; }
  .nav input, .text, .rules, .select { font-size: 16px; } /* smaller, and iPhones zoom in */
  .article h1 { font-size: 20px; }
  .mock-go .btn, .mock-data button { min-height: 36px; }
}
@container (max-width: 420px) {
  .mock-field { grid-template-columns: minmax(0, 1fr); gap: 2px; }
}
/* As in an API client: the request on top, its parts behind tabs, the answer below. The form is the same, so what was typed stays. */
.bar, .tabs, .split, .mock-command { display: none; }
.nav-foot [role=status] { flex-basis: 100%; overflow-wrap: anywhere; }
.nav-foot [role=status]:empty { display: none; }
.bar:focus { outline: none; }
.nav-foot { display: flex; flex-wrap: wrap; gap: 4px 6px; align-items: center; padding: 8px 12px; border-top: 1px solid var(--border); }
.client .page:not(.wide) .split { grid-area: split; display: block; height: 9px; margin-bottom: -1px; cursor: row-resize; touch-action: none; border-top: 1px solid var(--border); background: linear-gradient(var(--muted), var(--muted)) center / 36px 2px no-repeat var(--panel-2); }
.client .split:is(:hover, :focus-visible, :active) { background-color: var(--accent-soft); }
.client .mock-curl { display: none; }
.client .page[data-part="curl"] .mock-command { grid-area: main; display: block; overflow: auto; padding: 12px 16px 16px; }
.mock-command p { margin: 0; }
.mock-command pre { margin: 8px 0 0; padding: 10px; background: var(--code-bg); border: 1px solid var(--border); border-radius: var(--radius); white-space: pre-wrap; overflow-wrap: anywhere; }
.client { --tab: light-dark(#c2410c, #ff9a62); }
.client .verb.POST { color: var(--warn); }
.client .verb.PUT { color: var(--info); }
.client .verb.PATCH { color: light-dark(#7a3fb0, #c79bf2); }
.client .page:not(.wide) {
  display: grid; overflow: auto; font-size: 13px;
  grid-template: "bar bar send" auto "tabs tabs tabs" auto "note note note" auto "main main main" var(--request, fit-content(46%)) "split split split" auto "data wants wants" auto "about about about" auto "result result result" minmax(120px, 1fr) "cli cli cli" auto / minmax(0, 1fr) auto auto;
}
.client .page:not(.wide) :is(.aside:not([hidden]), .mock, .mock-request, .mock-go) { display: contents; }
.client .page:not(.wide) .bar { grid-area: bar; display: flex; gap: 10px; align-items: center; min-width: 0; margin: 14px 0 6px 16px; padding: 8px 12px; background: var(--code-bg); border: 1px solid var(--border); border-radius: var(--radius); }
.client .bar .verb { flex: none; font-size: 12px; }
.client .bar code { overflow-x: auto; white-space: nowrap; font-size: 13px; scrollbar-width: none; }
.client .page:not(.wide) .mock-go .btn { grid-area: send; margin: 14px 16px 6px 8px; padding: 0 22px; font-weight: 600; }
.client .page:not(.wide) .tabs { grid-area: tabs; display: flex; gap: 2px; padding: 0 16px; border-bottom: 1px solid var(--border); overflow: auto hidden; min-height: 38px; scrollbar-width: none; }
.tabs button { font: inherit; font-size: 13px; color: var(--muted); background: none; border: 0; border-bottom: 2px solid transparent; padding: 7px 10px; cursor: pointer; white-space: nowrap; }
.tabs button:hover { color: var(--text); }
.tabs button[aria-pressed="true"] { color: var(--text); font-weight: 600; border-color: var(--tab); }
.tabs button:focus-visible { outline-offset: -2px; }
.client .page:not(.wide) .article, .client .mock-fields { grid-area: main; overflow: auto; padding: 12px 16px 16px; }
.client .page:not(.wide) .address, .client .aside > h2, .client .mock-line code { display: none; }
.client .page:not(.wide):not([data-part="docs"]) .article, .client .page:is([data-part="docs"], [data-part="curl"]) .mock-fields { display: none; }
.client .page[data-part="params"] .mock-fields > :not([data-part="params"]),
.client .page[data-part="auth"] .mock-fields > :not([data-part="auth"]),
.client .page[data-part="headers"] .mock-fields > :not([data-part="headers"]),
.client .page[data-part="body"] .mock-fields > :not([data-part="body"]) { display: none; }
.client .mock-field { grid-template-columns: minmax(0, 220px) minmax(0, 1fr); margin: 0; padding: 6px 0; border-bottom: 1px solid var(--border); }
.client .mock-body { margin: 0; height: 100%; display: flex; flex-direction: column; }
.client .mock-body .rules { flex: 1; resize: none; min-height: 200px; }
.client .page[style*="--request"] .mock-body .rules { min-height: 60px; }
.client .mock > .problem { grid-area: note; margin: 8px 16px 0; }
.client .mock-data { grid-area: data; margin: 0; padding: 8px 0 8px 16px; }
.client .mock-wants { grid-area: wants; padding: 8px 16px 8px 8px; font-size: 12px; }
.client .mock-data, .client .mock-wants { background: var(--panel-2); }
.client .aside > p { grid-area: about; margin: 0; padding: 0 16px 6px; background: var(--panel-2); border-bottom: 1px solid var(--border); }
.client #mock-result { grid-area: result; margin: 0; padding: 10px 16px 16px; border: 0; overflow: auto; }
.client .mock-answer { max-height: none; }
.client .mock-cli { grid-area: cli; margin: 0; padding: 6px 16px; border-top: 1px solid var(--border); }
@container (max-width: 700px) {
  .layouts.codes button { height: 32px; padding: 0 12px; }
  .nav-title .theme { width: 40px; height: 32px; }
  .apis { height: 32px; padding-left: 12px; font-size: 16px; }
  .client .page:not(.wide) { grid-template: "bar send" auto "tabs tabs" auto "note note" auto "main main" auto "data data" auto "wants wants" auto "about about" auto "result result" auto "cli cli" auto / minmax(0, 1fr) auto; align-content: start; }
  .client .page:not(.wide) .article, .client .mock-fields, .client .page .mock-command, .client #mock-result { overflow: visible; }
  .client .page:not(.wide) .split { display: none; }
  .client .mock-data { border-top: 1px solid var(--border); }
  .client .page:not(.wide) .bar { margin: 10px 0 4px 10px; }
  .client .page:not(.wide) .mock-go .btn { margin: 10px 10px 4px 6px; padding: 0 16px; }
  .client .mock-body { height: auto; }
  .client .mock-body .rules { min-height: 180px; }
  .client .mock-wants { padding-left: 16px; border-top: 0; }
  .client .menu > button:last-child { display: none; }
}
@container (max-width: 420px) {
  .client .mock-field { grid-template-columns: minmax(0, 1fr); }
}
@media print { .client .page:not(.wide):not(.wide) { display: block; } .client .page:not(.wide):not([data-part="x"]) .article { display: block; } .client .page:not(.wide) :is(.aside:not([hidden]), .bar, .tabs, .split) { display: none; } }
@media print { :host { height: auto; } .nav, .aside, .menu { display: none; } .docs, .page { display: block; overflow: visible; } }
`;
