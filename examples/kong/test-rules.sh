#!/usr/bin/env bash
# What a pipeline does when the rules change: which APIs would start to fail?
#   ./test-rules.sh <folder of the rules> <folder of descriptions> [rule set]
# Each description is the API named like its file. Needs: the service at $APIWARD_URL, with the old rules, curl and jq.
set -euo pipefail
rules=$1 specs=$2 ruleset=${3:-}
: "${APIWARD_URL:=http://localhost:8080}"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# One {"path": "text"} for each file
(cd "$rules" && find . -type f \( -name '*.yaml' -o -name '*.yml' -o -name '*.json' -o -name '*.ts' -o -name '*.js' \) -not -path '*/node_modules/*' | while read -r f; do
  jq -n --arg path "${f#./}" --rawfile text "$f" '{ ($path): $text }'
done) > "$work/rules"
for f in "$specs"/*; do
  name=$(basename "$f")
  jq -n --arg api "${name%.*}" --arg ruleset "$ruleset" --rawfile spec "$f" '{ $api, $spec } + if $ruleset == "" then {} else { $ruleset } end'
done > "$work/specs"

jq -n --slurpfile rules "$work/rules" --slurpfile specs "$work/specs" '{ rules: { files: ($rules | add) }, $specs }' |
  curl -sS --fail-with-body -H "Authorization: Bearer ${APIWARD_TOKEN:-}" -H 'Content-Type: application/json' -d @- "$APIWARD_URL/v1/rules/test" > "$work/result.json" ||
  { cat "$work/result.json"; echo "✖ The rules could not be tried" >&2; exit 1; }
jq -r .report "$work/result.json"
jq -e .pass "$work/result.json" > /dev/null
