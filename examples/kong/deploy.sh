#!/usr/bin/env bash
# What a pipeline does before a deployment to Kong. Needs: the service at $APIWARD_URL, curl, jq and deck.
#   BASE=path/to/previous/openapi.yaml   also look for breaking changes (optional)
#   DEPLOY=1                             bring it to Kong at the end
set -euo pipefail
cd "$(dirname "$0")"
: "${APIWARD_URL:=http://localhost:8080}"
DECK=${DECK:-deck}

# ask <endpoint> <file for the result>: sends stdin, and stops unless the answer has "pass": true
ask() {
  curl -sS --fail-with-body -H "Authorization: Bearer ${APIWARD_TOKEN:-}" -H 'Content-Type: application/json' -d @- "$APIWARD_URL/v1/$1" > "$2" ||
    { cat "$2"; echo "✖ $1: no answer, so it isn't deployed" >&2; exit 1; }
  jq -e '.pass' "$2" > /dev/null || { jq -r '.report // ({problems, withoutBackend, differences} | with_entries(select(.value)))' "$2"; echo "✖ $1 did not pass" >&2; exit 1; }
  echo "✔ $1"
  jq -r '(.notChecked // [])[] | "  not checked: \(.)"' "$2"
}

# 1. The backend's description: rules, and breaking changes if there is an earlier version of it
if [ -n "${BASE:-}" ]; then
  jq -n --rawfile spec openapi.yaml --rawfile base "$BASE" '{ api: "orders", $spec, $base }'
else
  jq -n --rawfile spec openapi.yaml '{ api: "orders", $spec }'
fi | ask precheck backend.result.json

# 2. Add what Kong needs
$DECK file patch -s openapi.yaml -o gateway.yaml kong-tags.yaml

# 3. The gateway's description, with the rules for Kong
jq -n --rawfile spec gateway.yaml '{ api: "orders", ruleset: "kong", $spec }' | ask precheck gateway.result.json

# 4. Optional: does the backend do what the gateway promises?
jq -n --rawfile backend openapi.yaml --rawfile gateway gateway.yaml '{ $backend, $gateway }' | ask compare compare.result.json
jq -r '.notPublished[] | "  not published: \(.operation)"' compare.result.json

# 5. Kong's configuration
$DECK file openapi2kong -s gateway.yaml -o kong.yaml
$DECK file validate kong.yaml
echo "✔ kong.yaml is ready"
if [ -n "${DEPLOY:-}" ]; then
  # Only what has this tag is changed, so that other APIs in the same Kong stay
  $DECK gateway sync --select-tag orders kong.yaml
fi
