/**
 * What credentials look like. Only what can hardly be anything else: a prefix that a vendor gives its tokens, a private
 * key, a signed JWT, an `Authorization` value, or a password in a URL.
 *
 * Vendors document the prefixes, and ask not to rely on the rest: GitHub's `ghs_` tokens went from 40 to about 520
 * characters. So lengths are the least that is known, not exact. Each expression can start only where a run of its
 * characters starts (`after`), so that a long text is read once and not from every place in it.
 */
export type SecretRule = "known-token" | "private-key" | "jwt" | "authorization-header" | "url-credentials";

/** Where a credential is in a text. It never has the credential itself, so that it can't get into a message. */
export interface SecretHit {
  readonly rule: SecretRule;
  /** Such as "an AWS access key ID (AKIA…)". */
  readonly kind: string;
  readonly start: number;
  readonly end: number;
}

interface Format {
  readonly kind: string;
  /** The first group is the part that is random. */
  readonly pattern: RegExp;
}

/** Not in the middle of a word. `\n` written out and `%3D` end with letters, and a token can follow them. */
const after = (chars: string) => `(?:(?<![${chars}])|(?<=\\\\[nrt]|%[0-9A-Fa-f]{2}))`;
const ALNUM = after("A-Za-z0-9");
const WORD = after("A-Za-z0-9_-");
const DOTTED = after("A-Za-z0-9_.-");
const format = (kind: string, start: string, rest: string): Format => ({ kind, pattern: new RegExp(start + rest, "g") });

