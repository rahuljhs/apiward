import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { compileSchema, Effort, fromValue } from "../src/index.ts";
import SLOW from "./fixtures/slow-patterns.json" with { type: "json" };
import { matches, Pattern } from "../src/schema/match.ts";
import { cpuTime } from "./cpu-time.ts";

/** Numbers that are the same each time. */
function numbers(seed: number): () => number {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    return state / 2 ** 32;
  };
}
const compile = (p: string, flags = "u") => {
  try {
    return new RegExp(p, flags);
  } catch {
    return new RegExp(p);
  }
};
const follow = (p: string, text: string) => {
  const r = compile(p);
  return new Pattern(r).follow(text, new Effort(1_000_000));
};

describe("patterns, followed in all ways at the same time", () => {
  it("match what they match in JavaScript", () => {
    const random = numbers(7);
    const pick = <T>(list: readonly T[]) => list[Math.floor(random() * list.length)] as T;
    const atom = () => pick(["a", "b", "0", ".", "[ab]", "[^a]", "\\d", "\\w", "\\s", "\\S", "-", "é", "[^\\d-]", "\\b", "\\B", "^", "$", "\\u0061", "\\.", "\\p{L}", "\\x30"]);
    const make = (depth: number): string => {
      const kind = random();
      if (depth === 0 || kind < 0.35) return atom();
      if (kind < 0.55) return make(depth - 1) + make(depth - 1);
      if (kind < 0.65) return `(?:${make(depth - 1)}|${make(depth - 1)})`;
      if (kind < 0.72) return `(${make(depth - 1)}|)`;
      if (kind < 0.82) return `(?${pick(["=", "!", "<=", "<!"])}${make(depth - 1)})`;
      return `(?:${make(depth - 1)})${pick(["*", "+", "?", "{2}", "{1,3}", "{0,2}", "{2,}", "*?", "+?"])}`;
    };
    let found = 0;
    for (let i = 0; i < 20_000; i++) {
      const source = pick(["", "^"]) + make(4) + pick(["", "$"]);
      const r = compile(source, pick(["", "u", "u", "i", "iu", "m", "s", "ims", "imsu"]));
      const own = new Pattern(r);
      for (let k = 0; k < 5; k++) {
        const text = Array.from({ length: Math.floor(random() * 9) }, () => pick(["a", "b", "A", "0", "-", " ", "é", "É", "\n", "_"])).join("");
        const is = r.test(text);
        if (is) found++;
        assert.deepEqual([own.follow(text, new Effort(1_000_000)), matches(r, text, new Effort(1_000_000))], [is, is], `${String(r)} on ${JSON.stringify(text)}`);
      }
    }
    assert.ok(found > 20_000 && found < 80_000, String(found));
  });

  it("read what isn't allowed with the u flag", () => {
    for (const [pattern, right, wrong] of [
      ["^[\\w-.]+$", "a-b.c", "a b"],
      ["^\\-{2}$", "--", "-"],
      ["^a{,2}$", "a{,2}", "aa"],
      ["^{a}$", "{a}", "a"],
      ["^\\p{2}$", "pp", "p"],
      ["^[\\d-x]]$", "-]", "-"],
      ["^😀$", "😀", "\ud83d"],
      ["^\\X41[\\w-.]$", "X41a", "Aa"],
      ["^\\U0061[\\w-.]$", "U0061a", "aa"],
      ["^\\cJ[\\w-.]$", "\na", "Ja"],
      ["^\\c![\\w-.]$", "\\c!a", "c!a"],
      ["^\\k[\\w-.]$", "ka", "a"],
    ] as const) assert.deepEqual([follow(pattern, right), follow(pattern, wrong)], [true, false], pattern);
  });

  it("take a character for one, whatever its length", () => {
    // Node 26 gets the first one wrong, so this isn't compared with it
    for (const [pattern, text, is] of [["[^a]$", "😀", true], ["^.$", "😀", true], ["^.{2}$", "😀", false], ["^\\ud83d\\ude00$", "😀", true], ["^\\u{1f600}+$", "😀😀", true]] as const) assert.equal(follow(pattern, text), is, pattern);
  });

  it("know large repeats, for short and long texts", () => {
    const wide = "^(\\w|-){1,4096}$";
    const a = (n: number) => "a-".repeat(n / 2);
    for (const [text, is] of [["", false], [`${a(24)}!`, false], [a(24), true], [a(4094), true], [a(4096), true], [a(4098), false], [a(10_000), false]] as const) assert.equal(follow(wide, text), is, String(text.length));
    for (const n of [15, 16, 17, 31, 32, 33, 40]) {
      const text = "ab".repeat(n);
      // Known, as JavaScript would try 2^33 ways
      assert.equal(follow("^(ab?b?){20,33}$", text), n >= 20 && n <= 33, String(n));
      for (const pattern of ["^(?:(a|b)(a|b)){16}$", "^(?:a|b){32,64}$", "^(?:(?:ab)?){40}$", "^(?:(?:ab|)){17,}$"]) assert.equal(follow(pattern, text), compile(pattern).test(text), `${pattern} on ${n}`);
    }
  });

  it("don't run out of steps for simple ones in a large API", () => {
    const steps = new Effort(0); // all of it went to others, and each still gets enough for about a page
    for (const times of [1, 12, 20]) for (const pattern of ["foo.*bar", "^.*sent.*its.*$", "(order|shop)s?\\b.*\\. $", "[a-z]+-[a-z]+"]) {
      const text = "An order that the shop has sent, with all of its parts. ".repeat(times);
      const re = compile(pattern);
      assert.equal(steps.part(5_000_000, (effort) => matches(re, text, effort)), re.test(text), `${pattern} on ${text.length}`);
    }
  });

  it("take no time for what takes JavaScript hours", () => {
    const a = (n: number) => "a".repeat(n);
    const try1 = (pattern: string, text: string) => {
      const r = compile(pattern);
      const start = cpuTime();
      const is = matches(r, text, new Effort(5_000_000));
      const ms = cpuTime() - start;
      assert.ok(ms < 1500, `${pattern.slice(0, 50)}: ${ms.toFixed(0)} ms`);
      return is;
    };
    for (const [pattern, text] of [
      [SLOW.nested, `${a(40)}!`],
      [SLOW.nested, `${a(100_000)}!`],
      [SLOW.same, `${a(100_000)}!`],
      [SLOW.ahead, `${a(5000)}!`],
      [`${"(a|a)".repeat(40)}$`, `${a(100)}!`],
      [`${"a?".repeat(40)}${a(40)}$`, a(39)],
      [`^${"a*".repeat(9)}$`, `${a(3000)}!`],
      ["a+$", `${a(100_000)}!`],
      ["^((((a{100}){100}){100}){100})$", a(100)],
      [`${"(?:|)".repeat(40)}(?!)`, "a"],
    ] as const) assert.equal(try1(pattern, text), false, pattern);
    assert.equal(try1("^[A-Za-z0-9+/]*={0,2}$", a(10_000_000)), true, "a long text isn't a hard one");
    // Too large to write out, references, and too deep: only short texts can be tried
    for (const pattern of ["^(ab?){60000}$", `^(?:${"a|".repeat(300_000)}a)*$`, `${a(50_000)}b`, SLOW.nestedReference, `${"(".repeat(1000)}a${")".repeat(1000)}`]) assert.equal(try1(pattern, `${a(100_000)}!`), undefined, pattern.slice(0, 50));
    assert.equal(try1("(?=(?=(?=a*b)a*b)a*b)", a(20_000)), undefined);
    assert.deepEqual([try1("^(?i:abc)$", "ABC"), try1("^(?i:abc)$", "xyz"), try1("(?m:^b)$", "a\nb"), try1("^\\cJ$", "\n")], [true, false, true, true]);
    for (const [flags, pattern] of [["v", SLOW.texts], ["v", SLOW.nested]] as const) assert.equal(matches(new RegExp(pattern, flags), `${a(60)}!`, new Effort(5_000_000)), undefined, pattern);
    assert.equal(matches(new RegExp("^\\p{RGI_Emoji}$", "v"), "👨‍👩‍👧", new Effort(5_000_000)), true);
    assert.equal(try1(SLOW.nestedModified, `${a(100)}!`), undefined);
    assert.deepEqual([try1("^(['\"]).*\\1$", "'a'"), try1("^(['\"]).*\\1$", "'a\"")], [true, false]);
  });
});

