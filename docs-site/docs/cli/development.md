---
title: Develop the CLI from Source
description: Build, link, edit and test the B4M CLI from a checkout of the monorepo.
sidebar_position: 18
---

# Develop the CLI from Source

This page covers the contributor workflow for running and changing the B4M CLI from a checkout of the monorepo. To install the released CLI, see [Getting Started](./getting-started.md).

## Prerequisites

- **Node.js 24 or higher** and **pnpm 10 or higher**. The root `package.json` `engines` field requires both, and the CLI package requires Node.js 24 or higher.
- If you use corepack, run `corepack enable` from the repo root. The root `package.json` pins the exact pnpm version in its `packageManager` field.

## Native dependencies

The CLI depends on two native modules, `better-sqlite3` and `sharp`. Install the workspace dependencies from the repo root:

```bash
pnpm install
```

The CLI package has a `postinstall` script. If `better-sqlite3` fails to load with a bindings error, the script runs `pnpm rebuild better-sqlite3` for you. If the CLI still reports a native-bindings error, rebuild manually:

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

In source mode the bin registers `tsx` and imports `src/index.tsx`, and it prints `Running from TypeScript source (no dist build)`. It also sets `B4M_SOURCE_MODE=1`. Because `tsx` reads `src/` on every start, you do not rebuild the CLI between edits to its own source.

## Quick start

From the repo root:

```bash
# 1. Install all workspace dependencies
pnpm install

# 2. Build the @bike4mind/* core packages so the CLI can import their dist/ output
pnpm turbo:core:build

# 3. Point the b4m and bike4mind commands at this checkout
cd packages/cli
pnpm link --global

# 4. Verify
which b4m
b4m --version
```

After step 3, running `b4m` anywhere on your machine runs this working tree. Run `pnpm link --global` again if you move or rename the repo.

You can also run the source directly from `packages/cli` with `pnpm dev`, which runs `tsx src/index.tsx` with `B4M_SOURCE_MODE=1`.

### Which backend a source run uses

A source run has no build-time default API URL, so `b4m` falls back to the local dev server at `http://localhost:3000`. A custom URL set with `--api-url`, or a build-time default, takes precedence over that fallback. To use a different backend, pass `--dev` (local dev server) or `--prod` (Bike4Mind production), or set your own URL with `--api-url <url>`. See [Commands](./commands.md).

## Edit CLI source

Edit files under `packages/cli/src/` and run `b4m`. Source mode picks up your edits on the next start, with no build step.

To run the bundled build instead, which is what an installed CLI runs, build it and start `b4m`:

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

The next `b4m` start picks up the change. The CLI itself does not need a rebuild.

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
- **Use pnpm, not npm, for linking.** The repo declares pnpm as its package manager. Use `pnpm link --global`.
- **A stale `packages/cli/dist/` hides your source changes.** The bin prefers `dist/index.mjs` when it exists, unless `NODE_ENV` is `development`. If `b4m` shows old behavior, delete `dist/`.
- **Native module errors on first run** (`better-sqlite3`, `sharp`): see [Native dependencies](#native-dependencies).

## Next steps

- [Getting Started](./getting-started.md) for the installed CLI
- [Configuration](./configuration.md) for CLI settings
- [Commands](./commands.md) for the command reference
- [Troubleshooting](./troubleshooting.md) for common errors
