/**
 * `apiward:secrets` and rules with `secret`. Every credential here is made when the test runs, from a prefix and random
 * characters: a whole one in this file would look like a leak to others that search for them.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { graphqlPack } from "@apiward/format-graphql";
import { openapiPack } from "@apiward/format-openapi";
import { check, compileRules, createBaseline, formatJson, formatJunit, formatSarif, formatText, MemoryHost, parseBaseline, parseJson, secretRules, type Baseline, type Issue } from "../src/index.ts";
import { findSecrets } from "../src/secrets/formats.ts";

const LOWER = "abcdefghijklmnopqrstuvwxyz";
const DIGITS = "0123456789";
const ALL = LOWER + LOWER.toUpperCase() + DIGITS;
let seed = 7;
const random = (length: number, chars = ALL) => Array.from({ length }, () => chars[(seed = (seed * 48271) % 2147483647) % chars.length]).join("");
const base64 = (text: string) => Buffer.from(text).toString("base64");
const url64 = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
const jwt = (claims: object, header: object = { alg: "HS256", typ: "JWT" }) => [url64(header), url64(claims), random(43)].join(".");
const key = (label: string, body = [1, 2, 3, 4].map(() => random(64)).join("\n")) => ["-----BEGIN ", label, "PRIVATE KEY-----\n", body, "\n-----END ", label, "PRIVATE KEY-----"].join("");
const kinds = (text: string) => findSecrets(text).map((h) => `${h.rule}: ${h.kind}`);

const KNOWN: Readonly<Record<string, () => string>> = {
  "an AWS access key ID": () => "AKIA" + random(16, "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"),
  "a GitHub personal access token (ghp_…)": () => "ghp_" + random(36),
  "a GitHub personal access token (github_pat_…)": () => "github_pat_" + random(22) + "_" + random(59),
  "a GitHub OAuth": () => "gho_" + random(36),
  "a GitHub App user": () => "ghu_" + random(36),
  "a GitHub App refresh": () => "ghr_" + random(76),
  "a GitHub App installation token (ghs_…)": () => "ghs_" + random(36),
  "a GitLab access": () => "glpat-" + random(20),
  "a GitLab deploy": () => "gldt-" + random(20),
  "a GitLab job": () => "glcbt-" + "64_" + random(20),
  "a GitLab OAuth application": () => "gloas-" + random(64, "abcdef" + DIGITS),
  "a Slack bot": () => "xoxb-" + random(12, DIGITS) + "-" + random(13, DIGITS) + "-" + random(24),
  "a Slack app-level": () => "xapp-1-A" + random(10, "BCDEFGH" + DIGITS) + "-" + random(13, DIGITS) + "-" + random(64, "abcdef" + DIGITS),
  "a Slack webhook": () => "https://hooks.slack" + ".com/services/T" + random(8, "ABCDEFGH" + DIGITS) + "/B" + random(8, "ABCDEFGH" + DIGITS) + "/" + random(24),
  "a Stripe live secret": () => "sk_" + "live_" + random(24),
  "a Stripe live restricted": () => "rk_" + "live_" + random(99),
  "an npm": () => "npm_" + random(36),
  "a PyPI": () => "pypi-" + random(120),
  "a Google": () => "AIza" + random(35),
  "a SendGrid": () => "SG." + random(22) + "." + random(43),
  "a DigitalOcean": () => "dop_v1_" + random(64, "abcdef" + DIGITS),
  "a Shopify": () => "shpat_" + random(32, "abcdef" + DIGITS),
  "a Shopify token (shp…_…)": () => "shpca_" + random(32, "abcdef" + DIGITS),
  "a HashiCorp": () => "hvs." + random(24),
  "a Hugging Face": () => "hf_" + random(34),
  "an Anthropic": () => "sk-ant-" + "api03-" + random(95),
  "an OpenAI": () => "sk-proj-" + random(40) + "T3Blbk" + "FJ" + random(40),
  "an Azure": () => "DefaultEndpointsProtocol=https;AccountName=shop;AccountKey=" + random(86) + "==",
};

describe("what a credential is", () => {
  it("tokens with a known prefix, alone, in a sentence, after an escape and in a URL", () => {
    for (const [name, make] of Object.entries(KNOWN)) {
      // Not only one: with some random text a rule could be wrong now and then
      for (let i = 0; i < 50; i++) {
        const token = make();
        for (const text of [token, `Use ${token}, or ask us.`, `curl -H 'X: a'\\n${token}`, `{"a":"${token}"}`]) {
          const found = kinds(text);
          assert.equal(found.length, 1, `${name} ${i}: ${found}`);
          assert.ok(found[0]?.startsWith(`known-token: ${name}`), `${name}: ${found}`);
        }
      }
    }
    assert.match(kinds(`https://a.example.com/?key%3D${"ghp_" + random(36)}`)[0] ?? "", /ghp_/);
    // The new form, with the number of the app and a JWT
    assert.deepEqual(kinds("ghs_" + "123456_" + jwt({ iss: "github" })), ["known-token: a GitHub App installation token (ghs_…)"]);
  });

  it("private keys, signed JWTs, Authorization values and passwords in URLs", () => {
    for (const label of ["", "RSA ", "EC ", "OPENSSH ", "ENCRYPTED "]) assert.deepEqual(kinds(key(label)), ["private-key: a private key"], label);
    assert.deepEqual(kinds(key("").replaceAll("\n", "\\n")), ["private-key: a private key"]);
    assert.deepEqual(kinds(jwt({ sub: "u-82", exp: 1 })), ["jwt: a signed JSON Web Token (JWT)"]);
    assert.deepEqual(kinds(`Authorization: Bearer ${jwt({ sub: "u-82" })}`), ["jwt: a signed JSON Web Token (JWT)"]);
    assert.deepEqual(kinds(`curl -H "authorization: bearer ${"k7" + random(30)}"`), ["authorization-header: a bearer token"]);
    assert.deepEqual(kinds(`Bearer ${"ghp_" + random(36)}`), ["known-token: a GitHub personal access token (ghp_…)"]);
    assert.deepEqual(kinds(`Basic ${base64("anna:" + "vK8#" + "mq2Zr")}`), ["authorization-header: a user name and password for Basic authentication"]);
    assert.match(kinds(`Basic ${base64(`${"sk_" + "live_" + random(24)}:`)}`)[0] ?? "", /a Stripe live secret key .*Basic/);
    assert.deepEqual(kinds("postgres://anna:" + "vK8mq2Zr" + "@db.shop.internal:5432/a"), ["url-credentials: a password in a URL"]);
    assert.deepEqual(kinds("redis://:" + "vK8mq2Zr" + "@cache:6379"), ["url-credentials: a password in a URL"]);
    assert.deepEqual(kinds(`https://a.com/x?page=1&api_key=${"a1B2" + random(24)}`), ["url-credentials: a token in the query of a URL"]);
  });

  it("not placeholders, words, what vendors have in their documentation, hashes, IDs and keys for tests", () => {
    const none = [
      "AKIAIOSFODNN7" + "EXAMPLE", "ghp_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx", "ghp_" + "1234567890".repeat(4), "ghp_" + "yourtokenhere".repeat(3), "sk_" + "live_...", "sk_" + "live_" + "a".repeat(24),
      "sk_" + "test_" + random(24), "pk_" + "test_" + random(24), "pk_" + "live_" + random(24), "ASIA" + random(16, "ABCDEFGH234567"), "npm_config_registry_of_the_whole_company_x",
      "X-Amz-Credential=" + "AKIA" + random(16, "ABCDEFGH234567") + "%2F20260101&X-Amz-Signature=" + random(64, "abcdef" + DIGITS), "https://b.s3.amazonaws.com/a?AWSAccessKeyId=" + "AKIA" + random(16, "ABCDEFGH234567") + "&Signature=a%3D",
      "docker://node:20-alpine3.19" + "@sha256:" + random(64, "abcdef" + DIGITS), "docker://node:20-alpine3.19" + "@sha512:" + random(128, "abcdef" + DIGITS), "https://{user}:{password}@{host}", "https://$USER:$PASSWORD@$HOST",
      ...["foo", "dummy", "example", "placeholder", "a foo.", "foo@bar.com", "https://foo.com/a"].map((sub) => jwt({ sub })), jwt({ foo: "bar" }),
      "https://a.com?a=1&amp;token=YOUR_ACCESS_TOKEN_GOES_HERE", "hvs.CvmS4c0DPTvHv5" + "eJgXWMJg9r", "^ghp_[A-Za-z0-9]{36}$",
      "Bearer <token>", "Bearer YOUR_API_KEY", "Bearer ${TOKEN}", "Bearer ***", "Bearer authentication-with-a-token", "Bearer 7c9e6679-7425-40de-944b-e07fc1f90ae7", "Bearer 9e107d9d372bb6826bd81d3542a419d6",
      "Bearer " + "d7a8fbb307d7809469ca9abcb0082e4f8d5651e46d3cdb762d02d0bf37c9e592", "basic authentication is required", "Basic " + base64("Aladdin:open sesame"), "Basic " + base64("user:password"), "Basic " + base64("demo:p@55w0rd"), "Basic information",
      jwt({ sub: "1234567890", name: "John Doe", iat: 1516239022 }), jwt({ iss: "joe" }), jwt({ iss: "https://id.example.com" }), jwt({ sub: "u" }, { alg: "none" }), "eyJhbGciOi...",
      "-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----", "-----BEGIN PRIVATE KEY-----", key("", "MIIEvQIBADANBg..."), key("PUBLIC ").replaceAll("PRIVATE ", ""),
      "https://user:password@example.com", "https://{user}:{password}@example.com", "https://<user>:<password>@a.com", "postgres://postgres:postgres@localhost", "https://a.com:8080/@scope", "mailto:anna@example.com", "http://$USER:$PASSWORD@a.com",
      "https://a.com?token=abc", "https://a.com?access_token=YOUR_ACCESS_TOKEN_GOES_HERE", "https://a.com?token=" + "a1b2c3d4e5f6".repeat(3).slice(0, 32), "https://a.com?sort=" + random(30),
      "sha256-" + base64(random(32)), "sha512-" + base64(random(64)),
    ];
    for (const text of none) assert.deepEqual(kinds(text), [], text.slice(0, 40));
  });
});

describe("credentials next to what looks harmless", () => {
  const password = "vK8mq2" + "Zr";
  const isPassword = ["url-credentials: a password in a URL"];

  it("a JWT whose claims have a word such as foo as a part of another one", () => {
    for (const scope of ["food:read", "seafood", "dummyload:read", "counterexamples", "placeholders2"]) assert.deepEqual(kinds(jwt({ sub: "u-82", scope })), ["jwt: a signed JSON Web Token (JWT)"], scope);
  });

  it("a password in a URL whose host is a placeholder", () => {
    for (const host of ["${DB_HOST}", "{host}", "<host>", "%DB_HOST%", "$HOST", "[::1]", "sha256.example.com"]) assert.deepEqual(kinds(`postgres://anna:${password}@${host}/a`), isPassword, host);
  });

  it("the ID of an AWS key after its name, unless there is a signature", () => {
    const id = "AKIA" + random(16, "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567");
    for (const before of ["AccessKeyId=", "AWSAccessKeyId=", "Credential="]) {
      assert.deepEqual(kinds(`${before}${id}&SecretAccessKey=abc`), ["known-token: an AWS access key ID (AKIA…)"], before);
      assert.deepEqual(kinds(`${before}${id}/20260101/a, Signature=abc`), [], before);
    }
    assert.deepEqual(kinds(`Signature=abc, key ${id}`), ["known-token: an AWS access key ID (AKIA…)"]);
  });

  it("webhooks of Slack's workflows and triggers, which have a number before the secret", () => {
    const [team, id] = ["T" + random(8, "ABCDEFGH" + DIGITS), "A" + random(8, "ABCDEFGH" + DIGITS)];
    for (const path of [`workflows/${team}/${id}/${random(18, DIGITS)}/${random(24)}`, `workflows/${team}/${id}/${random(24)}`, `triggers/${team}/${random(13, DIGITS)}/${random(32, "abcdef" + DIGITS)}`, `triggers/E${team.slice(1)}/${random(13, DIGITS)}/${random(32, "abcdef" + DIGITS)}`])
      assert.deepEqual(kinds("https://hooks.slack" + `.com/${path}`), ["known-token: a Slack webhook URL"], path.split("/")[0]);
  });

  it("a token in a query that is written as HTML", () => {
    for (const and of ["&amp;", "&#38;"]) assert.deepEqual(kinds(`see a.com/x?a=1${and}access_token=${"a1B2" + random(24)}`), ["url-credentials: a token in the query of a URL"], and);
  });
});

describe("what is easy to take for something else", () => {
  const PRIVATE = ["private-key: a private key"];
  const URL_PASSWORD = ["url-credentials: a password in a URL"];
  const QUERY_TOKEN = ["url-credentials: a token in the query of a URL"];
  const BASIC = ["authorization-header: a user name and password for Basic authentication"];
  const AWS_ID = ["known-token: an AWS access key ID (AKIA…)"];
  const HEX = "abcdef" + DIGITS;

  it("passwords in the URLs of examples: common words, and the name of the user with a number", () => {
    for (const [user, password] of [["app", "pass1234"], ["app", "P@ss1234"], ["postgres", "postgres123"], ["app", "postgres123"], ["root", "root1234"], ["app", "root1234"], ["shopware", "shopware2026"], ["Shopware", "shopware1"]])
      assert.deepEqual(kinds(`postgres://${user}:${password}@localhost/db`), [], `${user} ${password}`);
    assert.deepEqual(kinds("postgres://anna:" + "anna-vK8" + "mq2Zr@localhost/db"), URL_PASSWORD);
  });

  it("the tokens and the clients of RFC 6749", () => {
    // Sections 2.3.1, 4.1.3, 4.1.4 and 6
    const [access, refresh, secret, other] = ["2YotnFZFEjr1" + "zCsicMWpAA", "tGzv3JOkF0XG" + "5Qx2TlKWIA", "gX1fBa" + "t3bV", "7Fjfp0ZBr1Kt" + "DRbnfVdmIw"];
    for (const text of [`Bearer ${access}`, `?access_token=${access}`, `Bearer ${refresh}`, `?refresh_token=${refresh}`, `?client_secret=${other}`, `https://s6BhdRkqt3:${secret}@a.com`, ...[secret, other].map((s) => `Basic ${base64(`s6BhdRkqt3:${s}`)}`)]) assert.deepEqual(kinds(text), [], text.slice(0, 20));
  });

  it("the ID of an AWS key, with a signature somewhere else in the text", () => {
    const [id, signature] = ["AKIA" + random(16, "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"), "Signature=" + random(64, HEX)];
    const leaked = `AccessKeyId=${id}`;
    for (const text of [`${leaked}\nSecretAccessKey=abc\n\nhttps://a.com/?${signature}`, `See https://a.com/?${signature} and ${leaked}`, `${leaked}\\nhttps://a.com/?${signature}`, `{"a":"${leaked}","b":"${signature}"}`, `Credential=${id} is ours. ${signature}`]) assert.deepEqual(kinds(text), AWS_ID, text.replaceAll(id, "ID"));
    // One request, also when it is written on several lines
    for (const text of [`https://a.com/?${signature}&${leaked}`, `https://a.com/?${leaked}&amp;${signature}`, `https://a.com/?Action=A\n  &${leaked}\n  &${signature}`, `https://a.com/?Action=A&\n${leaked}&\n${signature}`, ...[" ", "\n", "\\n  "].map((space) => `AWS4-HMAC-SHA256 Credential=${id}/20260101/eu-west-1/s3/aws4_request,${space}SignedHeaders=host;x-amz-date,${space}${signature}`)]) assert.deepEqual(kinds(text), [], text.replaceAll(id, "ID"));
  });

  it("hexadecimal keys in a query, if the name says that it is a key", () => {
    for (let i = 0; i < 20; i++) {
      // Not only one: a few random ones do have what a made-up one has
      const keys = [32, 40, 64].map((length) => "7c9" + random(length - 3, HEX));
      for (const name of ["api_key", "apikey", "client_secret", "access_token"]) assert.ok(keys.filter((k) => kinds(`https://a.com/x?${name}=${k}`).join() === QUERY_TOKEN.join()).length >= 2, `${name} ${i}`);
      for (const name of ["token", "secret", "password"]) for (const k of keys) assert.deepEqual(kinds(`https://a.com/x?${name}=${k}`), [], name);
    }
    for (const value of ["a".repeat(32), "0".repeat(40), "0123456789abcdef".repeat(2), "fedcba9876543210".repeat(2), "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6", "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d", "deadbeef".repeat(4), "3f2a9c1b".repeat(4), "7c9e6679-7425-40de-944b-e07fc1f90ae7", "7c9e6679742540de944b"]) assert.deepEqual(kinds(`https://a.com/x?api_key=${value}`), [], value);
  });

  it("Authorization values after an escape, and with an encoded space", () => {
    const [bearer, basic] = ["k7" + random(30), base64("anna:" + "vK8#" + "mq2Zr")];
    for (const before of ["", "a\\n", "a\\t", "Authorization%3A%20", "Authorization%3D", "Authorization="]) for (const space of [" ", "%20", "+"]) {
      assert.deepEqual(kinds(`${before}Bearer${space}${bearer}`), ["authorization-header: a bearer token"], before + space);
      assert.deepEqual(kinds(`${before}Basic${space}${basic}`), ["authorization-header: a user name and password for Basic authentication"], before + space);
    }
    assert.deepEqual(kinds(`forbearer ${bearer}`), []);
  });

  it("private keys with headers, in one line or escaped twice", () => {
    const body = [1, 2, 3, 4].map(() => random(64)).join("\n");
    const encrypted = `Proc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,${random(32, DIGITS + "ABCDEF")}\n\n${body}`;
    for (const [label, text] of [["PGP ", `Version: GnuPG v2.0.22 (GNU/Linux)\nComment: made by Anna <anna@a.com>\n\n${body}\n=${random(4)}`], ["RSA ", encrypted], ["", body]] as const) {
      const whole = key(label, text).replace("KEY-----\n", label === "PGP " ? "KEY BLOCK-----\n" : "KEY-----\n");
      for (const written of [whole, whole.replaceAll("\n", " "), whole.replaceAll("\n", "\\n"), whole.replaceAll("\n", "\\\\n"), whole.replaceAll("\n", "\\\\r\\\\n")]) assert.deepEqual(kinds(written), PRIVATE, `${label}${written.slice(30, 60)}`);
    }
    for (const text of ["Version: GnuPG v2 ... =abcd", "Proc-Type: 4,ENCRYPTED DEK-Info: AES-128-CBC,... MIIE...", `Comment: ${"the key goes here ".repeat(10)}`]) assert.deepEqual(kinds(key("RSA ", text)), [], text.slice(0, 20));
  });

  it("private keys after headers of any length, with any kind of line end", () => {
    // Whatever the first part that is read ends in: an escape, a line or the end of the key
    for (const lines of [14, 25]) {
      const body = Array.from({ length: lines }, () => random(64));
      for (const end of ["\n", "\r\n", "\\n", "\\r\\n", "\\\\n", "\\\\r\\\\n", " "]) for (let length = 0; length <= 130; length++) {
        const text = ["-----BEGIN PGP " + "PRIVATE KEY BLOCK-----", `Comment: ${"made by Anna for the shop ".repeat(6).slice(0, length)}`, "", ...body, "-----END PGP " + "PRIVATE KEY BLOCK-----"].join(end);
        assert.deepEqual(kinds(text), PRIVATE, `${lines} lines, ${JSON.stringify(end)}, ${length}`);
      }
    }
  });

  it("passwords of only letters, and not names, words and placeholders", () => {
    for (const password of ["vKqmZr" + "TwLpXs", "QzTbnW" + "kRfHgD"]) {
      assert.deepEqual(kinds(`postgres://anna:${password}@db.internal/a`), URL_PASSWORD);
      assert.deepEqual(kinds(`Basic ${base64(`anna:${password}`)}`), BASIC);
    }
    for (const password of ["MyCompanyDatabase", "PostgresDb", "AnnaSchmidt", "BlueElephantHouse", "correctHorseBatteryStaple", "MyAppDbPw", "DBPasswordHere", "SuperSecret", "ABCDEFGHIJKL", "aBcDeFgHiJkL", "AbCdAbCdAbCd", "verylongword", "12345678", "20261231", "YourPassWordHere"]) {
      assert.deepEqual(kinds(`postgres://anna:${password}@db.internal/a`), [], password);
      assert.deepEqual(kinds(`Basic ${base64(`anna:${password}`)}`), [], password);
    }
  });

  it("passwords that have a weak word, if enough that is random is left without it", () => {
    for (const password of ["compass-" + "7KqX2mVb", "Pass" + "7Kq2mVb9Tz", "test-" + "k3Vx9QmT2b", "Troot" + "5zK8qLw3Xv"]) assert.deepEqual(kinds(`postgres://anna:${password}@db.internal/a`), URL_PASSWORD, password.slice(0, 5));
    for (const password of ["pass-for-db2", "MyTestUser2026!", "SuperSecretPassw0rd2026", "test1user2demo3", "P@ssw0rd-P@ssw0rd1", "demo-user-2026-acme1", "pass-1a2b3c4d", "pass1a2b3c4d5e6f", "changeme-now-2026", "xxxx-7KqX2mVb9T", "your-api-key-v2-2026", "postgres-db1-node2-x3"]) assert.deepEqual(kinds(`postgres://anna:${password}@db.internal/a`), [], password);
  });

  it("a password with a space in it", () => {
    assert.deepEqual(kinds(`Basic ${base64("anna:" + "vK8 " + "mq2!")}`), BASIC);
  });

  it("a random user for Basic authentication only without a password", () => {
    const key = "k7V" + random(24) + "2b9";
    for (const password of ["", "x", "x-oauth-basic", "api_token"]) assert.deepEqual(kinds(`Basic ${base64(`${key}:${password}`)}`), BASIC, password);
    for (const password of ["YOUR_SECRET", "password", "client_secret", "secret", "<secret>", "xxxxxxxx"]) assert.deepEqual(kinds(`Basic ${base64(`${key}:${password}`)}`), [], password);
  });

  it("signed JWTs that were written with spaces and line ends", () => {
    const made = (space: string | number, claims: object) => [{ alg: "HS256" }, claims].map((part) => Buffer.from(typeof space === "string" ? `{${space}${JSON.stringify(part).slice(1)}` : JSON.stringify(part, null, space)).toString("base64url")).join(".") + "." + random(43);
    for (const space of [2, " ", "\t", "\r\n", "\n"]) {
      for (const before of ["", "Bearer ", "?access_token="]) {
        assert.deepEqual(kinds(before + made(space, { sub: "u-82" })), ["jwt: a signed JSON Web Token (JWT)"], JSON.stringify(space));
        assert.deepEqual(kinds(before + made(space, { sub: "1234567890", name: "John Doe" })), [], JSON.stringify(space));
      }
    }
  });

  it("GitLab tokens before an ellipsis", () => {
    for (const prefix of ["glpat-", "gloas-"]) {
      const token = prefix + "k7" + random(20);
      for (const dots of [".", "...", "....."]) assert.deepEqual(findSecrets(`Use ${token}${dots} Then`).map((h) => [h.start, h.end]), [[4, 4 + token.length]], prefix + dots);
      for (const text of [`${prefix}abc...`, `${prefix}k7Vb...`, `${prefix}${".".repeat(30)}`, `${prefix}k7Vb2${".".repeat(30)}`]) assert.deepEqual(kinds(text), [], text);
    }
  });
});

/**
 * Each kind of credential in each way in which it is written, and what isn't one in the same places. What is found or
 * left out for a kind has to hold for all of them: a new case belongs in one of these lists.
 */
