---
title: Plugins
description: Install, write and manage plugins that add tools, system-prompt text and slash commands to the interactive B4M CLI.
sidebar_position: 15
last_reviewed: 2026-12-16
---

# Plugins

A plugin is an npm package that adds tools, a system-prompt section, slash commands and optionally WebSocket handlers to the interactive `b4m` session without changing the CLI itself.

## Manage plugins

```bash
b4m plugin add @someone/b4m-plugin-foo     # install from npm
b4m plugin add github:user/b4m-plugin-foo  # install from GitHub
b4m plugin add file:/path/to/local/plugin  # install a local directory
b4m plugin list                            # show installed plugins and their state
b4m plugin remove foo                      # uninstall and disable
```

`b4m plugin add <spec>` accepts these spec forms:

- an npm package name, optionally with a version or tag appended after an `@` (for example `name`, or a scoped `@scope/name`)
- `github:user/repo`, or the `user/repo` shorthand, optionally followed by `#ref`
- `file:<path>`

Any other spec, or one that contains spaces or shell characters such as `;`, `$` or quotes, is rejected with `Unsupported plugin spec`.

`b4m plugin remove <name>` matches an installed plugin by its config key, its package name, or its short name (the package name without its scope, with or without a `b4m-plugin-` prefix). If a short name matches more than one plugin, the command lists the matches and exits so you can use the full name.

Plugins install to `~/.bike4mind/plugins/`. The CLI installs them with `npm install --prefix`, so npm must be available. An install or uninstall that fails, or takes longer than 2 minutes, exits with an error. Each plugin is gated by a key in the `features` map of your config:

- `b4m plugin add` sets that key to `true` for a newly installed plugin you asked for. A dependency that happens to carry its own plugin manifest is not enabled automatically, and adding a plugin that is already installed does not re-enable it.
- If the manifest of the new package is invalid, `b4m plugin add` warns that it will not load until the manifest is fixed, and enables nothing.
- A package with no `b4m-plugin` field installs, but `b4m plugin add` warns that it will not load as a plugin.
- `b4m plugin remove` uninstalls the package and sets the key to `false`. For a plugin with an invalid manifest it only uninstalls the package.
- Every installed plugin with a valid manifest also appears in the `/config` editor as a `Plugin: <name>` toggle.
- A newly installed plugin loads the next time you start `b4m`. Toggling an already-installed plugin in `/config` reloads the feature modules in place.

`b4m plugin list` prints each plugin as its name and version, whether it is enabled or disabled, and its config key. A plugin whose manifest is invalid is listed with the reason instead.

## Write a plugin

A plugin declares itself with a `b4m-plugin` field in its `package.json`:

```json
{
  "name": "@someone/b4m-plugin-foo",
  "type": "module",
  "b4m-plugin": { "entry": "./dist/index.js", "configKey": "foo" }
}
```

- `entry` (required) is the module the CLI imports. It must resolve to a file inside the package.
- `configKey` (optional, defaults to the package name) is the `features` key that gates the plugin. It cannot be `tavern`, which a built-in feature uses, or the name of a built-in JavaScript object property (such as `constructor`), and two plugins cannot share a key.

The entry default-exports a factory. The factory receives a context, currently `{ logger }`, whose `debug`, `info`, `warn` and `error` methods write to the CLI debug log with a `[plugin:<name>]` prefix; `info`, `warn` and `error` also print to the terminal. The factory can be async and returns the module object:

```js
export default ctx => ({
  name: 'foo', // unique module name
  description: 'What this plugin does',
  getTools: () => [
    {
      toolFn: async args => 'result', // invoked when the agent calls the tool
      toolSchema: {
        name: 'foo_tool',
        description: 'What the tool does',
        parameters: { type: 'object', properties: {} }, // JSON Schema
      },
    },
  ],
  getSystemPromptSection: () => 'Extra system-prompt text (or an empty string)',
  getCommands: () => [{ name: 'foo', description: '...', execute: args => {} }], // optional
  registerWsHandlers: wsManager => {}, // optional
  dispose: () => {}, // optional, runs when /config feature toggles change or the session ends
});
```

`name`, `description`, `getTools` and `getSystemPromptSection` are required. Each tool needs a `toolFn`, and a `toolSchema` with a non-empty `name`, a string `description` and `parameters` of the form `{ type: 'object', properties: { ... } }`. A tool name must not collide with a CLI tool, a built-in feature's tool, another plugin's tool, or another tool in the same plugin. A plugin's module `name` must not match one already registered.

Write tool objects out structurally as shown. The CLI bundles its `@bike4mind/*` packages inside itself rather than installing them as dependencies, so it does not provide them to a plugin; the context passed to the factory is all the CLI hands a plugin.

## Limitations and trust

- **Plugins run in-process with your privileges.** Installing one runs `npm install` without `--ignore-scripts`, so its install scripts run, and enabling it executes its code inside the CLI. Only install plugins you trust.
- **Plugin tools ask before they run.** A plugin tool prompts for permission each time it runs until you allow it for the session or always. Auto-accept mode (Shift+Tab) does not skip that prompt, plan mode blocks plugin tools, and a tool listed in `tools.disabled` or in a project's `tools.denied` never runs. A plugin cannot mark its tools as read-only.
- **Interactive mode only.** Headless (`b4m -p`) and ACP sessions do not load feature modules or plugins.
- **A plugin that fails to load never blocks the CLI.** A bad manifest, an import error, a factory that throws, a malformed tool or a duplicate name causes the plugin to be skipped. At startup the CLI prints `Plugins skipped: <names> (see debug log)` and writes the reason to the debug log, except for manifest problems, which are not logged there. When a `/config` toggle reloads plugins, a skipped plugin prints `Plugin <name> skipped: <reason>`. `b4m plugin list` shows the reason for manifest problems.
- **Live WebSocket events depend on the event connection.** `registerWsHandlers` is called only when the CLI opened its event connection at startup, which it does only when you are signed in and the built-in `tavern` feature is enabled. A plugin enabled from `/config` while that connection is open gets its handlers registered right away; otherwise it receives no live events, and its tools and commands work without them.

## Next steps

- [Commands reference](./commands.md)
- [Configuration](./configuration.md)
- [MCP integration](./mcp-integration.md)