const AWS = "an AWS access key ID (AKIA…)";
const KNOWN: readonly Format[] = [
  // https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_identifiers.html#identifiers-prefixes
  // Without ASIA: those are temporary, and useless without a session token
  format(AWS, ALNUM, "AKIA([A-Z0-9]{16})(?![A-Za-z0-9])"),
  // https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/about-authentication-to-github
  format("a GitHub personal access token (ghp_…)", ALNUM, "ghp_([A-Za-z0-9]{36,})"),
  format("a GitHub personal access token (github_pat_…)", WORD, "github_pat_([A-Za-z0-9_]{60,})"),
  format("a GitHub OAuth token (gho_…)", ALNUM, "gho_([A-Za-z0-9]{36,})"),
  format("a GitHub App user token (ghu_…)", ALNUM, "ghu_([A-Za-z0-9]{36,})"),
  format("a GitHub App refresh token (ghr_…)", ALNUM, "ghr_([A-Za-z0-9]{36,})"),
  // Also ghs_<app>_<JWT>: https://github.blog/changelog/2026-10-02-stateless-github-app-installation-tokens-rolled-out/
  format("a GitHub App installation token (ghs_…)", WORD, "ghs_(?:[A-Za-z0-9]+_eyJ[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.)?([A-Za-z0-9_-]{36,})"),
  // https://docs.gitlab.com/security/tokens/#token-prefixes. Without the dots of a sentence at the end
  ...Object.entries({ glpat: "access", gldt: "deploy", glrt: "runner", glrtr: "runner", gljsrt: "runner", glcbt: "job", glptt: "trigger", glft: "feed", glimt: "incoming mail", glagent: "agent", glwt: "workspace", glsoat: "SCIM", glffct: "feature flags", glhcat: "health check" }).map(([prefix, name]) =>
    format(`a GitLab ${name} token (${prefix}-…)`, DOTTED, `${prefix}-([A-Za-z0-9_.-]{19,}[A-Za-z0-9_-])`)),
  format("a GitLab OAuth application secret (gloas-…)", DOTTED, "gloas-([A-Za-z0-9_.-]{19,}[A-Za-z0-9_-])"),
  // https://docs.slack.dev/authentication/tokens/
  ...Object.entries({ xoxb: "bot", xoxp: "user", xwfp: "workflow" }).map(([prefix, name]) => format(`a Slack ${name} token (${prefix}-…)`, WORD, `${prefix}-(?:[0-9]{9,}-){1,3}([A-Za-z0-9]{20,})`)),
  format("a Slack app-level token (xapp-…)", WORD, "xapp-[0-9]-[A-Z0-9]{8,}-[0-9]{9,}-([A-Za-z0-9]{32,})"),
  format("a Slack rotating token (xoxe…)", WORD, "xoxe(?:\\.xox[bp]|\\.xapp)?-[0-9]-([A-Za-z0-9]{60,})"),
  // "Your webhook URL contains a secret": https://docs.slack.dev/messaging/sending-messages-using-incoming-webhooks/
  format("a Slack webhook URL", "", "hooks\\.slack\\.com/(?:services|workflows|triggers)/[TE][A-Z0-9]{6,}/[A-Z0-9]{6,}/(?:[0-9]+/)?([A-Za-z0-9]{20,})"),
  // https://docs.stripe.com/keys. Not sk_test_, for a sandbox without money, and not pk_, which is made to be public
  format("a Stripe live secret key (sk_live_…)", ALNUM, "sk_(?:org_)?live_([A-Za-z0-9]{24,})"),
  format("a Stripe live restricted key (rk_live_…)", ALNUM, "rk_live_([A-Za-z0-9]{24,})"),
  // https://github.blog/security/announcing-npms-new-access-token-format/
  format("an npm access token (npm_…)", ALNUM, "npm_([A-Za-z0-9]{36,})"),
  // https://docs.pypi.org/api/secrets/
  format("a PyPI token (pypi-…)", WORD, "pypi-([A-Za-z0-9_-]{85,})"),
  // https://docs.cloud.google.com/docs/authentication/api-keys
  format("a Google API key (AIza…)", WORD, "AIza([A-Za-z0-9_-]{35})(?![A-Za-z0-9_-])"),
  // 69 characters: https://www.twilio.com/docs/sendgrid/ui/account-and-settings/api-keys
  format("a SendGrid API key (SG.…)", DOTTED, "SG\\.([A-Za-z0-9_-]{16,32}\\.[A-Za-z0-9_-]{32,64})(?![A-Za-z0-9_-])"),
  // https://docs.digitalocean.com/reference/api/reference/droplets/
  format("a DigitalOcean token (do…_v1_…)", ALNUM, "do[por]_v1_([a-f0-9]{40,})"),
  // https://shopify.dev/docs/apps/build/authentication-authorization/access-tokens has two of them, and Shopify's own search for leaks all:
  // https://github.com/Shopify/cli/blob/main/packages/app/src/cli/services/app-security-engine/rules/secret-rules.ts
  format("a Shopify token (shp…_…)", WORD, "shp(?:at|ca|pa|ss|rt|sb|tka|ua)_([A-Za-z0-9_-]{32,})"),
  // https://developer.hashicorp.com/vault/docs/concepts/tokens
  format("a HashiCorp Vault token (hv….…)", DOTTED, "hv[sbr]\\.([A-Za-z0-9_-]{24,})"),
  // https://huggingface.co/docs/hub/security-tokens
  format("a Hugging Face token (hf_…)", WORD, "hf_(?:oauth_)?([A-Za-z0-9]{30,})"),
  // https://platform.claude.com/docs/en/manage-claude/admin-api-keys
  format("an Anthropic API key (sk-ant-…)", WORD, "sk-ant-[a-z]{3,8}[0-9]{2}-([A-Za-z0-9_-]{40,})"),
  // The part in the middle is "OpenAI" in Base64: https://docs.gitguardian.com/secrets-detection/secrets-detection-engine/detectors/specifics/openai_apikey
  format("an OpenAI API key (sk-…)", WORD, "sk-([A-Za-z0-9_-]{16,}T3BlbkFJ[A-Za-z0-9_-]{16,})"),
  // https://learn.microsoft.com/azure/storage/common/storage-configure-connection-string
  format("an Azure Storage account key", "", "AccountKey=([A-Za-z0-9+/]{86}==)"),
];

/** Parts of values that vendors have in their own documentation, or that their tools have for everyone. In pieces, as a whole one looks like a leak to others. */
const PUBLISHED: readonly string[] = [
  "SyDaGmWKa4JsXZ" + "-HjGw7ISLn", // Google's page about API keys
  "CvmS4c0DPTvHv5" + "eJgXWMJg9r", // Vault's page about tokens
  "Eby8vdM02xNOcq" + "FlqUwJPLlm", // the storage emulator of Azure
  "16C7e42F292c69" + "12E7710c", // GitHub's reference of its REST API
  // RFC 6749, OAuth 2.0: the access token, the refresh token and the two passwords of the client
  "2YotnFZFEjr1zC" + "sicMWpAA",
  "tGzv3JOkF0XG5Q" + "x2TlKWIA",
  "gX1fB" + "at3bV",
  "7Fjfp0ZBr1KtDR" + "bnfVdmIw",
];

