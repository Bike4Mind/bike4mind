---
title: Sandbox Commands
description: Reference for the /sandbox slash commands that control the CLI's OS-level sandbox.
sidebar_position: 2
last_reviewed: 2026-12-22
tags: [reference, commands, sandbox]
---

# Sandbox Commands

These slash commands control the [CLI sandbox](./index.md). Commands that change a setting save it to your global config, `~/.bike4mind/config.json`. Each command saves only the setting it changes: your other sandbox settings stay as they are, and values a trusted project's config applied to the session are not saved there.

A command applies to the current session at once. A trusted project's stricter values apply again the next time the CLI starts there.

## Quick reference

| Command | Arguments | Description |
|---------|-----------|-------------|
| `/sandbox` | - | Show sandbox status and configuration |
| `/sandbox:enable` | - | Enable the sandbox in `auto-allow` mode |
| `/sandbox:disable` | - | Disable the sandbox and network filtering |
| `/sandbox:mode` | `<auto-allow\|permissions>` | Set the sandbox mode |
| `/sandbox:network` | `<on\|off>` | Turn filtered network egress on or off |
| `/sandbox:trust-domain` | `<domain> [...]` | Add domains to the network allowlist |
| `/sandbox:domains` | - | Show the network allowlist |
| `/sandbox:violations` | `[count]` | Show recent sandbox violations |
| `/sandbox:violations:clear` | - | Clear the violation log |

## `/sandbox`

Shows the sandbox status, configuration and counters for the current CLI session.

```text
Sandbox Status:
  Enabled:   Yes
  Mode:      auto-allow
  Platform:  darwin
  Runtime:   seatbelt
  Available: Yes

Filesystem Config:
  Write only to CWD: true
  Allowed reads: $HOME/.gitconfig, $HOME/.node_modules
  Denied paths:  $HOME/.ssh, $HOME/.aws, ...
  Excluded cmds: docker, watchman, podman

Network Filtering:
  Enabled:  Yes
  Proxy:    running on port 54321
  Domains:  16 allowed

Session Stats:
  Total commands: 45
  Sandboxed:     42
  Unsandboxed:   3
  Blocked:       0
  Violations:    1
```

The session counters start at zero when the CLI starts and reset when you run `/sandbox:violations:clear`.

## `/sandbox:enable`

Enables the sandbox in `auto-allow` mode, including when it was in `permissions` mode.

```text
/sandbox:enable
```

1. If no sandbox runtime is available, prints "Sandbox runtime not available on this platform" and stops.
2. Sets the mode to `auto-allow`.
3. If `network.enabled` is `true` in your config, starts the network proxy and prints its port. If the proxy fails to start, it prints a warning, network access stays off, and it saves `network.enabled: false`.
4. Saves the mode and prints "Sandbox enabled (auto-allow mode)".

## `/sandbox:disable`

```text
/sandbox:disable
```

Turns network filtering off and stops the proxy, sets the mode to `disabled`, saves both settings and prints "Sandbox disabled". Because it saves `network.enabled: false`, run `/sandbox:network on` after re-enabling if you want network access again.

## `/sandbox:mode`

```text
/sandbox:mode <auto-allow|permissions>
```

- `auto-allow` - sandboxed commands run without a permission prompt, except high-risk commands.
- `permissions` - sandboxed commands go through the normal permission prompt.

Any other argument prints the usage line. The command needs an available runtime, enables the sandbox if it was disabled, saves the mode and prints "Sandbox mode set to: `<mode>`". It does not start or stop the network proxy.

## `/sandbox:network`

```text
/sandbox:network <on|off>
```

- `on` - needs an available runtime. Starts the filtering proxy and allows egress through it. Prints "Sandbox network egress enabled (proxy-aware clients filtered on port `<port>`)". If the proxy does not start, prints "Failed to start the network proxy; network stays disabled (fail-closed)."
- `off` - stops the proxy and prints "Sandbox network disabled (fail-closed)". This works on any platform.

Either way, the command saves only `network.enabled` to your global config. If the proxy does not start, it saves `false`.

## `/sandbox:trust-domain`

```text
/sandbox:trust-domain <domain> [domain2] ...
```

Adds each domain to `network.allowedDomains`, updates the running proxy at once, and saves the domains you named to the list in your global config. A domain already on the list is not stored twice. The output lists `Added: <domain>` for every domain you name, including one already on the list, then "Trusted N domain(s)", where N counts every domain you named. If saving fails, the domains apply for the current session only and the command prints a warning.

A trusted project can narrow the allowlist. Its narrower list still applies the next time the CLI starts there, even after you add a domain with this command.

```text
/sandbox:trust-domain api.example.com
/sandbox:trust-domain *.example.com
```

Matching rules:

- `*.example.com` matches `api.example.com` but not `example.com` itself.
- Matching ignores case, a port and a trailing dot.

## `/sandbox:domains`

```text
/sandbox:domains
```

Prints "Allowed domains (N):" followed by the allowlist in sorted order.

## `/sandbox:violations`

```text
/sandbox:violations [count]
```

Shows the most recent violations, newest first. `count` defaults to 20. When there is nothing to show, for example with none recorded or a `count` of 0, it prints "No sandbox violations recorded."

Each entry shows:

- `FS` (yellow) for a filesystem violation or `NET` (cyan) for a network violation
- the local time
- what blocked it: `sandbox`, `proxy` or `config`
- the path or domain, when known
- a detail line of up to 120 characters

Where violations come from:

| Blocked by | Recorded when |
|------------|---------------|
| `proxy` | The network proxy refuses a domain that is not on the allowlist |
| `config` | The CLI blocks a command before it runs: an excluded command while `allowUnsandboxedCommands` is `false`, or a working directory outside your workspace |
| `sandbox` | A sandboxed command's output contains a `sandbox-exec: deny(...)` line or a line starting with `bwrap:` |

Violations are kept in `~/.bike4mind/violations.jsonl` across sessions. The log keeps the newest 5,000 entries.

## `/sandbox:violations:clear`

```text
/sandbox:violations:clear
```

Deletes `~/.bike4mind/violations.jsonl`, which holds the violations from all your sessions, resets the session counters shown by `/sandbox`, and prints "Violation log cleared."

## Next steps

- [Sandbox overview](./index.md) - what the sandbox restricts on each platform
- [Configuration](./configuration.md) - config schema and examples
- [Troubleshooting](./troubleshooting.md) - common issues and solutions
