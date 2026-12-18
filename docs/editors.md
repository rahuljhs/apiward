# Editors

See the same results as in CI while you type, including edits you haven't saved.

## VS Code

Install [Apiward from the Marketplace](https://marketplace.visualstudio.com/items?itemName=apiward.apiward-vscode), or search for "Apiward" in the Extensions view, or run:

```sh
code --install-extension apiward.apiward-vscode
```

Each [release](https://github.com/rahuljhs/apiward/releases) also has the same extension as `apiward-vscode.vsix`, for computers without access to the Marketplace.

It needs nothing else: Apiward is inside it and runs on VS Code's own Node.js.

| | |
|---|---|
| Folder with `.apiward.yaml` | The project's rules, baselines and waivers, on every file its APIs use. Mistakes in the configuration are shown in it |
| Any other OpenAPI file | The specification's rules and `apiward:recommended` |
| `$ref` | Go to Definition, also into other files. Hover to see the definition |
| Quick fixes | For the problems below, on the light bulb (<kbd>⌘.</kbd> or <kbd>Ctrl+.</kbd>) |
| Rule names in `.apiward.yaml` | Hover to see what a rule checks and why |

Quick fixes are offered for:

- a misspelled field, value or `$ref`
- a path parameter that isn't declared or isn't marked `required`
- a missing `operationId`, or a tag that isn't in the top-level list
- an operation without a security requirement that is meant to be public
- a server that uses `http`, and YAML values that need quotes

A fix changes only what it says: your comments and formatting stay.

Rules written in TypeScript or JavaScript run in a sandbox that needs Node 26 or later. Until VS Code includes it, set `apiward.nodePath` to a Node 26 to see them; otherwise they are skipped in the editor and still run in CI. They never run in a folder you haven't trusted.

Breaking changes aren't shown in the editor; use [`apiward diff`](breaking-changes.md).

## Other editors

Without any setup, `npx apiward check --watch` in a terminal checks again each time you save.

Any editor with a Language Server Protocol client can run the server in the npm package:

```sh
npx apiward lsp
```

It speaks LSP over stdin and stdout. Start it for YAML, JSON and GraphQL files. For example, in Neovim 0.11 or later, with `npm install --global apiward`:

```lua
vim.lsp.config("apiward", {
  cmd = { "apiward", "lsp" },
  filetypes = { "yaml", "json", "graphql" },
  root_markers = { ".apiward.yaml", ".git" },
})
vim.lsp.enable("apiward")
```

To run TypeScript rules only in folders you trust, send `{ "trusted": false }` as `initializationOptions` for the others.
