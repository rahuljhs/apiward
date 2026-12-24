/** The user docs must stay true: links resolve, examples load and run, commands and flags exist. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const MAIN = join(ROOT, "packages/cli/src/main.ts");
const read = (f: string) => readFileSync(join(ROOT, f), "utf8");
const USER_DOCS = ["README.md", "action/README.md", ...readdirSync(join(ROOT, "docs")).filter((f) => /^(README|getting-started|breaking-changes|rules|ci|from-spectral|configuration|editors|service|gateways|kong|flows|upgrading)\.md$/.test(f)).map((f) => `docs/${f}`)];
const ALL_DOCS = [...new Set([...USER_DOCS, "CONTRIBUTING.md", "ROADMAP.md", "docs/design/rules.md", "docs/known-issues.md"])];

const dir = mkdtempSync(join(tmpdir(), "apiward-docs-"));
after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
const cli = (cwd: string, ...args: string[]) => {
  const r = spawnSync(process.execPath, [MAIN, ...args], { cwd, encoding: "utf8" });
  return { code: r.status, out: r.stdout + r.stderr };
};

const blocks = (text: string, lang: string) => [...text.matchAll(new RegExp(`^\`\`\`${lang}\\n([\\s\\S]*?)^\`\`\``, "gm"))].map((m) => m[1] as string);
const withoutCode = (text: string) => text.replace(/^```[\s\S]*?^```/gm, "").replace(/`[^`\n]*`/g, (c) => c.replace(/[[\]()]/g, "_"));

/** GitHub's heading anchors. */
function anchors(text: string): Set<string> {
  return new Set([...text.replace(/^```[\s\S]*?^```/gm, "").matchAll(/^#+ +(.+)$/gm)].map((m) => (m[1] as string).toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, "").trim().replace(/ /g, "-")));
}

describe("docs: links", () => {
  for (const file of ALL_DOCS) {
    it(file, () => {
      const broken: string[] = [];
      for (const [, href] of withoutCode(read(file)).matchAll(/\]\(([^)\s]+)\)/g)) {
        if (/^[a-z]+:/.test(href as string)) continue;
        const [path, hash] = (href as string).split("#") as [string, string?];
        const target = path === "" ? join(ROOT, file) : resolve(ROOT, dirname(file), path);
        if (!existsSync(target)) broken.push(href as string);
        else if (hash !== undefined && statSync(target).isFile() && !anchors(readFileSync(target, "utf8")).has(hash)) broken.push(href as string);
      }
      assert.deepEqual(broken, []);
    });
  }
});

describe("docs: commands", () => {
  const help = cli(dir, "--help").out;
  const commands = new Set([...help.matchAll(/^  apiward ([a-z]+(?: (?:test|spectral)(?= ))?)/gm)].map((m) => m[1] as string));
  for (const file of USER_DOCS) {
    it(file, () => {
      const wrong: string[] = [];
      for (const [line, rest] of read(file).matchAll(/(?:npx (?:--yes )?)apiward ([a-z][^`\n#|]*)/g)) {
        const words = (rest as string).trim().split(/\s+/);
        if (!commands.has(words[0] as string) && !commands.has(words.slice(0, 2).join(" "))) wrong.push(line);
        for (const w of words) if (w.startsWith("--") && !help.includes(w)) wrong.push(line);
      }
      assert.deepEqual(wrong, []);
    });
  }
});

describe("docs: examples", () => {
  const spec = (op: string) => `openapi: 3.1.0\ninfo: { title: T, version: 1.0.0 }\npaths: { /books: { get: { ${op} } } }\n`;
  const modules = new Map(blocks(read("docs/rules.md"), "ts").map((b) => [/^\/\/ (\S+)/.exec(b)![1] as string, b]));
  const pack = blocks(read("docs/rules.md"), "yaml").find((b) => b.startsWith("# apiward-pack.yaml"))!;
  const major = Number(process.versions.node.split(".")[0]);

  for (const file of USER_DOCS) {
    blocks(read(file), "yaml").filter((b) => b.startsWith("# .apiward.yaml")).forEach((block, n) => {
      const usesCode = /module:/.test(block);
      it(`${file} configuration ${n + 1}${usesCode ? " (TypeScript)" : ""}`, { skip: usesCode && major < 26 }, () => {
        const at = join(dir, `${file.replace(/\W/g, "-")}-${n}`);
        const put = (path: string, text: string) => (mkdirSync(dirname(join(at, path)), { recursive: true }), writeFileSync(join(at, path), text));
        put(".apiward.yaml", /^apis:/m.test(block) ? block : `${block}apis: { bookshop: { entry: openapi.yaml } }\n`);
        for (const [, entry] of block.matchAll(/entry: ([\w./-]+)/g)) put(entry as string, spec("summary: s"));
        for (const [, plugins] of block.matchAll(/kong: \[([\w./-]+)\]/g)) put(plugins as string, blocks(read("docs/kong.md"), "yaml").find((b) => b.startsWith("# kong/plugins.yaml"))!);
        for (const [, glob] of block.matchAll(/files: \["([^"]+)"\]/g)) put((glob as string).replace("**/*", "a"), '"""Q"""\ntype Query { a: Int }\n');
        put("openapi.yaml", spec("summary: s"));
        put("fixtures/good.yaml", spec("summary: s"));
        put("fixtures/bad.yaml", spec("tags: [x]"));
        put("standards/apiward-pack.yaml", pack);
        for (const [, ruleset] of block.matchAll(/\.\/([\w.-]*\.?spectral\.yaml)/g)) put(ruleset as string, "rules:\n  must-have-owner: { given: $.info, then: { field: x-owner, function: truthy } }\n");
        put("node_modules/@acme/api-standards/apiward-pack.yaml", pack);
        put("node_modules/@acme/api-standards/package.json", '{ "name": "@acme/api-standards", "version": "1.0.0" }');
        for (const [path, code] of modules) put(path, code);
        const r = cli(at, "check");
        assert.ok(r.code === 0 || r.code === 1, r.out); // 3: the configuration or a rule is wrong
        if (usesCode) assert.match(r.out, /needs a `limit` parameter/);
        if (/tests:/.test(block)) assert.equal(cli(at, "rules", "test").code, 0);
      });
    });
  }

  it("the README quick start", () => {
    const section = /^## Quick start\n([\s\S]*?)^## /m.exec(read("README.md"))![1]!;
    const [, base, names] = /apiward\/main\/(\S+?)\{(\S+?)\}\.yaml/.exec(section)!;
    const at = join(dir, "quick-start");
    mkdirSync(at);
    for (const name of names!.split(",")) writeFileSync(join(at, `${name.split("/").pop()}.yaml`), read(`${base}${name}.yaml`));
    const r = cli(at, ...(/npx apiward (diff .+)/.exec(section)![1] as string).split(" "));
    assert.equal(r.code, 2, r.out);
    const shown = /^```\n([\s\S]*?)^```/m.exec(section.replace(/^```bash\n[\s\S]*?^```\n/gm, ""))![1]!;
    for (const line of shown.split("\n").map((l) => l.replace(/…$/, "").trim()).filter(Boolean)) assert.ok(r.out.includes(line), `not in the output: ${line}\n${r.out}`);
  });

  it("the getting-started walkthrough", () => {
    const at = join(dir, "walkthrough");
    mkdirSync(at);
    const git = (...a: string[]) => assert.equal(spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { cwd: at }).status, 0);
    const schema = (props: string, required = "id") => `openapi: 3.1.0\ninfo: { title: Bookshop, version: 1.0.0 }\npaths:\n  /books/{bookId}:\n    get:\n      responses:\n        "200": { description: ok, content: { application/json: { schema: { $ref: "#/components/schemas/Book" } } } }\ncomponents:\n  schemas:\n    Book: { type: object, required: [${required}], properties: { ${props} } }\n`;
    writeFileSync(join(at, "openapi.yaml"), schema("id: { type: string }, title: { type: string }", "id, title"));
    assert.match(cli(at, "init").out, /Wrote \.apiward\.yaml with 1 API/);
    const first = cli(at, "check");
    assert.equal(first.code, 1);
    assert.match(first.out, /oas3\.1\/path-params-declared/);
    assert.match(cli(at, "baseline").out, /issues recorded/);
    const second = cli(at, "check");
    assert.equal(second.code, 0);
    assert.match(second.out, /baselined/);
    git("init", "-q", "-b", "main");
    git("add", "-A");
    git("commit", "-qm", "base");
    writeFileSync(join(at, "openapi.yaml"), schema("id: { type: string }"));
    const diff = cli(at, "diff", "--base", "main");
    assert.equal(diff.code, 2);
    assert.match(diff.out, /1 breaking change fails this check/);
    const entry = /to accept: (- \{.*\})/.exec(diff.out)![1]!;
    writeFileSync(join(at, ".apiward/waivers.yaml"), `${entry}\n`);
    assert.equal(cli(at, "diff", "--base", "main").code, 0);
  });
});