describe("every kind, however it is written", () => {
  const HEX = "abcdef" + DIGITS;
  const inJson = (text: string) => JSON.stringify(text).slice(1, -1);
  /** Around a text that has a credential or none. */
  const WRITTEN: Readonly<Record<string, (text: string) => string>> = {
    "alone": (t) => t,
    "at the start": (t) => `${t} is what we use`,
    "at the end": (t) => `We use ${t}`,
    "before a full stop": (t) => `We use ${t}. Then go on`,
    "before a comma": (t) => `Use ${t}, or ask us`,
    "in brackets": (t) => `The value (${t}) is ours`,
    "in Markdown": (t) => `Use \`${t}\`: it works`,
    "in quotes": (t) => `Use '${t}'; it works`,
    "in several lines": (t) => `One\n${t}\nand more`,
    "escaped once": (t) => inJson(`One\n${t}\nand more`),
    "escaped twice": (t) => inJson(inJson(`One\n${t}\nand more`)),
    "in JSON in a text": (t) => JSON.stringify({ a: 1, value: t, b: [t.length] }),
    "in JSON in JSON": (t) => JSON.stringify({ body: JSON.stringify({ value: t }) }),
    "folded by YAML": (t) => `One\n${t}\nand more`.replaceAll("\n", " "),
    "in JSON of PHP": (t) => JSON.stringify({ a: "b/c", value: t }).replaceAll("/", "\\/"),
    "in JSON of PHP in JSON": (t) => JSON.stringify({ body: JSON.stringify({ a: "b/c", value: t }).replaceAll("/", "\\/") }),
    "in JSON of Go": (t) => JSON.stringify({ a: "<b>", value: `<b>${t}</b>` }).replaceAll("&", "\\u0026").replaceAll("<", "\\u003c").replaceAll(">", "\\u003e"),
    "in a curl command": (t) => `curl -X POST https://a.example.com/v1 \\\n  -H 'X-Value: ${t}' \\\n  -d '{}'`,
    "in HTML": (t) => `<p>Use <code>${t.replaceAll("&", "&amp;")}</code></p>`,
  };
  /** Where a value is that has no prefix of its own. A value is encoded where URLs need it. */
  const TOKEN_AT: Readonly<Record<string, (value: string) => string>> = {
    "Bearer": (v) => `Bearer ${v}`,
    "Bearer in a header": (v) => `Authorization: Bearer ${v}`,
    "Bearer in a URL": (v) => `Bearer%20${encodeURIComponent(v)}`,
    "query": (v) => `https://a.example.com/x?page=1&access_token=${encodeURIComponent(v)}`,
    "after a login": (v) => `https://a.example.com/x#access_token=${encodeURIComponent(v)}`,
    "query, not at the end": (v) => `https://a.example.com/x?api_key=${encodeURIComponent(v)}&page=1`,
  };
  const PASSWORD_AT: Readonly<Record<string, (value: string) => string>> = {
    ...Object.fromEntries(["db.internal:5432/a", "localhost", "/a?host=/cloudsql/p", "_redis:6379", "(host)/a", "tcp(host:3306)/a", ":6379", "[::1]/a", "{host}/a", "${HOST}/a"].map((host) => [`URL with ${host}`, (v: string) => `postgres://anna:${encodeURIComponent(v)}@${host}`])),
    "URL without a user": (v) => `redis://:${encodeURIComponent(v)}@cache:6379`,
    "Basic": (v) => `Basic ${base64(`anna:${v}`)}`,
    "Basic in a URL": (v) => `Basic%20${encodeURIComponent(base64(`anna:${v}`))}`,
  };
  const each = (places: Readonly<Record<string, (text: string) => string>>, value: string) => Object.entries(places).map(([place, at]) => [place, at(value)] as const);
  /** All that is wrong at once, so that one run shows it: what, and in which ways. */
  class Wrong {
    readonly #ways = new Map<string, Set<string>>();
    add(what: string, way: string): void {
      this.#ways.set(what, (this.#ways.get(what) ?? new Set()).add(way));
    }
    none(): void {
      const all = [...this.#ways].map(([what, ways]) => `${what}, ${ways.size === Object.keys(WRITTEN).length ? "in every way" : [...ways].join(", ")}`);
      assert.deepEqual(all.slice(0, 200), [], `${all.length} in all`);
    }
  }

  it("knows the place of one after escapes", () => {
    const token = "ghp_" + random(36);
    const link = `postgres://anna:${"k3x9" + random(4)}@db/a`;
    for (const escape of [(t: string) => t.replaceAll("/", "\\/"), (t: string) => t.replaceAll("/", "\\\\\\/"), (t: string) => t.replaceAll("/", "\\u002f").replaceAll("@", "\\u0040")]) {
      const text = `a/b ${escape(`x/y/${link}`)} and ${escape("c/")}${token}${escape("/d")} ${escape("/")}`;
      const found = findSecrets(text).map((h) => text.slice(h.start, h.end));
      assert.equal(found.length, 2);
      assert.ok(found[0] === escape(link).slice(escape("postgres").length, escape(link.slice(0, link.indexOf("@") + 1)).length), "the URL");
      assert.ok(found[1] === token, "the token");
    }
  });

  it("finds what is one", () => {
    const wrong = new Wrong();
    const expect = (what: string, rule: string, text: string) => {
      for (const [way, t] of each(WRITTEN, text)) {
        const found = findSecrets(t).map((h) => h.rule);
        if (found.length !== 1 || found[0] !== rule) wrong.add(`${what}: ${found.join() || "nothing"}`, way);
      }
    };
    for (let i = 0; i < 5; i++) {
      for (const [name, make] of Object.entries(KNOWN)) {
        expect(name, "known-token", make());
        if (!name.includes("webhook") && !name.includes("Azure")) for (const [place, text] of each(TOKEN_AT, make())) expect(`${name} in ${place}`, "known-token", text);
      }
      for (const label of ["", "RSA ", "EC ", "OPENSSH ", "ENCRYPTED "]) expect(`${label}key`, "private-key", key(label));
      // The parameters of a curve have a long run of zeros
      expect("key with parameters", "private-key", key("EC ", [random(64), random(20) + "A".repeat(24) + random(20), "A".repeat(43) + random(21), random(64), random(30)].join("\n")));
      expect("JWT", "jwt", jwt({ sub: "u-82" }));
      for (const [place, text] of each(TOKEN_AT, jwt({ sub: "u-82", exp: 1 }))) expect(`JWT in ${place}`, "jwt", text);
      const tokens = { "letters and digits": "k7" + random(30) + "4Zq9b", "Base64": "k7" + random(10) + "/3+x" + random(16) + "+9a/Z2k", "with separators": "k7" + random(12) + "-4x_" + random(12) + "-9aZ2k" };
      for (const [what, value] of Object.entries(tokens)) for (const [place, text] of each(TOKEN_AT, value)) expect(`${what} in ${place}`, (place.startsWith("query") || place === "after a login") ? "url-credentials" : "authorization-header", text);
      const passwords = { "short": "vK8" + random(5) + "2q", "with symbols": "vK8#" + random(5, ALL) + "/2q", "with @ and :": "k3@" + random(5) + ":9Zq", "only letters": "vKqmZr" + "TwLpXs", "in groups": "vK8q-" + "m2Zr-" + "T4wL" };
      for (const [what, value] of Object.entries(passwords)) for (const [place, text] of each(PASSWORD_AT, value)) expect(`${what} in ${place}`, place.startsWith("Basic") ? "authorization-header" : "url-credentials", text);
    }
    wrong.none();
  });

  it("leaves out what is none", () => {
    const wrong = new Wrong();
    const none = (what: string, text: string) => {
      for (const [way, t] of each(WRITTEN, text)) for (const h of findSecrets(t)) wrong.add(`${what}: ${h.kind}`, way);
    };
    const cases = (...words: string[]) => ["_", "-", "."].flatMap((sep) => [words.join(sep), words.join(sep).toUpperCase(), words.map((w) => w.slice(0, 1).toUpperCase() + w.slice(1)).join(sep)]).concat(words.map((w, i) => (i === 0 ? w : w.slice(0, 1).toUpperCase() + w.slice(1))).join(""));
    const placeholders = [["your", "access", "token", "goes", "here"], ["my", "client", "secret"], ["client", "key"], ["auth", "key"], ["key", "value"], ["some", "value"], ["api", "key", "of", "the", "account"], ["the", "value", "from", "your", "account"], ["insert", "it", "here"]].flatMap((words) => cases(...words));
    const names = [["config", "for", "cluster1", "prod2", "eu3"], ["release", "notes", "2026", "v2"], ["settings", "for", "the", "cluster", "2"], ["2fa", "login", "for", "the", "app", "3d"], ["orders", "export", "2026", "01", "31"], ["node1", "rack2", "zone3", "region4"], ["values", "of", "the", "first", "quarter"]].flatMap((words) => cases(...words));
    // Joined ones such as `configForCluster1` can't be told from a token, and `Summer2026` can be a password: docs/secrets.md
    const joined = (value: string) => /^[A-Za-z0-9]+$/.test(value);
    const written = [...placeholders, ...names.filter((n) => !joined(n)), "<token>", "{token}", "${TOKEN}", "$TOKEN", "{{token}}", "%TOKEN%", "***", "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx", "XXXX-XXXX-XXXX-XXXX-XXXX-XXXX", "...", "abc...", "1234567890".repeat(4), "abcdefghijklmnopqrstuvwxyz0123456789", "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6"];
    const prefixes = ["AKIA", "ghp_", "gho_", "ghs_", "github_pat_", ...["glpat", "gldt", "glrt", "glcbt", "glft", "glagent", "gloas"].map((p) => `${p}-`), "xoxb-", "xapp-", "sk_" + "live_", "npm_", "pypi-", "AIza", "SG.", "dop_v1_", "shpat_", "hvs.", "hf_", "sk-", "sk-ant-api03-"];
    for (const value of written) {
      none(value, value);
      for (const p of prefixes) none(p + value, p + value);
      for (const [place, text] of [...each(TOKEN_AT, value), ...each(PASSWORD_AT, value)]) none(`${value} in ${place}`, text);
      // Two of them, as in the documentation of many vendors
      none(`${value} as user and password`, `https://${encodeURIComponent(value)}:${encodeURIComponent(value)}@a.example.com`);
    }
    for (const password of ["password", "p@ssw0rd", "P@ssw0rd1", "changeme", "secret123", "admin:admin", "12345678", "anna", "anna2026"]) for (const [place, text] of each(PASSWORD_AT, password)) none(`${password} in ${place}`, text);

    const uuid = () => [8, 4, 4, 4, 12].map((n) => random(n, HEX)).join("-");
    for (let i = 0; i < 5; i++) {
      const hashes = [random(32, HEX), random(40, HEX), random(64, HEX), random(40, HEX).toUpperCase(), uuid(), uuid().toUpperCase()];
      for (const h of hashes) {
        none("hash", h);
        none("digest", `sha256:${h}`);
        none("hash after Bearer", `Bearer ${h}`);
        none("hash as a token", `https://a.example.com/x?token=${h}`);
      }
      none("image", `docker://registry.example.com/a:1.2@sha256:${random(64, HEX)}`);
      none("integrity", `sha384-${base64(random(48))}`);
      none("SSH key", `ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABgQ${random(200)} anna@a.example.com`);
      none("fingerprint", `SHA256:${random(43)}`);
      const pem = (label: string) => `-----BEGIN ${label}-----\n${[1, 2, 3, 4].map(() => random(64)).join("\n")}\n-----END ${label}-----`;
      for (const label of ["CERTIFICATE", "PUBLIC KEY", "RSA PUBLIC KEY", "PGP PUBLIC KEY BLOCK", "CERTIFICATE REQUEST"]) none(label, pem(label));
      none("ETag and IDs", `W/"${random(27)}" req_${random(24)} cus_${random(14)} pk_live_${random(24)}`);
    }
    const published = ["AKIAIOSFODNN7" + "EXAMPLE", "wJalrXUtnFEMI/K7MDENG/" + "bPxRfiCYEXAMPLEKEY", "AIza" + "SyDaGmWKa4JsXZ" + "-HjGw7ISLn_3namBGewQe", "hvs.CvmS4c0DPTvHv5" + "eJgXWMJg9r", "gh" + "o_16C7e42F292c69" + "12E7710c838347Ae178B4a", "AccountKey=Eby8vdM02xNOcq" + "FlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==",
      "Bearer 2YotnFZFEjr1" + "zCsicMWpAA", "Bearer mF_9.B5f-4.1" + "JqM", "Basic czZCaGRSa3F0Mzpn" + "WDFmQmF0M2JW", "Basic " + base64("Aladdin:open sesame"), "?refresh_token=tGzv3JOkF0XG" + "5Qx2TlKWIA", jwt({ sub: "1234567890", name: "John Doe", iat: 1516239022 })];
    for (const text of published) none(text.slice(0, 24), text);
    wrong.none();
  });
});

const TOKEN = KNOWN["a GitHub personal access token (ghp_…)"]!();
const PASSWORD = "vK8mq2" + "ZrT4";
const run = async (files: Record<string, string>, options: Partial<Parameters<typeof check>[1]> & { companions?: string[]; graphql?: boolean } = {}) => {
  const { companions, graphql, ...more } = options;
  const named = Object.fromEntries(Object.entries(files).map(([k, v]) => [`mem:///${k}`, v]));
  const [entry] = Object.keys(named);
  const api = graphql ? { id: "a", files: Object.keys(named) } : { id: "a", entry: entry as string, ...(companions ? { companions: companions.map((c) => `mem:///${c}`) } : {}) };
  return check([api], { host: new MemoryHost(named), packs: [openapiPack, graphqlPack], optional: ["secrets"], root: "mem:///", ...more });
};
const at = (issues: readonly Issue[]) => issues.filter((i) => i.category === "security").map((i) => `${i.ruleId} ${i.location.uri.slice(7)}#${i.location.pointer} ${i.location.range.start.line}`);
const yaml = (more: string) => `openapi: 3.1.0\ninfo: { title: A, version: "1" }\n${more}`;

describe("apiward:secrets", () => {
  it("looks at every value of every file, once, however many refer to it", async () => {
    const result = await run({
      "a.yaml": yaml(`servers: [{ url: "https://anna:${PASSWORD}@a.com" }]
x-internal: { deep: [{ key: ${TOKEN} }] }
paths:
  /a:
    get:
      parameters: [{ name: Authorization2, in: header, example: "Bearer k7${random(30)}", schema: { type: string, default: ${TOKEN}, enum: [${TOKEN}] } }]
      responses: { "200": { $ref: "b.yaml#/r" }, "201": { $ref: "b.yaml#/r" } }
components: { schemas: { S: &s { const: ${TOKEN} }, T: *s } }
`),
      "b.yaml": `r:\n  description: |\n    Hello\n    use ${TOKEN}\nunused: { a: ${TOKEN} }\n`,
    });
    assert.deepEqual(at(result.issues), [
      "secrets/url-credentials a.yaml#/servers/0/url 3",
      "secrets/known-token a.yaml#/x-internal/deep/0/key 4",
      "secrets/authorization-header a.yaml#/paths/~1a/get/parameters/0/example 8",
      "secrets/known-token a.yaml#/paths/~1a/get/parameters/0/schema/default 8",
      "secrets/known-token a.yaml#/paths/~1a/get/parameters/0/schema/enum/0 8",
      "secrets/known-token a.yaml#/components/schemas/S/const 10",
      "secrets/known-token b.yaml#/r/description 4",
      "secrets/known-token b.yaml#/unused/a 5",
    ]);
  });

  it("looks at Swagger 2.0, GraphQL and files of Kong", async () => {
    const swagger = await run({ "a.yaml": `swagger: "2.0"\ninfo: { title: A, version: "1", description: "${TOKEN}" }\npaths: {}\n` });
    assert.deepEqual(at(swagger.issues), ["secrets/known-token a.yaml#/info/description 2"]);
    const kong = await run({ "a.yaml": yaml("paths: {}\n"), "k.yaml": `plugins: [{ name: x, config: { key: ${TOKEN} } }]\n` }, { companions: ["k.yaml"] });
    assert.deepEqual(at(kong.issues), ["secrets/known-token k.yaml#/plugins/0/config/key 1"]);
    const graphql = await run(
      { "a.graphql": `"Try ${TOKEN}"\ntype Query { a(b: String = "${TOKEN}"): Int @deprecated(reason: "${TOKEN}") }\n`, "b.graphql": `directive @d(u: String) on OBJECT\ntype B @d(u: "https://anna:${PASSWORD}@a.com") { a: Int }\n` },
      { graphql: true },
    );
    assert.deepEqual(at(graphql.issues), [
      "secrets/known-token a.graphql#/types/Query/description 1",
      "secrets/known-token a.graphql#/types/Query/fields/a/args/b/default 2",
      "secrets/known-token a.graphql#/types/Query/fields/a/directives/0/args/reason 2",
      "secrets/url-credentials b.graphql#/types/B/directives/0/args/u 2",
    ]);
  });

  it("never has the value in a report, a baseline or a fingerprint, also when it is a name", async () => {
    const description = (token: string, password: string) => yaml(`paths: {}\nx-a: { ${token}: { deep: ${token}, other: "https://anna:${password}@a.com" } }\nx-b: "${token} ${token}"\n`);
    const result = await run({ "a.yaml": description(TOKEN, PASSWORD) });
    assert.deepEqual(at(result.issues), ["secrets/known-token a.yaml#/x-a 4", "secrets/known-token a.yaml#/x-a 4", "secrets/url-credentials a.yaml#/x-a 4", "secrets/known-token a.yaml#/x-b 5"]);
    const shown = [formatText(result, { color: false } as never), formatJson(result), formatSarif(result, { toolVersion: "1" }), formatJunit(result, {} as never), createBaseline("a", result.issues)];
    for (const text of shown) for (const secret of [TOKEN, TOKEN.slice(4, 14), PASSWORD]) assert.ok(!text.includes(secret), text.replaceAll(secret, "(the value)"));
    // The same place with another value is the same finding: the fingerprint says nothing about the value
    const other = await run({ "a.yaml": description("ghp_" + random(36), "wL3np9" + "XsQ7") });
    assert.deepEqual(other.issues.map((i) => i.fingerprint), result.issues.map((i) => i.fingerprint));
  });

  it("reports a second one of a kind in the same place, also with a baseline for the first", async () => {
    const tokens = [1, 2, 3].map(() => "ghp_" + random(36)) as [string, string, string];
    const [a, b, c] = tokens;
    const messages = async (more: string, baseline?: string) => {
      const files = { "a.yaml": yaml(`paths: {}\n${more}\n`) };
      const spec = { id: "a", entry: "mem:///a.yaml", ...(baseline === undefined ? {} : { baseline: parseBaseline(baseline, "mem:///b.json").baseline as Baseline }) };
      const result = await check([spec], { host: new MemoryHost({ "mem:///a.yaml": files["a.yaml"] }), packs: [openapiPack], optional: ["secrets"], root: "mem:///" });
      for (const t of tokens) assert.ok(!JSON.stringify(result).includes(t));
      return { result, said: result.issues.filter((i) => i.suppressed === undefined).map((i) => `${i.location.pointer} ${i.message.replace("a GitHub personal access token (ghp_…)", "one")}`) };
    };
    const places: [string, string, string][] = [
      [`x-keys: { ${a}: 1, ${b}: 1 }`, `x-keys: { ${a}: 1 }`, "name in here"],
      [`x-keys: { ${"k"}: 1, ${a}: { x: ${b}, y: ${c} } }`, `x-keys: { ${"k"}: 1, ${a}: { x: ${b} } }`, "value in here"],
      [`x-keys: "${a} and ${b}, or ${a}"`, `x-keys: "${a}"`, "part of this"],
    ];
    for (const [two, one, what] of places) {
      const { said, result } = await messages(two);
      const first = what === "part of this" ? "This" : `A ${what}`;
      assert.deepEqual(said.filter((s) => s.includes(what) || s.includes(first)).sort(), [`/x-keys ${first} looks like one`, `/x-keys Another ${what} looks like one (number 2)`].sort());
      const before = await messages(one);
      assert.deepEqual((await messages(two, createBaseline("a", before.result.issues))).said, [`/x-keys Another ${what} looks like one (number 2)`]);
      // And one that is removed doesn't make the other one new
      assert.deepEqual((await messages(one, createBaseline("a", result.issues))).said, []);
    }
  });

  it("reports each of several private keys in a text, and a new one with a baseline", async () => {
    const keys = [key(""), key("")] as const;
    const result = async (text: string, baseline?: Baseline) => {
      const api = { id: "a", entry: "mem:///a.json", ...(baseline === undefined ? {} : { baseline }) };
      return check([api], { host: new MemoryHost({ "mem:///a.json": JSON.stringify({ openapi: "3.1.0", info: { title: "A", version: "1", description: text }, paths: {} }) }), packs: [openapiPack], optional: ["secrets"], root: "mem:///" });
    };
    const said = (r: Awaited<ReturnType<typeof result>>) => r.issues.filter((i) => i.ruleId === "secrets/private-key" && i.suppressed === undefined).map((i) => i.message);
    const [first, second] = ["This looks like a private key", "Another part of this looks like a private key (number 2)"];
    const both = await result(keys.join("\n"));
    assert.deepEqual(said(both), [first, second]);
    // The same one twice is one, as for tokens
    const three = [keys[0], keys[0], keys[1]].join("\n");
    const again = await result(three);
    assert.deepEqual(said(again), [first, second]);
    const starts = again.issues.filter((i) => i.ruleId === "secrets/private-key").map((i) => i.location.range.start.column);
    assert.equal((starts[1] as number) - (starts[0] as number), JSON.stringify(three).lastIndexOf("-----BEGIN") - JSON.stringify(three).indexOf("-----BEGIN"));
    const baseline = createBaseline("a", (await result(keys[0])).issues);
    assert.deepEqual(said(await result(keys.join("\n"), parseBaseline(baseline, "mem:///b.json").baseline as Baseline)), [second]);
    for (const line of keys.flatMap((k) => k.split("\n").slice(1, -1))) for (const text of [JSON.stringify(both), formatText(both, { color: false } as never), formatSarif(both, { toolVersion: "1" }), createBaseline("a", both.issues)]) assert.ok(!text.includes(line.slice(0, 12)));
  });

  it("points to the credential, and not to the same text before it that is none", async () => {
    const id = "AKIA" + random(16, "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567");
    const placeholder = ["-----BEGIN ", "PRIVATE KEY-----\n...\n-----END ", "PRIVATE KEY-----\n"].join("");
    const two = [key(""), key("")] as const;
    const texts: [string, string, number][] = [
      ["secrets/private-key", `${placeholder}Then ${two[0]}`, 1],
      ["secrets/private-key", `${placeholder}${two[0]}\n${placeholder}${placeholder}${two[0]}\n${two[1]}`, 1],
      ["secrets/known-token", `https://a.com/?AWSAccessKeyId=${id}&Signature=abc\nThen AccessKeyId=${id}`, 1],
    ];
    for (const [rule, text, nth] of texts) {
      const written = JSON.stringify(text);
      const file = `{"openapi":"3.1.0","info":{"title":"A","version":"1","description":${written}},"paths":{}}`;
      const { issues } = await run({ "a.json": file });
      const what = rule === "secrets/known-token" ? id : "-----BEGIN";
      const all = [...file.matchAll(new RegExp(what, "g"))].map((m) => m.index + 1);
      const found = issues.filter((i) => i.ruleId === rule).map((i) => i.location.range.start.column);
      assert.equal(found[0], all[nth], rule);
      if (text.includes(two[1])) assert.deepEqual(found, [all[1], all[5]]);
    }
  });

  it("leaves operations with a credential in a name out of a trace, and counts them", async () => {
    const { rules } = compileRules({ "acme/token": { secret: "^acme_[a-z0-9]{20}$" } }, { baseUri: "mem:///c.yaml" });
    const own = "acme_" + random(20, LOWER + DIGITS);
    const answer = (ref: string) => ({ get: { responses: { 200: { description: "OK", content: { "application/json": { schema: { $ref: `#/components/schemas/${ref}` } } } } } } });
    const api = (paths: object) => JSON.stringify({ openapi: "3.1.0", info: { title: "A", version: "1" }, paths, components: { schemas: { S: { default: TOKEN, properties: { a: { default: own } } }, [TOKEN]: { items: { $ref: "#/components/schemas/S" } }, [own]: { items: { $ref: "#/components/schemas/S" } } } } });
    const paths = { "/ok": answer("S"), "/hop": answer(TOKEN), "/own": answer(own), [`/in/${TOKEN}`]: answer("S") };
    const traced = await run({ "a.json": api(paths) }, { rules, trace: true });
    const traces = traced.issues.filter((i) => i.location.pointer.startsWith("/components/schemas/S/")).map((i) => [i.ruleId, i.trace?.uses.map((u) => u.name), i.trace?.more]);
    assert.deepEqual(traces, [["secrets/known-token", ["GET /ok"], 3], ["acme/token", ["GET /ok"], 3]]);
    for (const secret of [TOKEN, own]) assert.ok(!JSON.stringify(traced).includes(secret));
    // Also a circle that such a name closes
    const circle = await run({ "a.json": JSON.stringify({ openapi: "3.1.0", info: { title: "A", version: "1" }, paths: { "/ok": answer("S") }, components: { schemas: { S: { default: TOKEN, properties: { [own]: { $ref: "#/components/schemas/S" } } } } } }) }, { rules, trace: true });
    assert.deepEqual(circle.issues.filter((i) => i.ruleId === "secrets/known-token").map((i) => [i.trace?.uses.length, i.trace?.cycle]), [[1, undefined]]);
    assert.ok(!JSON.stringify(circle).includes(own));
  });

  it("says nothing about the value when a rule crashes", () => {
    const { doc } = parseJson(JSON.stringify({ a: TOKEN }), "mem:///a.json");
    for (const rule of [...secretRules(), ...compileRules({ "acme/a": { secret: "ghp_" } }, { baseUri: "mem:///c.yaml" }).rules]) {
      if (!["secrets/known-token", "acme/a"].includes(rule.meta.id)) continue;
      const visitors = rule.create({ graph: { documents: new Map([["a", doc]]) }, reportAt: () => { throw new TypeError(`bad ${TOKEN}`); } } as never);
      assert.throws(() => visitors.end?.(), (err: Error) => err.message === "the search for credentials failed (TypeError)" && err.cause === undefined);
    }
  });

  it("is off unless it is asked for, and each rule can be turned off", async () => {
    const files = { "a.yaml": yaml(`paths: {}\nx-a: ${TOKEN}\n`) };
    assert.deepEqual(at((await run(files, { optional: [], recommended: true })).issues), []);
    assert.deepEqual(at((await run(files, { overrides: new Map([["secrets/known-token", "off"]]) })).issues), []);
  });
});

describe("a rule with secret", () => {
  const compile = (rule: object) => compileRules({ "acme/token": rule }, { baseUri: "mem:///c.yaml" });
  const own = "acme_" + random(20, LOWER + DIGITS);

  it("finds tokens of one's own in every value, and doesn't show them", async () => {
    const { rules, errors } = compile({ secret: "acme_[a-z0-9]{20}" });
    assert.deepEqual(errors, []);
    assert.deepEqual([rules[0]?.meta.severity, rules[0]?.meta.category], ["warn", "security"]);
    const result = await run({ "a.yaml": yaml(`paths: {}\nx-a: { b: "is ${own}", ${own}: { c: ${own} } }\n`) }, { rules, optional: [] });
    assert.deepEqual(at(result.issues), ["acme/token a.yaml#/x-a 4", "acme/token a.yaml#/x-a 4", "acme/token a.yaml#/x-a/b 4"].sort((a, b) => (a.endsWith("/b 4") ? -1 : b.endsWith("/b 4") ? 1 : 0)));
    assert.ok(!JSON.stringify(result).includes(own));
    const named = compile({ secret: "/ACME_[a-z0-9]{20}/i", message: "An Acme token", severity: "error" }).rules;
    assert.deepEqual((await run({ "a.yaml": yaml(`paths: {}\nx-a: ${own}\n`) }, { rules: named, optional: [] })).issues.map((i) => `${i.severity} ${i.message}`), ["error An Acme token"]);
  });

  it("hides the names that any other active rule finds, and those of its own", async () => {
    const other = "umbrella-" + random(12, DIGITS);
    const { rules } = compileRules({ "acme/token": { secret: "acme_[a-z0-9]{20}" }, "acme/other": { secret: "^umbrella-[0-9]{12}$" } }, { baseUri: "mem:///c.yaml" });
    const text = yaml(`paths: {}\nx-a: { ${own}: { a: ${TOKEN}, b: ${other} } }\nx-b: { ${other}: { a: ${TOKEN}, b: ${own} } }\nx-c: { ${TOKEN}: { a: ${own}, b: ${other} } }\n`);
    const result = await run({ "a.yaml": text }, { rules });
    const found = at(result.issues);
    assert.equal(found.length, 9);
    for (const f of found) assert.match(f, /#\/x-[abc] /);
    for (const secret of [own, other, TOKEN]) assert.ok(!JSON.stringify(result).includes(secret));
  });

  it("reports each one in the same place", async () => {
    const { rules } = compile({ secret: "acme_[a-z0-9]{20}", message: "An Acme token" });
    const names = [1, 2, 3].map(() => "acme_" + random(20, LOWER + DIGITS));
    const result = await run({ "a.yaml": yaml(`paths: {}\nx-a: { ${names.map((n) => `${n}: ${own}`).join(", ")} }\n`) }, { rules, optional: [] });
    assert.deepEqual(result.issues.map((i) => i.message).sort(), ["(a name in here)", "(a value in here)", "(name 2 in here)", "(name 3 in here)", "(value 2 in here)", "(value 3 in here)"].map((m) => `An Acme token ${m}`));
  });

  it("finds numbers without quotes, as they are written", async () => {
    const { rules } = compile({ secret: "^48[0-9]{16}$" });
    // As a number it would end with other digits
    const number = "48" + random(15, DIGITS) + "7";
    for (const [name, text] of [["a.yaml", yaml(`paths: {}\nx-a: { b: ${number}, c: &c ${number} , ${number}: 1 }\n`)], ["a.json", JSON.stringify({ openapi: "3.1.0", info: { title: "A", version: "1" }, paths: {}, "x-a": { b: "N", c: "N", N: 1 } }).replaceAll('"N",', `${number},`).replace('"N"', `"${number}"`)]] as const) {
      const result = await run({ [name]: text }, { rules, optional: [] });
      assert.deepEqual(result.issues.map((i) => i.location.pointer).sort(), ["/x-a", "/x-a/b", "/x-a/c"], name);
      assert.ok(!JSON.stringify(result).includes(number));
    }
    const graphql = await run({ "a.graphql": `type Query { a(b: Float = ${number}): Int }\n` }, { rules, optional: [], graphql: true });
    assert.deepEqual(at(graphql.issues), ["acme/token a.graphql#/types/Query/fields/a/args/b/default 1"]);
  });

  it("says what is wrong with its definition", () => {
    const message = (rule: object) => compile(rule).errors.map((e) => e.message).join("; ");
    assert.match(message({ secret: "(" }), /"secret" is not a valid regular expression/);
    assert.match(message({ secret: 5 }), /"secret" must be a regular expression/);
    assert.match(message({ secret: "[a-z]*" }), /matches an empty text/);
    assert.match(message({ secret: "a", given: "$" }), /"given" can't be used with "secret"/);
    assert.match(message({ secret: "a", message: "Found {{value}}" }), /shown as it is/);
    assert.equal(message({ secret: "a" }), "");
  });

  it("says so when an expression takes too long, without the value", async () => {
    const { rules } = compile({ secret: "(a+)+\\1$" });
    const text = "a".repeat(5000) + "!";
    const result = await run({ "a.yaml": yaml(`paths: {}\nx-a: ${text}\n`) }, { rules, optional: [] });
    // Also for some names, as the expression refers to a group
    assert.ok(result.issues.some((i) => i.location.pointer === "/x-a"));
    for (const i of result.issues) assert.equal(i.message, "This can't be checked for acme/token, because its regular expression takes too long for it");
  });
});
