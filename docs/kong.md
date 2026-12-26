# The rules for Kong

Kong is configured from an OpenAPI description with `deck file openapi2kong`. Some valid descriptions are refused on the way. Others are accepted, but Kong does something else than they say: an API that needs a key in its description can be open to everyone, without a message. `apiward:kong` finds both before a deployment.

```yaml
# .apiward.yaml
extends: [apiward:recommended, apiward:kong]
```

To see them at work, open the sample **Kong** in the [playground](https://rahuljhs.github.io/apiward/).

They are for the description that decK gets, with its `x-kong-…` extensions. [Checking APIs before they reach a gateway](gateways.md) shows where that fits in a pipeline, and how to make the rules mandatory for it with a [rule set](configuration.md#rule-sets).

- An **error** means that decK or Kong refuses it, or that it can't work.
- A **warning** means that Kong accepts it, and ignores or changes something.

Each rule was tested with decK 1.71 and Kong 3.9: more than 200 small descriptions and plugin files went through both, and Apiward's tests compare the rules with what happened.

## Plugins in a file of their own

Plugins don't have to be in the description. A decK file can have them, as Kong's documentation shows for [each plugin](https://developer.konghq.com/gateway/entities/plugin/). Name the file next to the API:

```yaml
# .apiward.yaml
extends: [apiward:recommended, apiward:kong]
apis:
  orders:
    entry: openapi.yaml
    kong: [kong/plugins.yaml]
```

```yaml
# kong/plugins.yaml
_format_version: "3.0"
plugins:
  - name: key-auth                 # for everything
  - name: rate-limiting
    service: orders                # for this API
    config: { minute: 60, policy: local }
  - name: request-size-limiting
    route: orders_createorder      # for one operation
    config: { allowed_payload_size: 1 }
```

The rules then see both: a login in the file counts as one, and a mistake in the file is reported there. They read it as it is after `deck file merge`:

```bash
deck file openapi2kong -s openapi.yaml -o api.yaml
deck file merge api.yaml kong/plugins.yaml -o kong.yaml
```

- **Names:** the service is called like the title of the API, and a route like the service and the `operationId`, or else the path and the method, in small letters: `orders_createorder`, `orders_orders-id_get`. `x-kong-name` changes that. A message about such a name ends with what decK makes it from, such as `info.title` or the `operationId`, so you know what to look at. That part doesn't count for a baseline.
- **Several files** can be listed, such as one with plugins for all APIs and one for this API.
- **A file can have JSON** instead of YAML.
- **Rules of your own** see only the description, except those with [`secret`](secrets.md#tokens-of-your-own). `apiward:secrets` looks for credentials in the file too. For one such as "every API needs a rate limit", keep that plugin in the description, or [add it with `deck file patch`](gateways.md#in-the-pipeline-with-kong) and check the result.
- **[Waivers](configuration.md#waivers)** for a problem in the file need its name: `file: kong/plugins.yaml`.
- **Values that decK fills in later**, such as `${{ env "DECK_SERVICE" }}`, aren't checked. A warning says so.
- Kubernetes manifests (`kind: KongPlugin`) and files for `deck file add-plugins` aren't supported, and an error says so.

The [service](service.md#kongs-plugins) takes the files in the request.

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

### kong/plugin-file

decK refuses the file with plugins: a field it doesn't know, `plugins` that isn't a list, a plugin without a `name`, `service: { name: orders }` instead of `service: orders`, or a `_format_version` that isn't `"3.0"` in quotes.

### kong/plugin-scope

A plugin in a file is for a `service` or `route` that this API doesn't have. decK then stops. `deck file openapi2kong` shows all the names. Names in other scripts than Latin, or with symbols such as ™ and €, can't be compared, because decK writes them in Latin letters: then `kong/plugin-file-unchecked` says so.

### kong/plugin-twice

The same plugin is there twice for a service, a route or everything, in the files or in a file and the description. decK refuses that, also if one of them is off or has another `instance_name`. The same plugin for a service and for one of its routes is fine, and Kong uses the one of the route. So is the same plugin for different consumers.

## Warnings

### kong/security-enforced

Kong ignores `security`. Without a plugin that checks the login, such as `x-kong-plugin-key-auth`, `-jwt` or `-openid-connect`, Kong lets every request through to the backend. If the backend checks it, turn the rule off or [waive](configuration.md#waivers) it.

A plugin counts as a login if its name says so (`auth`, `jwt`, `oidc`, …), also when it is your own. A scheme of type `openIdConnect` with `x-kong-security-openid-connect` is fine too: decK makes a plugin of it with `--generate-security`.

A plugin with `enabled: false` on an operation doesn't make it public when the API has the same plugin: Kong then uses that one. A required header with an `enum` gives an operation several routes, such as `orders_list_0`, and a plugin in a file that is only for `orders_list` leaves the others open.

The rule works the other way around as well: Kong asks for a login, but the description doesn't say so.

### kong/servers-balanced

Kong makes a load balancer of all the entries in `servers`. With a production and a test server in the list, each gets half of the requests. The path and protocol of the first are used for all.

### kong/extension-ignored

Kong doesn't know the name, such as `x-kong-rate-limiting` instead of `x-kong-plugin-rate-limiting`, or it doesn't look in this place. It reads its extensions in the document itself, in a path and in an operation, and `x-kong-tags` only in the document.

### kong/plugin-file-unchecked

Something in the file isn't checked:

- Plugins inside `consumers` or `consumer_groups`, and `_plugin_configs`.
- A plugin that takes its fields from another one with `<<`.
- `services` or `routes` of its own. Apiward reads only `plugins`, though these can be for such a service or route.
- A value that decK fills in later from an environment variable.
- A service or route that Apiward can't compare, because the API has names in other scripts than Latin or with symbols, or no title.

A login with such a value or name doesn't count for `kong/security-enforced`.

### kong/circular-schemas-unchecked

The references lead to parts of each other in so many ways that Apiward stopped looking for circles, so `kong/circular-schemas` can have missed one. `deck file openapi2kong` says whether there is one.

### kong/strip-path

A route from decK has the whole path, so `strip_path: true` removes all of it, and the backend can't tell which operation was meant.

## What these rules don't check

- **The settings inside `config`.** They depend on the plugin and on your version of Kong. `deck gateway validate` asks your Kong.
- **Plugins that your Kong doesn't have.** `deck gateway validate` says so.
