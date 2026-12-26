# Leaked credentials

Examples are often copied from real requests. That way an API key, a password or a private key can get into a description, and from there into documentation, generated clients and the history of git. `apiward:secrets` finds them, in OpenAPI and GraphQL:

```yaml
# .apiward.yaml
extends: [apiward:recommended, apiward:secrets]
```

```
openapi.yaml
  openapi.yaml:8:56  error  This looks like a token in the query of a URL  secrets/url-credentials
```

To see it at work, open the sample **Couriers** in the [playground](https://rahuljhs.github.io/apiward/).

- **It looks at every value and name in every file of the API:** examples, defaults, enums, server URLs, descriptions, extensions, GraphQL directives, and also parts that nothing refers to and [decK files](kong.md#plugins-in-a-file-of-their-own). It doesn't look at comments.
- **A finding never shows the value.** You get the place and the kind, such as "a GitHub personal access token (ghp_…)". The fingerprint is made of the same two, so a baseline has nothing that can be guessed. If a name is a credential, the finding points to the object that it is in, and so do findings below that name. Several of a kind in the same place are numbered. With `--trace`, operations and references that have a credential in a name are left out and only counted.
- **Nothing leaves your computer.** Apiward doesn't try out what it finds, so it can't tell whether a token still works.

Only these rules hide the value. Others can quote an example that they are about, and so can `apiward diff` for a default that changed.

## What to do about a finding

1. **Revoke the credential** or change the password. Removing it from the file isn't enough: it stays in the history of git, and in every copy.
2. **Write a placeholder:** `<token>`, `YOUR_API_KEY`, `${TOKEN}`, `xxxx` or `***`. None of them is reported.

If it is only an example that looks real, make it look like one. If you can't, [waive it](configuration.md#waivers). A baseline is for the place, the kind and how many there are: one more of the same kind is reported, but another token instead of the old one isn't. A waiver accepts all in its place. So don't put a real credential in either.

## Rules

### `secrets/known-token`

Tokens that begin with a prefix of their vendor:

| | |
|---|---|
| Clouds | AWS access key IDs (`AKIA`), Google API keys (`AIza`), Azure Storage account keys, DigitalOcean (`dop_v1_`, `doo_v1_`, `dor_v1_`) |
| Code | GitHub (`ghp_`, `github_pat_`, `gho_`, `ghu_`, `ghs_`, `ghr_`), GitLab (`glpat-` and its other prefixes), npm (`npm_`), PyPI (`pypi-`) |
| Messages | Slack tokens (`xoxb-`, `xoxp-`, `xapp-`, `xwfp-`, `xoxe`) and webhook URLs, SendGrid (`SG.`) |
| Payments and shops | Stripe live keys (`sk_live_`, `rk_live_`), Shopify (`shpat_`, `shpca_`, `shppa_`, `shpss_`, `shprt_`, `shpsb_`, `shptka_`, `shpua_`) |
| AI | Anthropic (`sk-ant-`), OpenAI (`sk-`), Hugging Face (`hf_`) |
| Secrets | HashiCorp Vault (`hvs.`, `hvb.`, `hvr.`) |

These are left out:

- **Stripe's `sk_test_` and `pk_` keys.** Test keys can't move money, and descriptions are where they belong. Stripe makes `pk_` keys to be public.
- **Temporary AWS keys (`ASIA`), and the key ID in a signed URL or request.** They are useless without the rest, and expire.
- **AWS secret access keys.** They have no prefix, so they look like any other random text. The key ID next to it is found.

The links to the documentation of each vendor are in [the code](../packages/engine/src/secrets/formats.ts).

A name after such a prefix isn't one, as in `glagent-config-for-prod2` or `hvs.settings_for_the_cluster`. One in capitals and small letters without anything between the words, such as `glpat-configForCluster1Prod2`, can't be told from a token and is reported.

### `secrets/private-key`

A private key in PEM, OpenSSH or PGP form. `-----BEGIN PRIVATE KEY-----` with `...` after it isn't one.

### `secrets/jwt`

A signed JSON Web Token. The one that jwt.io shows, and tokens whose content says that they are an example, aren't reported. An expired token is: Apiward gives the same answer every day.

### `secrets/authorization-header`

`Bearer` with a random token, or `Basic` with a user name and a password that could be real, or with a random user name and no password. Hashes and UUIDs after `Bearer` aren't reported, as they are nearly always made up.

### `secrets/url-credentials`

A password in a URL (`postgres://anna:…@db`), or a random token in its query (`?access_token=…`, also after `#`). A token of only hexadecimal digits is reported after a name such as `api_key`, `client_secret` or `access_token`, but not after `token`, `secret` or `password`, where it can be a hash. Passwords such as `password`, `secret`, `changeme` or `postgres123` aren't reported.

Here and after `Basic`, these passwords are left out too, as they can't be told from made-up ones:

- those of only digits, such as a date or `12345678`
- those of only letters, unless there are at least 10 and they look random: capitals and small ones in no order, and few vowels. Of random ones, about one in four isn't reported
- those with a word such as `pass`, `test` or `root`, unless enough that is random is left without it
- those of words and numbers with something between them, such as `CLIENT_KEY` or `correct-horse-2026`
- those with fewer than 8 characters, and the name of the user with or without a number
- in a URL, those with an `@` that isn't written as `%40`; after `Basic`, those with letters such as `ü`, also in the name of the user

## What it doesn't read

Credentials are found in a sentence, in Markdown, HTML and JSON in a text, also with escapes such as `\n`, `\/` and `\u0026`, and in URLs with `%2F` and the like. These are rare, and not looked for:

- a whole URL in the query of another one (`?next=postgres%3A%2F%2F…`), and private keys with `%0A`
- values in Base64, except after `Basic`
- tokens with a line end in the middle

## Tokens of your own

For the tokens that only your company has, write a rule with `secret`, a regular expression:

```yaml
# .apiward.yaml
rules:
  acme/deploy-token:
    secret: "acme_[a-z0-9]{32}"
    message: This looks like a deploy token of Acme
    severity: error
```

It looks at the same values as the rules above, and doesn't need `apiward:secrets`. It has no `given` or `then`. `message` is optional and shown as it is, without `{{value}}`. The [other fields](rules.md#all-fields-of-a-rule) are the same as for every rule, so it can be in a [rule pack](rules.md#sharing-rules) and have tests. It also looks at numbers, as the file writes them. Every value that matches is reported, once for a text with several matches, so make the expression as exact as you can. `/…/i` ignores upper and lower case.

## How often it is wrong

We tried the rules on 154 public descriptions. Five of them had findings, 16 in total. All were real in form: private keys, signed tokens and a Slack token that vendors had put in as examples. Stripe's description and the GraphQL schemas of GitHub and Saleor had none. DigitalOcean's has a private key and database passwords in its examples. There is no rule for a field called `password` that has an example: in the same descriptions, hundreds of fields have one, and nearly all are made up.