describe("schemas with slow patterns", () => {
  const validate = (schema: object, value: unknown) => compileSchema(schema, { dialect: "2020-12", baseUri: "mem:///s" }).validate(fromValue(value), { effort: new Effort(5_000_000) }).map((e) => e.message);
  it("are checked as others are", () => {
    assert.deepEqual(validate({ pattern: SLOW.nested }, `${"a".repeat(50)}!`), [`must match pattern ${JSON.stringify(SLOW.nested)}`]);
    assert.deepEqual(validate({ patternProperties: { [SLOW.nested]: { type: "string" } }, additionalProperties: false }, { [`${"a".repeat(50)}!`]: 1 }).length, 1);
  });
  it("say which pattern can't be checked, and don't call anything wrong because of it", () => {
    const slow = SLOW.nestedReference;
    const note = `can't be checked completely, because the pattern ${JSON.stringify(slow)} takes too long`;
    const text = `${"a".repeat(60)}!`;
    assert.deepEqual(validate({ pattern: slow, maxLength: 3 }, text), ["must be at most 3 characters long (got 61)", note]);
    assert.deepEqual(validate({ not: { pattern: slow } }, text), [note]);
    for (const anyOf of [[{ pattern: slow }, { type: "string" }], [{ type: "string" }, { pattern: slow }]]) assert.deepEqual(validate({ anyOf }, text), [], "right in any case");
    const properties = { a: { anyOf: [{ pattern: slow }, { type: "string" }] }, b: { pattern: "(" } };
    assert.deepEqual(compileSchema({ properties }, { dialect: "2020-12", baseUri: "mem:///s", skipBadPatterns: true }).validate(fromValue({ a: text, b: "x" })), [], "another guess doesn't bring it back");
    assert.deepEqual(validate({ anyOf: [{ pattern: slow, maxLength: 1 }, { type: "integer" }] }, text), ["must be at most 1 characters long (got 61)", note], "wrong in any case");
    assert.deepEqual(validate({ patternProperties: { [slow]: { type: "string" } }, additionalProperties: false }, { [text]: 1 }), [note]);
  });
});
