# Checking APIs before they reach a gateway

How to put [the service](service.md) in front of an API gateway, with Kong. Kong is the only gateway that Apiward has rules for, and the only one these steps were tested with. For others, such as AWS API Gateway, Apigee or Envoy, the idea is the same, but you write the gateway's rules yourself.

```
backend description ─► precheck ─► add the gateway's tags ─► precheck ─► compare ─► deploy
                          ▲                                 (with the      (optional)
                          └─ optional: its previous version  gateway's rules)
```

- **The backend's description is the source.** Compare it with an earlier version of itself, such as the last release. Don't compare it with the gateway's: paths, servers and security differ there on purpose.
- **The gateway's description has rules of its own**, in a rule set.
- **Comparing the two** is another question: does the backend do what the gateway promises? That is what [`POST /v1/compare`](service.md#compare-a-backend-with-its-gateway) answers.

## Run the service

Put the rules in a repository of their own, and make an image with them:

```dockerfile
FROM ghcr.io/rahuljhs/apiward:0.44
COPY . /rules
```

```bash
docker run -p 8080:8080 -e APIWARD_TOKEN=… my-registry/api-rules   # or use OAuth 2
```

Each change of the rules is then a new image, which you can roll back. Before you build it, [see which APIs would start to fail](service.md#try-changed-rules-first). To try it, a folder works as well: `docker run -p 8080:8080 -v ./rules:/rules:ro ghcr.io/rahuljhs/apiward`. Who may use it is up to you: [a shared token, or OAuth 2](service.md#who-can-use-it). Without OAuth 2, the container needs no network of its own. It runs with `--read-only --tmpfs /tmp`.

The rules say what is mandatory for the backend, and for what goes to Kong:

```yaml
# rules/.apiward.yaml
# For every description
extends: [apiward:recommended]
gate: { mandatory: [specification, breaking-changes] }

# For what goes to Kong: a request asks for it with "ruleset": "kong"
rulesets:
  kong:
    extends: [apiward:kong]
    rules:
      acme/rate-limit:
        severity: error
        message: "Every published API needs a rate limit"
        given: $
        then: { field: x-kong-plugin-rate-limiting, function: truthy }
    gate: { mandatory: [specification, kong/*, acme/rate-limit] }
```

`kong` is a [rule set](configuration.md#rule-sets): a request that names it gets these rules, and not the ones above. `apiward:kong` finds [what Kong refuses, and what it ignores without a message](kong.md).

## In the pipeline, with Kong

[`examples/kong`](../examples/kong) has everything together, and Apiward's own tests run it with [decK](https://developer.konghq.com/deck/).

1. **Check the backend's description** with `POST /v1/precheck`. To look for breaking changes too, send the previous version as `base`:

   ```bash
   git show v1.4.0:openapi.yaml > previous.yaml
   ```

2. **Add what Kong needs.** decK can do that from a file, so the backend's description stays free of it:

   ```yaml
   # kong-tags.yaml
   _format_version: "3.0"
   patches:
     - selectors: ["$"]
       values:
         x-kong-name: orders
         x-kong-tags: [orders]
         x-kong-plugin-rate-limiting: { config: { minute: 60, policy: local } }
     - selectors: ["$.paths"]
       remove: ["/internal/health"]    # not published
   ```

   ```bash
   deck file patch -s openapi.yaml -o gateway.yaml kong-tags.yaml
   ```

   If the plugins are in a decK file of their own instead, send that as `kong` in step 3: see [Kong's plugins](service.md#kongs-plugins).

3. **Check the result** with `POST /v1/precheck` and `"ruleset": "kong"`.
4. **Compare the two**, if you want, with `POST /v1/compare`. It lists `/internal/health` as not published.
5. **Deploy:**

   ```bash
   deck file openapi2kong -s gateway.yaml -o kong.yaml
   deck file validate kong.yaml
   deck gateway sync --select-tag orders kong.yaml
   ```

   With plugins in a file of their own, put them in before `validate`. Otherwise they were checked and aren't deployed, and an API can be open to everyone:

   ```bash
   deck file openapi2kong -s gateway.yaml -o api.yaml
   deck file merge api.yaml kong/plugins.yaml -o kong.yaml
   ```

   `sync` removes what isn't in the file. `--select-tag` limits that to this API.

Stop the pipeline unless the status is 200 and `pass` is true, also when the service can't be reached.
