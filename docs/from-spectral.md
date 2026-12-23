# Spectral rulesets

There are two ways to use one:

| | Use it as it is | Convert it |
|---|---|---|
| How | `extends: [./.spectral.yaml]` | `npx apiward import spectral` |
| The rules are | in the Spectral file, for Spectral too if you want | in an Apiward pack, which is yours to edit |
| Good for | a ruleset that others maintain, or that stays in use | moving for good |

## Use it as it is

Name the file where you would name a rule pack, also in a [rule set](configuration.md#rule-sets):

```yaml
# .apiward.yaml
rulesets:
  payments:
    extends: [./payments.spectral.yaml]
    gate: { mandatory: [specification, payments/*] }
```

- The name of the file comes before the names of the rules: `must-have-owner` in `payments.spectral.yaml` is `payments/must-have-owner`. In a plain `.spectral.yaml` it is `spectral/must-have-owner`. Use these names in `gate`, `rules` and waivers.
- Nothing is copied, so a change of the file counts at the next check. `serve` picks it up without a restart.
- A rule that [can't be used](#what-happens-to-each-rule) is named at every check, and in the `notes` of `GET /v1/rules`. If it is mandatory, that is an error and not a gap.
- In the [playground](https://rahuljhs.github.io/apiward/), drop the ruleset next to your files, or paste it under "Try a rule". The sample **Library** has one.

## Convert it

```bash
npx apiward import spectral                      # reads .spectral.yaml in this folder
npx apiward import spectral rules.yaml --namespace acme --output ./acme-rules
npx apiward check
```

The import writes your rules to `spectral-rules/apiward-pack.yaml`, which is yours to edit. If you have no `.apiward.yaml`, it writes one. If you do, it stays as it is, and the command prints the line to add.

## What happens to each rule

| In your ruleset | Becomes |
|---|---|
| `formats` such as `oas2` and `oas3_1` | The [`versions`](rules.md#all-fields-of-a-rule) of the rule |
| Rules using Spectral's own functions (`truthy`, `pattern`, `casing`, `schema`, …) | [YAML rules](rules.md) with the same meaning |
| `extends: spectral:oas`, and changes to those rules | The matching Apiward rules, with the same severities |
| Built-in Spectral rules that Apiward doesn't have | Written out as rules in the pack, where possible |
| Other ruleset files you extend | Merged into the pack |

**Not imported:**

- rules that call your own JavaScript functions: rewrite them as [TypeScript rules](rules.md#rules-in-typescript)
- rules for AsyncAPI
- `overrides`: use `rules:` under an API, or [waivers](configuration.md#waivers)
- rulesets from npm or a URL, and rulesets written in JavaScript

Each one is listed with the reason, in the output and at the top of the pack. The import never runs a ruleset's code.

## Differences you may notice

- A problem in a shared component is reported once, at the component, not at every place that uses it.
- A rule that checks a field skips plain values that can't have one. In Spectral, `$.paths[*][*]` with `field: operationId` also reports a path's `summary`.
- Checks of the specification itself (`oas3.0/…`, `oas3.1/…`, `oas3.2/…`) always run, even if your ruleset had `oas3-schema: off`.
- Apiward's own recommended rules that Spectral lacks are listed as `off` in the pack. Delete a line to turn one on.

Spectral only lints. To catch breaking changes as well, add [`apiward diff`](breaking-changes.md).
