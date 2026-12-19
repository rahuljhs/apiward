# Moving from Spectral

```bash
npx apiward import spectral                      # reads .spectral.yaml in this folder
npx apiward import spectral rules.yaml --namespace acme --output ./acme-rules
npx apiward check
```

The import writes your rules to `spectral-rules/apiward-pack.yaml`, which is yours to edit. If you have no `.apiward.yaml`, it writes one. If you do, it stays as it is, and the command prints the line to add.

## What happens to each rule

| In your ruleset | Becomes |
|---|---|
| Rules using Spectral's own functions (`truthy`, `pattern`, `casing`, `schema`, …) | [YAML rules](rules.md) with the same meaning |
| `extends: spectral:oas`, and changes to those rules | The matching Apiward rules, with the same severities |
| Built-in Spectral rules that Apiward doesn't have | Written out as rules in the pack, where possible |
| Other ruleset files you extend | Merged into the pack |

**Not imported:**

- rules that call your own JavaScript functions: rewrite them as [TypeScript rules](rules.md#rules-in-typescript)
- rules only for Swagger 2.0 (Apiward checks 2.0 itself, but an imported rule would run on OpenAPI 3 as well), and rules for AsyncAPI
- `overrides`: use `rules:` under an API, or [waivers](configuration.md#waivers)
- rulesets from npm or a URL, and rulesets written in JavaScript

Each one is listed with the reason, in the output and at the top of the pack. The import never runs a ruleset's code.

## Differences you may notice

- A problem in a shared component is reported once, at the component, not at every place that uses it.
- A rule that checks a field skips plain values that can't have one. In Spectral, `$.paths[*][*]` with `field: operationId` also reports a path's `summary`.
- Checks of the specification itself (`oas3.0/…`, `oas3.1/…`, `oas3.2/…`) always run, even if your ruleset had `oas3-schema: off`.
- Apiward's own recommended rules that Spectral lacks are listed as `off` in the pack. Delete a line to turn one on.

Spectral only lints. To catch breaking changes as well, add [`apiward diff`](breaking-changes.md).
