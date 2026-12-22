# Reviewing Apiward

Teams use Apiward to decide whether an API change may ship. The worst failures are, in this order:

1. **A miss:** a broken description or a breaking change passes, or a file or rule is skipped without saying so.
2. **A false alarm:** a valid description or a compatible change is reported. People then turn the check off.
3. **A wrong fix:** `--fix`, `upgrade` or a quick fix changes what a description means.
4. **A hang or crash** on some input. Descriptions are untrusted, so look for patterns and loops that take more than linear time.
5. **An escape:** custom rules get out of the sandbox, or `apiward serve` reads files, makes requests or accepts tokens that it shouldn't.

## Findings

- Give a file and line, and an input that shows the problem. Without one, say that it is unproven.
- If the same mistake is likely elsewhere, search for it and report the pattern once, with every place.
- Check that a fix comes with a test that fails without it.
- Check that changes to output, exit codes, options, the config file or the REST API are intended and documented. People's pipelines depend on them.
- Changes to `release.yml`, or to `permissions:` in any workflow, need extra care: they decide what gets published and by whom.

## Leave out

- What CI checks already: types, dependency rules, generated docs, performance budgets.
- Style and naming, unless it misleads. Five of those at most, marked as nits.
- Files in `vendor/` that are copied from other projects. Do review changes to `expected.json` and `manifest.json` in `vendor/projects` and `vendor/openapi-history`: they record what Apiward should report and on what, and pull request CI doesn't replay them. A count that drops may be a miss.
