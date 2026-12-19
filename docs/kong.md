# The rules for Kong

Kong is configured from an OpenAPI description with `deck file openapi2kong`. Some valid descriptions are refused on the way. Others are accepted, but Kong does something else than they say: an API that needs a key in its description can be open to everyone, without a message. `apiward:kong` finds both before a deployment.

```yaml
# .apiward.yaml
extends: [apiward:recommended, apiward:kong]
```

They are for the description that decK gets, with its `x-kong-…` extensions. [Checking APIs before they reach a gateway](gateways.md) shows where that fits in a pipeline, and how to make the rules mandatory for it with a [rule set](configuration.md#rule-sets).

- An **error** means that decK or Kong refuses it, or that it can't work.
- A **warning** means that Kong accepts it, and ignores or changes something.

Each rule was tested with decK 1.71 and Kong 3.9: more than 100 small descriptions went through both, and Apiward's tests compare the rules with what happened.

## Errors

### kong/openapi-3

decK reads OpenAPI 3 only. `apiward upgrade --to 3.0` [converts Swagger 2.0](upgrading.md).

### kong/paths-required

OpenAPI 3.1 allows a description with only webhooks. decK stops at it.

### kong/one-file

decK doesn't follow a `$ref` to another file. Bundle the files before you call it, such as with `npx @redocly/cli bundle`.

It also looks at every `$ref` in an extension, an `example`, a `default` or an `enum`, where it is only data, and stops if there is nothing to find.

### kong/circular-schemas

decK stops when schemas need each other without an end, such as an `Order` that requires a `Customer` that requires a list of `Order`. JSON can express that, with an empty list, but decK refuses it. Take one of the properties out of `required`, at least in the copy for Kong.

### kong/server

Kong sends requests to the first entry of `servers`. Without one, or with a relative address such as `/api`, it sends them to `localhost`, where there is no backend. The address must start with `http://` or `https://`, and have a host and port that can exist: not `https://<host>/v1`. Alternatively set `host` in `x-kong-service-defaults`, or `targets` in `x-kong-upstream-defaults`.

### kong/settings

A plugin, or `x-kong-service-defaults`, `-route-defaults` or `-upstream-defaults`, has a field that Kong doesn't know. Often the plugin's own settings are not inside `config`:

```yaml
x-kong-plugin-rate-limiting:
  config: { minute: 60 }      # not: minute: 60
```

### kong/plugin-name

The name is nearly that of one of Kong's plugins, such as `rate-limitng`. Other unknown names are left alone, as they can be plugins of your own.

### kong/tags

`x-kong-tags` must be a list of texts without commas or slashes. decK skips a single text without a message, and then `deck gateway sync --select-tag` doesn't find what belongs to the API.

### kong/route-names-unique

decK names routes after the `operationId`, or else the path, with small letters and hyphens. `getOrders` and `getorders`, or the paths `/a-b` and `/a/b`, get the same name, and Kong refuses that.

### kong/path-parameter-names

Path parameters become names in a regular expression. `{order-id}` and `{order_id}` in one path become the same name, and `{1st}` starts with a digit.

## Warnings

### kong/security-enforced

Kong ignores `security`. Without a plugin that checks the login, such as `x-kong-plugin-key-auth`, `-jwt` or `-openid-connect`, Kong lets every request through to the backend. If the backend checks it, turn the rule off or [waive](configuration.md#waivers) it.

A plugin counts as a login if its name says so (`auth`, `jwt`, `oidc`, …), also when it is your own. A scheme of type `openIdConnect` with `x-kong-security-openid-connect` is fine too: decK makes a plugin of it with `--generate-security`.

The rule works the other way around as well: Kong asks for a login, but the description doesn't say so.

### kong/servers-balanced

Kong makes a load balancer of all the entries in `servers`. With a production and a test server in the list, each gets half of the requests. The path and protocol of the first are used for all.

### kong/extension-ignored

Kong doesn't know the name, such as `x-kong-rate-limiting` instead of `x-kong-plugin-rate-limiting`, or it doesn't look in this place. It reads its extensions in the document itself, in a path and in an operation, and `x-kong-tags` only in the document.

### kong/strip-path

A route from decK has the whole path, so `strip_path: true` removes all of it, and the backend can't tell which operation was meant.

## What these rules don't check

- **The settings inside `config`.** They depend on the plugin and on your version of Kong. `deck gateway validate` asks your Kong.
- **Plugins that your Kong doesn't have.** `deck gateway validate` says so.
