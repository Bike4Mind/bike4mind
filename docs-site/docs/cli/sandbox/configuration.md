---
title: Sandbox Configuration
description: Configure the CLI sandbox's filesystem rules, network filtering, excluded commands and container socket access.
sidebar_position: 3
last_reviewed: 2026-12-22
tags: [configuration, reference, sandbox]
---

# Sandbox Configuration

The sandbox reads its settings from the `sandbox` key of the CLI's JSON config files. This page lists every key and how the config layers combine.

## Config file locations

| Layer | Path | Notes |
|-------|------|-------|
| Global | `~/.bike4mind/config.json` | Your own defaults. The `/sandbox` commands that change a setting save here. Each saves only the setting it changes, never values a project or local layer applied. |
| Project | `.bike4mind/config.json` at the project root | Read only when you trust the project. |
| Local | `.bike4mind/local.json` at the project root | Read only when you trust the project. Meant to stay out of version control. |

The project root is the nearest parent directory that contains `.git`, or the current directory when there is none.

Set `B4M_NO_PROJECT_CONFIG=1` to skip the project and local layers and use only your global config.

### How the layers combine

The project and local layers can only make the sandbox stricter than your global config. The project layer applies first, then the local layer applies to the result. A value that would loosen it is ignored, and the CLI logs "Ignoring repo sandbox override that would loosen posture".

| Key | What a project or local layer can do |
|-----|--------------------------------------|
| `enabled` | Turn the sandbox on, not off |
| `mode` | Raise it to `permissions`; never select `auto-allow` or lower the mode. A layer that sets `mode` without `enabled: true` does not turn on a disabled sandbox. When your global sandbox is disabled, a layer that enables it without a mode gets `permissions` |
| `filesystem.deniedPaths` | Add paths (the lists are combined) |
| `filesystem.allowedReadPaths` | Keep only entries that are also in the list so far (for the local layer, the list after the project layer applied) |
| `filesystem.writeOnlyToWorkingDir` | Set it to `true`, not `false` |
| `network.enabled` | Turn filtering on, not off |
| `network.allowedDomains` | Keep only domains that are also in the list so far (for the local layer, the list after the project layer applied) |
| `excludedCommands` | Keep only commands that are also in the list so far (for the local layer, the list after the project layer applied) |
| `allowUnsandboxedCommands` | Set it to `false`, not `true` |
| `allowContainerSockets` | Set it to `false`, not `true` |
| `platform` | Ignored |

In the global config, `enabled` and `mode` must agree: `enabled: true` needs `auto-allow` or `permissions`, and `mode: "disabled"` needs `enabled: false`.

## Full schema with defaults

```json
{
  "sandbox": {
    "enabled": false,
    "mode": "disabled",
    "filesystem": {
      "writeOnlyToWorkingDir": true,
      "allowedReadPaths": [
        "$HOME/.gitconfig",
        "$HOME/.node_modules"
      ],
      "deniedPaths": [
        "$HOME/.ssh",
        "$HOME/.aws",
        "$HOME/.gnupg",
        "$HOME/.env",
        "$HOME/.claude",
        "$HOME/.bike4mind",
        "$HOME/.npmrc",
        "$HOME/.netrc",
        "$HOME/.config/gh",
        "$HOME/.docker",
        "$HOME/.kube",
        "$HOME/.config/gcloud",
        "$HOME/.azure",
        "/etc/shadow",
        "/etc/passwd"
      ]
    },
    "network": {
      "enabled": false,
      "allowedDomains": [
        "registry.npmjs.org",
        "*.npmjs.org",
        "pypi.org",
        "*.pypi.org",
        "files.pythonhosted.org",
        "crates.io",
        "*.crates.io",
        "rubygems.org",
        "github.com",
        "*.github.com",
        "gitlab.com",
        "*.gitlab.com",
        "bitbucket.org",
        "*.bitbucket.org",
        "*.githubusercontent.com",
        "*.cloudflare.com"
      ]
    },
    "excludedCommands": ["docker", "watchman", "podman"],
    "allowUnsandboxedCommands": true,
    "allowContainerSockets": false,
    "platform": {
      "linux": { "runtime": "bubblewrap" },
      "macos": { "runtime": "seatbelt", "profileTemplate": "default" }
    }
  }
}
```

## Filesystem configuration

### `writeOnlyToWorkingDir`

**Type:** `boolean` | **Default:** `true` | **Platform:** macOS only

When `true`, the Seatbelt profile allows writes only to:

- the working directory and its subdirectories
- `/tmp`, `/private/tmp` and your temp directory (`$TMPDIR`)
- `/dev/null`, `/dev/zero`, `/dev/dtracehelper` and `/dev/fd`

When `false`, writes are allowed everywhere except the denied paths, the protected Git and `.bike4mind` metadata, and, while `allowContainerSockets` is `false`, the container socket locations listed under [`allowContainerSockets`](#allowcontainersockets).

On Linux this key has no effect: writes are always limited to the working directory and the sandbox's own `/tmp` and `/dev`, which are discarded after the command.

On both platforms, `.git` and `.bike4mind` in the working directory and at the repository root stay read-only, as do the Git metadata directories a linked worktree points to.

### `allowedReadPaths`

**Type:** `string[]` | **Default:** `["$HOME/.gitconfig", "$HOME/.node_modules"]`

- **Linux:** an entry outside your home directory is mounted read-only into the sandbox. Your home directory is always mounted read-only, so entries inside it change nothing.
- **macOS:** the profile already allows reads everywhere except the denied paths, so this list does not widen access.

An entry that is inside a denied path, or is a denied path, is dropped. Configuring this key replaces the default list, so include every entry you want to keep.

Supports [path variable expansion](#path-variable-expansion).

### `deniedPaths`

**Type:** `string[]` | **Default:** see the `deniedPaths` list in the [full schema](#full-schema-with-defaults)

Paths blocked for reading and writing. The built-in defaults are always enforced: entries you configure are added to them, and removing a default from your config does not remove it. Symlinks are followed, so a denied path is also blocked at its real location.

- **macOS:** reads and writes are rejected.
- **Linux:** a denied directory is replaced by an empty mount and a denied file by an empty read-only file, so commands see missing or empty content rather than a permission error. A denied path that does not exist when the command starts is skipped.

Supports [path variable expansion](#path-variable-expansion).

## Network configuration

### `enabled`

**Type:** `boolean` | **Default:** `false`

When `true`, the CLI starts a filtering proxy on `127.0.0.1` with an automatically assigned port when the sandbox is enabled. If the proxy fails to start, network access stays off. `/sandbox:network on|off` changes this key at runtime.

With network off, IP network access is denied for sandboxed commands, including connections to services on your machine's loopback. On Linux the command can still use loopback inside its own network namespace.

With network on, the CLI passes the proxy to commands through `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` (and lowercase forms), sets `NO_PROXY` to `localhost,127.0.0.1,::1`, and sets `NODE_USE_ENV_PROXY=1`. The only IP connection a command can open is to the proxy, so a tool that ignores the proxy variables fails to connect.

- **macOS:** the profile allows outbound loopback connections only to the proxy port. This also blocks a command from connecting to a server it started itself on another loopback port, such as a test server. The DNS resolver socket is always denied, so host names resolve only through the proxy.
- **Linux:** the command runs in its own network namespace with only loopback. The proxy is mounted into it as a unix socket, and `socat` inside the sandbox relays the proxy port on the sandbox's loopback to that socket. `socat` must be installed; without it, sandboxed commands fail with "Sandbox network on Linux requires socat; install it or turn sandbox network off". Connections to a server the command starts on loopback inside the sandbox work.

Node.js documents `NODE_USE_ENV_PROXY` as added in v24.0.0 and v22.21.0 ([Node.js CLI docs](https://nodejs.org/api/cli.html#node_use_env_proxy1)).

### `allowedDomains`

**Type:** `string[]` | **Default:** see the [full schema](#full-schema-with-defaults)

Domains the proxy forwards to. It handles `CONNECT` requests (HTTPS) and plain HTTP requests, and answers a blocked request with `403`.

- **Exact match:** `github.com` matches only `github.com`.
- **Wildcard:** `*.github.com` matches `api.github.com`, but not `github.com` itself.
- Matching ignores case, a port and a trailing dot.

Configuring this key replaces the default list. `/sandbox:trust-domain` adds to it.

## Excluded commands

### `excludedCommands`

**Type:** `string[]` | **Default:** `["docker", "watchman", "podman"]`

Commands that run outside the sandbox. The CLI compares the first word of the command, after any leading `NAME=value` assignments and with any directory path removed, against this list exactly. `docker compose up` and `/usr/bin/docker ps` both match `docker`.

### `allowUnsandboxedCommands`

**Type:** `boolean` | **Default:** `true`

- **`true`:** excluded commands run unsandboxed with the normal permission prompt. When the sandbox denies a command that is not running in the background, the CLI asks before retrying it outside the sandbox.
- **`false`:** excluded commands are blocked and recorded as violations, and the retry outside the sandbox is not offered. With no sandbox runtime installed, every command the agent runs is blocked until you install one (see [Troubleshooting](./troubleshooting.md)).

### `allowContainerSockets`

**Type:** `boolean` | **Default:** `false`

With `false`, sandboxed commands cannot connect to container engine API sockets at these locations:

- `/var/run/docker.sock` and `/run/docker.sock`
- `/run/podman` and `$TMPDIR/podman`
- `~/.docker` and `~/Library/Containers/com.docker.docker/Data`
- `~/.colima`, `~/.lima`, `~/.rd`, `~/.orbstack` and `~/.local/share/containers`
- `$XDG_CONFIG_HOME/colima` (default `~/.config/colima`), `$COLIMA_HOME` and `$LIMA_HOME`
- `docker.sock` and `podman` under `$XDG_RUNTIME_DIR`
- the `unix://` socket named by `$DOCKER_HOST` or `$CONTAINER_HOST`

- **macOS:** the profile denies connecting to these sockets, also at the target of a symlink. It also denies writes inside the listed locations and to each of their parent directory entries, so a socket cannot be renamed out from under the rule. These write denies apply even with `writeOnlyToWorkingDir: false`.
- **Linux:** the sandbox never mounts `/run` or `/var/run`. Of the other locations, a directory that exists is hidden behind an empty mount and a file that exists, such as a socket, is replaced by `/dev/null`. A location that contains the working directory is not hidden.

A repo layer can set this to `false` but never `true`. The `docker` and `podman` commands themselves are in `excludedCommands`, so they run outside the sandbox and are not affected.

## Platform configuration

The CLI picks the runtime from the operating system at startup: Seatbelt on macOS, Bubblewrap on Linux.

- `platform.macos.runtime` accepts only `"seatbelt"`, and `platform.linux.runtime` only `"bubblewrap"`.
- `platform.macos.profileTemplate` defaults to `"default"`. The runtime does not read it; the profile is generated from the settings above.
- `platform.linux.seccompProfile` is optional, has no default and applies only on Linux. Set it to the path of a compiled seccomp (cBPF) program file. When set, the CLI opens the file and hands it to Bubblewrap's `--seccomp` option as a file descriptor when it wraps a command. If the file cannot be opened or is not a regular file, the command is not run and the CLI reports an error. A project or local layer cannot set `platform`.

On Windows and other platforms there is no runtime, so `platform` has no effect. If the sandbox is enabled but the runtime binary is not on your `PATH`, the CLI prints a warning at startup.

## Path variable expansion

These are expanded in `allowedReadPaths` and `deniedPaths`:

| Variable | Expands to |
|----------|-----------|
| `$HOME` | Your home directory |
| `$USER` | Your user name |
| `~/` | Your home directory followed by `/` |

## Example configurations

### Global: sandbox on, network off

In `~/.bike4mind/config.json`:

```json
{
  "sandbox": {
    "enabled": true,
    "mode": "auto-allow"
  }
}
```

### Global: strict

Sandboxed commands go through the normal permission prompt, network goes through a short allowlist, and excluded commands are blocked:

```json
{
  "sandbox": {
    "enabled": true,
    "mode": "permissions",
    "network": {
      "enabled": true,
      "allowedDomains": [
        "registry.npmjs.org",
        "github.com",
        "*.github.com"
      ]
    },
    "allowUnsandboxedCommands": false
  }
}
```

### Project: require the sandbox for everyone

In `.bike4mind/config.json`, committed to the repository. For anyone who trusts the project, this turns the sandbox on (in `permissions` mode when their global config has it disabled) with network filtering, using only the domains on this list that are also on their global allowlist:

```json
{
  "sandbox": {
    "enabled": true,
    "network": {
      "enabled": true,
      "allowedDomains": [
        "registry.npmjs.org",
        "*.npmjs.org",
        "github.com",
        "*.github.com"
      ]
    }
  }
}
```

A project or local layer cannot add a domain that is not in your global list. To allow an extra domain, add it to your global config or run `/sandbox:trust-domain`. In a project that sets its own list, the domain must be on that list too.

## Next steps

- [Sandbox overview](./index.md) - what the sandbox restricts on each platform
- [Commands](./commands.md) - the sandbox slash commands
- [Troubleshooting](./troubleshooting.md) - common issues and solutions