/** RFC 7468 and what OpenSSH and PGP write. */
const PRIVATE_KEY = /-----BEGIN (?:[A-Z0-9]{1,20} ){0,3}PRIVATE KEY(?: BLOCK)?-----/g;
const MOST_OF_A_KEY = 1000;
/** RFC 7519, signed: the shortest signature, of HS256, has 43 characters. The other parts begin with `{"`, or with `{` and a space or line end. */
const JWT = new RegExp(`${WORD}(e[wy][A-Za-z0-9_-]{11,})\\.(e[wy][A-Za-z0-9_-]{5,})\\.([A-Za-z0-9_-]{43,})`, "g");
/** Base64 has `/`, `+` and `=`, which are encoded in a URL. */
const ENCODED = "%(?:2[BF]|3D)";
/** RFC 6750 and RFC 7617. In a URL, the space is `%20` or `+`. */
const SPACE = "(?:[ \\t+]|%20){1,5}";
const BEARER = new RegExp(`${ALNUM}Bearer${SPACE}((?:[A-Za-z0-9._~+/-]|${ENCODED}){20,}={0,2})`, "gi");
const BASIC = new RegExp(`${ALNUM}Basic${SPACE}((?:[A-Za-z0-9+/]|${ENCODED}){8,}={0,2})`, "gi");
/** RFC 3986, 3.2.1. The host can be a placeholder, or be left out. The digest of a container image comes after its name and tag: `docker://node:20@sha256:…`. */
const USER = /:\/\/([^\s/?#:@"'<>`\\]{0,200}):([^\s/?#@"'<>`\\]{1,200})@(?=[A-Za-z0-9[${<%/_(:])(?!sha(?:256|512):)/g;
/** In HTML, `&` is `&amp;`. After a login, a token can come after `#`. */
const QUERY = new RegExp(`[?&#](?:amp;|#38;)?(access_?token|auth_?token|api_?token|refresh_?token|private_?token|token|api[_-]?key|client_?secret|secret|password)=((?:[A-Za-z0-9._~+/-]|${ENCODED}){20,})`, "gi");
/** What these have can also be a hash. */
const VAGUE = /^(?:token|secret|password)$/i;

/** Most values have none of these. Then only a password in a URL is looked for: thousands of values have a URL and nothing else. */
const ANY = /AKIA|gh[pousr]_|github_pat_|gl[a-z]{2,6}-|xox|xapp-|xwfp-|hooks\.slack|_live_|npm_|pypi-|AIza|SG\.|_v1_|shp|hv[sbr]\.|hf_|sk-|AccountKey=|PRIVATE KEY|\.e[wy]|bearer|basic|[?&#](?:amp;|#38;)?[a-z_-]{5,13}=/i;

/** JSON in a text: PHP writes `\/` for `/`, and Go `\u0026` for `&`. Printable ASCII, with any number of backslashes. */
const ESCAPED = /(?<!\\)\\+(?:\/|u00([2-6][0-9a-f]|7[0-9a-e]))/gi;

/** The credentials in a text, each place once: what is known best comes first. */
export function findSecrets(text: string): readonly SecretHit[] {
  if (!text.includes("\\")) return findIn(text);
  /** Where each escape ends: in the text without them, and how much longer the text is up to there. */
  const ends: { readonly at: number; readonly more: number }[] = [];
  let more = 0;
  const plain = text.replace(ESCAPED, (escape, code: string | undefined, start: number) => {
    const at = start - more + 1;
    more += escape.length - 1;
    ends.push({ at, more });
    return code === undefined ? "/" : String.fromCharCode(Number.parseInt(code, 16));
  });
  if (more === 0) return findIn(text);
  let next = 0;
  const original = (at: number): number => {
    while (next < ends.length && (ends[next] as { at: number }).at <= at) next++;
    return at + (ends[next - 1]?.more ?? 0);
  };
  // In the order of the text, and none is inside another
  return findIn(plain).map((h) => ({ ...h, start: original(h.start), end: original(h.end) }));
}

function findIn(text: string): readonly SecretHit[] {
  if (text.length < 12) return [];
  const isUrlOnly = !ANY.test(text);
  if (isUrlOnly && !text.includes("://")) return [];
  const hits: SecretHit[] = [];
  const add = (rule: SecretRule, kind: string, start: number, end: number): void => {
    hits.push({ rule, kind, start, end });
  };
  if (!isUrlOnly) {
    const isSigned = signedParts(text);
    for (const { kind, pattern } of KNOWN) for (const m of text.matchAll(pattern)) if (!isMadeUp(m[1] as string) && !(kind === AWS && SIGNER.test(text.slice(Math.max(0, m.index - 16), m.index)) && isSigned(m.index))) add("known-token", kind, m.index, m.index + m[0].length);
    for (const m of text.matchAll(PRIVATE_KEY)) if (hasKeyMaterial(text, m.index + m[0].length)) add("private-key", "a private key", m.index, m.index + m[0].length);
    for (const m of text.matchAll(JWT)) if (isRealJwt(m[1] as string, m[2] as string, m[3] as string)) add("jwt", "a signed JSON Web Token (JWT)", m.index, m.index + m[0].length);
    for (const m of text.matchAll(BASIC)) {
      const kind = kindOfBasic(unescaped(m[1] as string));
      if (kind !== undefined) add("authorization-header", kind, m.index, m.index + m[0].length);
    }
    for (const m of text.matchAll(BEARER)) if (isRandom(tokenOf(m[1] as string))) add("authorization-header", "a bearer token", m.index, m.index + m[0].length);
  }
  for (const m of text.matchAll(USER)) if (isPassword(unescaped(m[2] as string), unescaped(m[1] as string))) add("url-credentials", "a password in a URL", m.index, m.index + m[0].length);
  if (!isUrlOnly) for (const m of text.matchAll(QUERY)) {
    const value = tokenOf(m[2] as string);
    if (isRandom(value) || (!VAGUE.test(m[1] as string) && isHexKey(value))) add("url-credentials", "a token in the query of a URL", m.index, m.index + m[0].length);
  }
  if (hits.length < 2) return hits;
  // `Bearer ghp_…` is one credential: the first in the list above says more about it. Sorted, each only has to be compared with its neighbour
  const order = new Map(hits.map((h, i) => [h, i]));
  const kept: SecretHit[] = [];
  for (const h of [...hits].sort((a, b) => a.start - b.start || a.end - b.end)) {
    const last = kept.at(-1);
    if (last === undefined || last.end <= h.start) kept.push(h);
    else if ((order.get(h) as number) < (order.get(last) as number)) kept[kept.length - 1] = h;
  }
  return kept;
}

/** Without `%2F` and the like. `%DB_PASSWORD%` stays as it is. */
function unescaped(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** A token, without the full stop of the sentence. With `...`, it was cut short. */
const tokenOf = (text: string) => unescaped(text).replace(/(?<!\.)\.$/, "");

/** A signed request or URL has the ID of a key to say whose signature it is. Without a signature, the secret key can be next to it. */
const SIGNER = /(?:Credential|AccessKeyId)(?:=|%3D)$/i;
const SIGNATURE = /Signature(?:=|%3D)/i;
/** Where a URL or header ends: at a quote, or at a space that isn't next to what separates its parameters. */
const BREAK = /["'`<>]|(?<![\s,&?]|\\[nrt])(?:\s|\\[nrt])+(?![\s&]|\\[nrt])/g;

/** Whether the URL or header at a place has a signature. Asked in the order of the text, so that it is read once: it can have thousands of IDs. */
function signedParts(text: string): (at: number) => boolean {
  let end = 0;
  let isSigned = false;
  return (at) => {
    while (end <= at) {
      const start = end;
      BREAK.lastIndex = start;
      end = BREAK.exec(text) === null ? text.length : BREAK.lastIndex;
      isSigned = SIGNATURE.test(text.slice(start, end));
    }
    return isSigned;
  };
}

const PLACEHOLDER = /example|sample|placeholder|your|dummy|fake|redacted|change_?me|secret|token|passw|insert|replace|testtest|not_?real|x{4}|\*{3}|\.{3}|(.)\1{4}|qwert/i;
const COUNTING = /01234|12345|23456|34567|45678|56789|abcde|bcdef|98765|87654|76543|65432|54321/i;

const isPublished = (text: string) => PUBLISHED.some((p) => text.includes(p));

/** Text that stands for a credential: `xxxx`, `YOUR_TOKEN`, `1234567890abcdef`, a word, or what a vendor's documentation has. */
function isMadeUp(random: string): boolean {
  if (PLACEHOLDER.test(random) || isCounting(random) || isPublished(random)) return true;
  // An AWS key has 16 characters of 32, and one in 30 has no digit
  if (random.length >= 20 && (isReadable(random) || (!/[0-9]/.test(random) && (random === random.toLowerCase() || random === random.toUpperCase())))) return true;
  return entropy(random) < (random.length < 20 ? 2.7 : 3);
}

/** `12345`, and also `a1b2c3d4e5`, whose letters and digits each count up. */
const isCounting = (text: string) =>
  COUNTING.test(text) || (/^(?:[0-9][A-Za-z]|[A-Za-z][0-9]){4}/.test(text) && [/[^0-9]+/g, /[^A-Za-z]+/g].some((others) => COUNTING.test(text.replace(others, ""))));

/** Words and numbers with something between them: `config-for-cluster1-prod2`, `AUTH_KEY`. A long random text that looks like that has fewer vowels. */
function isReadable(text: string): boolean {
  if (!/[\s_.,:~+-]/.test(text)) return false;
  const letters = text.replace(/[^A-Za-z]+/g, "");
  return text.split(/[\s_.,:~+-]+/).every((part) => /^(?:[0-9]*|[0-9]{0,2}[A-Za-z]+[0-9]{0,8})$/.test(part)) && !isMixedCase(letters) && (text.length < 20 || vowelsIn(letters) >= letters.length / 4);
}

const vowelsIn = (text: string) => text.replace(/[^aeiou]+/gi, "").length;

/** Bits for each character, by how often each one is there. Random text of 20 letters and digits has about 4, words have 3 to 3.5. */
function entropy(text: string): number {
  const count = new Map<string, number>();
  for (const c of text) count.set(c, (count.get(c) ?? 0) + 1);
  let bits = 0;
  for (const n of count.values()) bits -= (n / text.length) * Math.log2(n / text.length);
  return bits;
}

const HEX = /^(?:0x)?[0-9a-f-]+$/i;

/** For text without a known prefix. Hashes and UUIDs are random too, and are nearly always the ID of something. Of a JWT, its content says more. */
function isRandom(text: string): boolean {
  if (/^(?:eyJ|e[wy][A-Za-z0-9_-]+\.e[wy])/.test(text) || HEX.test(text) || isMadeUp(text) || entropy(text) < 3.5) return false;
  return isMixed(text);
}

/** Words with a number at the end change only once between letters and digits. */
const isMixed = (text: string) => (text.match(/[0-9](?=[A-Za-z])|[A-Za-z](?=[0-9])/g) ?? []).length >= 3;

/** Not a UUID, and not a few characters again and again. */
const isHexKey = (text: string) => /^[0-9a-f]{32,}$/i.test(text) && !/^(.{1,16})\1+$/.test(text) && !isMadeUp(text);

const LEET: Readonly<Record<string, string>> = { "@": "a", "4": "a", "0": "o", "1": "i", "!": "i", "3": "e", $: "s", "5": "s", "7": "t" };
const WEAK = /passwor[dt]|passwd|pass|pwd|root|postgres|secret|example|sample|changeme|change|admin|user|test|demo|your|token|apikey|api_key|placeholder|letmein|welcome|foobar|hunter|sesame/g;
const FILLER = /x{3}|\*{2}|\.{3}|(.)\1{3}|qwert/;

/** Whether it can be the password of someone, and not a word that stands for one. */
function isPassword(text: string, user: string): boolean {
  if (text.length < 8 || /[{}<>[\]]|\$\(|^\$\w+$|^%\w+%$|%7b|%3c/i.test(text) || isPublished(text)) return false;
  const plain = text.toLowerCase();
  // The name of the user, also with a number
  if (plain.startsWith(user.toLowerCase()) && /^[0-9]*$/.test(plain.slice(user.length))) return false;
  const read = plain.replace(/[@401!3$57]/g, (c) => LEET[c] as string);
  if (FILLER.test(plain) || FILLER.test(read) || isCounting(text)) return false;
  // A random one can have such a word in it, as in `compass`. Then enough must be left without the word
  const [a, b] = [plain, read].map((t) => t.replace(WEAK, (word) => "\0".repeat(word.length))) as [string, string];
  const rest = text.split("").filter((_, i) => a[i] !== "\0" && b[i] !== "\0").join("");
  if (rest.length < text.length) return isRandomRest(rest);
  if (/^[A-Za-z]+$/.test(text)) return isMixedCase(text);
  // `Summer2026` can be one, `some-value` and `AUTH_KEY_1` stand for one
  return /[A-Za-z]/.test(text) && !isReadable(text) && entropy(text) >= 2.5;
}

/** What is left of a password without its weak words. Not `-db1-node2`, where digits only end words, and not `1a2b3c4d`. */
function isRandomRest(text: string): boolean {
  if (text.length < 8 || entropy(text) < 2.8) return false;
  if (/1234/.test(text.replace(/[^0-9]+/g, "")) || /abcd/i.test(text.replace(/[^A-Za-z]+/g, ""))) return false;
  return isMixedCase(text) || (isMixed(text) && (text.match(/[0-9](?=[A-Za-z])/g) ?? []).length >= 2);
}

/** Only letters, and random: parts such as `My`, `Shop` and `Database` are short on average, or have few vowels. */
function isMixedCase(text: string): boolean {
  if (!/^[A-Za-z]{10,}$/.test(text) || !/[a-z]/.test(text) || entropy(text) < 3) return false;
  const part = text.length / (text.match(/[A-Z]?[a-z]+|[A-Z]+/g) ?? []).length;
  return part < 2.6 || (part < 3.5 && vowelsIn(text) <= text.length / 5);
}

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** Decoded, if it is text. For both alphabets of Base64. */
function decoded(base64: string): string | undefined {
  const out: string[] = [];
  let bits = 0;
  let count = 0;
  for (const c of base64) {
    if (c === "=") break;
    const value = BASE64.indexOf(c === "-" ? "+" : c === "_" ? "/" : c);
    if (value === -1) return undefined;
    bits = ((bits << 6) | value) & 0xffff;
    count += 6;
    if (count >= 8) out.push(String.fromCharCode((bits >> (count -= 8)) & 0xff));
  }
  const text = out.join("");
  return /^[\x20-\xff\s]*$/.test(text) ? text : undefined;
}

/** What is sent as the password if the user is a key: nothing, or a word that says so. */
const NO_PASSWORD = /^(?:x|-|_|none|unused|api_token|x-oauth-basic)?$/i;

/** `user:password`, a known token as either of the two, or a random one as the user and no password. */
function kindOfBasic(base64: string): string | undefined {
  const text = decoded(base64);
  const colon = text?.indexOf(":") ?? -1;
  if (text === undefined || colon === -1 || !/^[\x20-\x7e]+$/.test(text)) return undefined;
  const [user, password] = [text.slice(0, colon), text.slice(colon + 1)];
  const known = KNOWN.find(({ pattern }) => [...text.matchAll(pattern)].some((m) => !isMadeUp(m[1] as string)));
  if (known !== undefined) return `${known.kind}, encoded for Basic authentication`;
  return isPassword(password, user) || (NO_PASSWORD.test(password) && isRandom(user)) ? "a user name and password for Basic authentication" : undefined;
}

/** The token of jwt.io, those of the RFCs, and others whose content says that they are examples. */
const MADE_JWT = /1234567890|John ?Doe|Jane ?Doe|"joe"|(?<![a-z0-9])(?:example|placeholder|foo|dummy)(?![a-z0-9])/i;

function isRealJwt(header: string, payload: string, signature: string): boolean {
  if (!/"alg"\s*:\s*"(?!none)/i.test(decoded(header) ?? "")) return false;
  const claims = decoded(payload);
  return claims !== undefined && claims.trimEnd().endsWith("}") && !MADE_JWT.test(claims) && !isMadeUp(signature.slice(0, 200));
}

/** Not `…` or a few characters, as in most descriptions. */
function hasKeyMaterial(text: string, start: number): boolean {
  // Another key would end it too, so each part of the text is read once
  const end = text.indexOf("-----", start);
  // Where it is cut, half of an escape can be left
  const first = end !== -1 && end - start <= MOST_OF_A_KEY ? text.slice(start, end) : text.slice(start, start + MOST_OF_A_KEY).replace(/(?<!\\)\\+$/, "");
  const inside = first.replaceAll(/(?<!\\)\\+[nr]/g, "\n");
  // Without the headers that PGP and older files have. If the lines were joined, the key comes after them: its lines have 64 characters
  const body = inside.split("\n").map((line) => (line.includes(":") ? (/[A-Za-z0-9+/]{40}.*/.exec(line)?.[0] ?? "") : line)).join("").replace(/\s+/g, "");
  // The parameters of a curve have many zeros
  if (body.replace(/(.)\1{9,}/g, "").length < body.length / 2) return false;
  return body.length >= 60 && /^[A-Za-z0-9+/=]+$/.test(body) && !/example|placeholder|your/i.test(body) && entropy(body) >= 4;
}
