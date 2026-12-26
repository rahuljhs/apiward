/**
 * `apiward:secrets`: credentials in the texts of an API, for every format. A finding says where one is and of which
 * kind, and never what it is: reports, baselines and logs are read by more people than the description. The fingerprint
 * is made of the same, as a hash of a short password can be guessed.
 */
import type { Rule, RuleContext, RuleMeta } from "../rules.ts";
import { Effort } from "../schema/index.ts";
import { matches } from "../schema/match.ts";
import type { SecretRule } from "./formats.ts";
import { hiddenNames, hideNames, numbering, safePointer, secretsIn, textsOf, whereIs, type FoundSecret } from "./scan.ts";

const DOCS = "https://github.com/rahuljhs/apiward/blob/main/docs/secrets.md";
const REPLACE = "Revoke it where it was made, as everyone who could read this file may have it, also in the history of git. Then write a placeholder here, such as";

const rule = (name: SecretRule, severity: "error" | "warn", why: string, howToFix: string): Rule => {
  const meta: RuleMeta = { id: `secrets/${name}`, category: "security", severity, why, howToFix, docs: `${DOCS}#secrets${name}` };
  return {
    meta,
    readsCompanions: true,
    create: (ctx) => {
      hideNames(ctx.graph);
      return {
        visit: {},
        end: () => quietly(() => {
          for (const s of secretsIn(ctx.graph)) if (s.rule === name) report(ctx, s, s.number === 1 ? `${FIRST[s.where]} looks like ${s.kind}` : `${NEXT[s.where]} looks like ${s.kind} (number ${s.number})`);
        }),
      };
    },
  };
};
const FIRST = { text: "This", name: "A name in here", value: "A value in here" } as const;
const NEXT = { text: "Another part of this", name: "Another name in here", value: "Another value in here" } as const;

const report = (ctx: RuleContext, place: Pick<FoundSecret, "doc" | "pointer" | "range">, message: string): void =>
  // Without the value, which nothing else needs
  ctx.reportAt(place.doc, place.pointer, { kind: "scalar", value: null, range: place.range }, message);

/** What goes wrong with a text can have the text in its message, and a crash is reported with it. */
function quietly(run: () => void): void {
  try {
    run();
  } catch (err) {
    throw new Error(`the search for credentials failed (${err instanceof Error ? err.name : "unknown error"})`);
  }
}

const rules: readonly Rule[] = [
  rule("known-token", "error", "Whoever reads this description can use the token, and descriptions are published, sent to partners and turned into documentation.", `${REPLACE} \`<token>\`.`),
  rule("private-key", "error", "Whoever has a private key can sign, decrypt or log in as its owner.", `${REPLACE} \`<private key>\`.`),
  rule("jwt", "warn", "A signed token works for whoever has it until it expires, and anyone can read the names and addresses in it.", "Revoke it if it can still be used. Then write a placeholder here, such as `<token>`, or the token that jwt.io shows, which everyone knows as an example."),
  rule("authorization-header", "warn", "An example of this header that was copied from a real request lets others make requests as the same user.", `${REPLACE} \`Bearer <token>\`.`),
  rule("url-credentials", "error", "URLs end up in logs, in the history of browsers and in generated clients, and a password or token in them with it.", "Change the password or revoke the token. Leave it out of the URL, and describe how to log in under `securitySchemes`."),
];

export const secretRules = (): readonly Rule[] => rules;

/** What a rule with `secret` says, unless it has texts of its own. */
export const OWN_SECRET = { why: "Whoever reads this description can use what it gives access to.", howToFix: `${REPLACE} \`<token>\`.`, docs: `${DOCS}#tokens-of-your-own` } as const;

/** For one text, and for all of an API: the expression can come from a rule pack, and the texts are others' work. */
const MOST_FOR_ONE = 5_000_000;
const MOST_FOR_ALL = 50_000_000;

/** A rule of the config with `secret`: an expression for tokens of one's own. */
export function ownSecretRule(meta: RuleMeta, pattern: RegExp, message: string): Rule {
  return {
    meta,
    create: (ctx) => {
      const test = (steps: Effort) => (text: string) => steps.part(MOST_FOR_ONE, (effort) => matches(pattern, text, effort));
      // What can't be told counts here, as it would be printed. With steps of its own: other rules ask too
      const isName = test(new Effort(MOST_FOR_ALL));
      hideNames(ctx.graph, (name) => isName(name) !== false);
      return {
        visit: {},
        end: () => quietly(() => {
          const isSecret = hiddenNames(ctx.graph) as (name: string) => boolean;
          const isToken = test(new Effort(MOST_FOR_ALL));
          const numberOf = numbering();
          for (const { doc, text, range, isName, path } of textsOf(ctx.graph, true)) {
            const is = isToken(text);
            if (is === false) continue;
            const { pointer, isCut } = safePointer(path, isSecret);
            const where = whereIs(isName, isCut);
            const number = is === true ? numberOf(doc, pointer, where) : 0;
            report(ctx, { doc, range, pointer }, is === undefined ? `This can't be checked for ${meta.id}, because its regular expression takes too long for it` : where === "text" && number === 1 ? message : `${message} (${number === 1 ? `a ${where}` : `${where} ${number}`} in here)`);
          }
        }),
      };
    },
  };
}
