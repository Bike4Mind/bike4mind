---
title: Develop the CLI from Source
description: Build, link, edit and test the B4M CLI from a checkout of the monorepo.
sidebar_position: 18
last_reviewed: 2026-12-16
---

# Develop the CLI from Source

This page covers the contributor workflow for running and changing the B4M CLI from a checkout of the monorepo. To install the released CLI, see [Getting Started](./getting-started.md).

## Prerequisites

- **Node.js 24 or higher** and **pnpm 10 or higher**. The root `package.json` `engines` field requires both, and the CLI package requires Node.js 24 or higher.
- If you use corepack, run `corepack enable` from the repo root. The root `package.json` pins the exact pnpm version in its `packageManager` field. Node.js ships corepack up to, but not including, version 25; on Node.js 25 or later you install corepack separately, for example with `npm install -g corepack`.

## Native dependencies

The CLI depends on two native modules, `better-sqlite3` and `sharp`. Install the workspace dependencies from the repo root:

```bash
pnpm install
```

The CLI package has a `postinstall` script. If `better-sqlite3` fails to load with an error that mentions bindings, the script runs `pnpm rebuild better-sqlite3` for you. If the CLI still reports a native-bindings error, rebuild manually:

```bash
# Rebuild one module
pnpm rebuild better-sqlite3

# Or rebuild all native modules
pnpm rebuild
```

## How the bin chooses source or built code

The `b4m` and `bike4mind` commands both run `packages/cli/bin/bike4mind-cli.mjs`. The script picks a mode on each start:

- If `NODE_ENV` is `development`, it runs source.
- Otherwise, if `packages/cli/dist/index.mjs` does not exist but `packages/cli/src/index.tsx` does, it runs source.
- Otherwise it runs the built bundle `dist/index.mjs`.

In source mode the bin registers `tsx` and imports `src/index.tsx`, and it sets `B4M_SOURCE_MODE=1`. An interactive session also prints `Running from TypeScript source (no dist build)`; `b4m -p` and subcommands such as `b4m models` do not. Because `tsx` reads `src/` on every start, you do not rebuild the CLI between edits to its own source.

## Quick start

From the repo root:

```bash
# 1. Install all workspace dependencies
pnpm install

# 2. Build the @bike4mind/* core packages so the CLI can import their dist/ output
pnpm turbo:core:build

# 3. Point the b4m and bike4mind commands at this checkout
cd packages/cli
pnpm link

# 4. Verify
which b4m
b4m --version
```

Run without arguments, `pnpm link` links the package in the current folder into the global `node_modules`, and makes the binaries in its `bin` field (`b4m` and `bike4mind`) available system-wide.

You can also run the source directly from `packages/cli` with `pnpm dev`, which runs `tsx src/index.tsx` with `B4M_SOURCE_MODE=1`. It skips the bin, so the launch flags in [Flags and Subcommands](./flags.md) do not apply to it.

### Which backend a source run uses

The CLI picks its backend in this order: a custom URL you saved, then the build-time default `B4M_DEFAULT_API_URL`, then, in a source run only, the local dev server at `http://localhost:3000`. A source run reads `B4M_DEFAULT_API_URL` from your shell, so unless you set it, a source run with no custom URL uses `http://localhost:3000`.

- `--api-url <url>` saves `<url>` as your custom URL, clears your sign-in, and exits.
- `--dev` saves `http://localhost:3000` as your custom URL. `--dev` and `--prod` keep a separate sign-in for each backend.
- `--prod` removes the custom URL so the build-time default applies. In a source run without `B4M_DEFAULT_API_URL`, or a build made without it, there is no default to switch to: `--prod` stops with an error and changes nothing.

See [Commands](./commands.md).

## Edit CLI source

Edit files under `packages/cli/src/` and run `b4m`. Source mode picks up your edits on the next start, with no build step.

To run the bundled build instead, which is what an installed CLI runs, build it and start `b4m`. A local build gets a build-time default backend only if `B4M_DEFAULT_API_URL` is set when you build, and it does not fall back to the local dev server, so without one `b4m` asks you to pick a backend:

```bash
pnpm --filter @bike4mind/cli build
b4m   # now runs dist/index.mjs
```

To return to source mode, delete `dist/`:

```bash
rm -rf packages/cli/dist
```

## Edit workspace packages

The CLI imports workspace packages from `b4m-core/*`, among them `@bike4mind/agents`, `@bike4mind/services`, `@bike4mind/utils`, `@bike4mind/mcp`, `@bike4mind/common` and `@bike4mind/llm-adapters`. These resolve through pnpm workspace links to each package's `dist/` output, so a source edit in one of them needs a rebuild before `b4m` sees it.

Rebuild only the package you changed:

```bash
pnpm --filter @bike4mind/agents build
```

Or rebuild the whole core graph:

```bash
pnpm turbo:core:build
```

In source mode, the next `b4m` start picks up the change and the CLI itself does not need a rebuild. The built `dist/` bundles the `@bike4mind/*` packages into itself, so if you run the built CLI, rebuild it too.

### Watch mode

Each core package has a `dev` script that runs `tsdown --watch`. In a separate terminal:

```bash
pnpm --filter @bike4mind/agents dev
```

The package's `dist/` rebuilds when you save. This does not reload an interactive `b4m` session that is already running: exit and start it again.

## Verify your changes

Inside `packages/cli`:

```bash
pnpm typecheck
pnpm test
pnpm test:watch
```

From the repo root, the cached commands run across the workspace:

```bash
pnpm turbo:typecheck
pnpm turbo:test
```

To see debug logs while you run the CLI, pass `--verbose` (alias `-v`):

```bash
b4m --verbose
```

For the full pre-push check across the repo, see the contributor guide in the repository (CONTRIBUTING.md).

## Common pitfalls

- **Do not rebuild the CLI after every source edit.** Source mode already runs your changes live.
- **Use pnpm, not npm, for linking.** The repo declares pnpm as its package manager. Use `pnpm link`.
- **A stale `packages/cli/dist/` hides your source changes.** The bin prefers `dist/index.mjs` when it exists, unless `NODE_ENV` is `development`. If `b4m` shows old behavior, delete `dist/`.
- **Native module errors on first run** (`better-sqlite3`, `sharp`): see [Native dependencies](#native-dependencies).

## Next steps

- [Getting Started](./getting-started.md) for the installed CLI
- [Configuration](./configuration.md) for CLI settings
- [Commands](./commands.md) for the command reference
- [Troubleshooting](./troubleshooting.md) for common errors
