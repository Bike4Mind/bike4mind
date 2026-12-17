---
title: CLI Sandbox
description: Run the commands the CLI agent executes inside an OS-level sandbox on macOS (Seatbelt) or Linux (Bubblewrap).
sidebar_position: 1
last_reviewed: 2026-12-16
tags: [security, sandbox, isolation]
---

# CLI Sandbox

The CLI sandbox runs the shell commands the agent executes through its `bash_execute` tool inside an OS-level sandbox: macOS Seatbelt (`sandbox-exec`) or Linux Bubblewrap (`bwrap`).

The sandbox is off by default. Other tools, such as the file tools, are not wrapped by the sandbox.

## Platform support

| Platform | Runtime | Binary the CLI looks for on your `PATH` |
|----------|---------|------------------------------------------|
| macOS | Seatbelt | `sandbox-exec` |
| Linux | Bubblewrap | `bwrap`; network filtering also needs `socat` |
| Windows and other platforms | None | - |

The CLI detects the platform at startup. On a platform with no runtime, or when the binary is not on your `PATH`, `/sandbox:enable` and `/sandbox:mode` print "Sandbox runtime not available on this platform" and change nothing. If your config already enables the sandbox on such a platform, the CLI prints a warning at startup.

## Quick start

```text
/sandbox:enable          # Enable the sandbox in auto-allow mode
/sandbox                 # Show status
/sandbox:disable         # Disable it
```

The setting is saved to your global config, `~/.bike4mind/config.json`. The saved sandbox block is the settings in effect for the session, so it includes any values a trusted project's config applied. The interactive CLI, headless mode and the ACP server all build the sandbox from the same config.

`/sandbox:disable` also turns network filtering off and saves `network.enabled: false`, so a later `/sandbox:enable` starts with network filtering off. Turn it back on with `/sandbox:network on`.

## What the sandbox restricts

### Filesystem

| | macOS (Seatbelt) | Linux (Bubblewrap) |
|---|---|---|
| Reads | Allowed everywhere except the denied paths | Only `/usr`, `/bin`, `/lib`, `/lib64`, `/sbin`, `/etc`, your home directory, the working directory, any `allowedReadPaths` outside your home, and the sandbox's own `/dev`, `/proc` and empty `/tmp` are visible; denied paths are hidden |
| Writes | The working directory, `/tmp`, `/private/tmp`, your temp directory (`$TMPDIR`) and a few device files such as `/dev/null`. With `writeOnlyToWorkingDir: false`, writes are allowed everywhere except the paths below | The working directory and the sandbox's own `/tmp` and `/dev`, which are discarded when the command ends. `writeOnlyToWorkingDir` has no effect |
| Denied paths | Reads and writes are rejected | Directories are replaced by an empty mount and files by an empty read-only file, so commands see missing or empty content |

- The default denied paths cover SSH and GPG keys, cloud and container credentials, CLI credential stores such as `~/.bike4mind` and `~/.config/gh`, `~/.npmrc`, `~/.netrc`, `/etc/shadow` and `/etc/passwd`. See [`deniedPaths`](./configuration.md#deniedpaths).
- `.git` and `.bike4mind` in the working directory and at the repository root stay read-only on both platforms, as do the Git metadata directories a linked worktree points to. Git commands that write metadata, such as `git add` and `git commit`, fail inside the sandbox.
- On Linux, each sandboxed command creates a `.bike4mind` directory in the working directory if it does not exist, and a command cannot use `.git`, `.bike4mind` or a directory inside them as its working directory.

### Working directory

A sandboxed command must run inside the directory the CLI started in, or inside a directory you added with `/add-dir`. Otherwise the CLI blocks it with "working directory ... is outside the sandbox writable root". With the default settings, the command's working directory is the only directory it can write to besides the temp locations above.

### Network

Network access is off by default. With it off, sandboxed commands cannot reach the network or services listening on your machine's loopback. On macOS all IP traffic is denied, loopback included. On Linux the command runs in its own network namespace, so it can still use loopback inside that namespace, for example a test server it starts itself.

When you turn network filtering on (`/sandbox:network on` or `network.enabled: true`), the CLI starts a filtering proxy on `127.0.0.1` and passes it to commands through `HTTP_PROXY`, `HTTPS_PROXY` and `ALL_PROXY`. The proxy only forwards to domains on the allowlist:

- The default allowlist covers npm, PyPI, crates.io, RubyGems, GitHub, GitLab, Bitbucket and `*.cloudflare.com`.
- A blocked domain is reported in the terminal and recorded as a violation.
- Add a domain with `/sandbox:trust-domain <domain>`.

See [Network configuration](./configuration.md#network-configuration) for the per-platform details.

Container engine sockets are blocked on both platforms unless you set [`allowContainerSockets`](./configuration.md#allowcontainersockets).

## Sandbox modes

| Mode | Behavior |
|------|----------|
| `disabled` | No sandboxing. The default. |
| `auto-allow` | Sandboxed commands run without a permission prompt, except commands the CLI classifies as high risk, which still prompt. A tool your configuration denies or disables is refused instead. |
| `permissions` | Commands are sandboxed and still go through the normal permission prompt. |

`/sandbox:enable` always sets `auto-allow`. Use `/sandbox:mode permissions` to switch.

## When a command runs outside the sandbox

- **Excluded commands.** When the command name is in `excludedCommands`, after leading `VAR=value` assignments and any directory path (so `FOO=1 /usr/bin/docker ps` matches `docker`) (default `docker`, `watchman`, `podman`), it runs unsandboxed with the normal permission prompt. With `allowUnsandboxedCommands: false` it is blocked instead.
- **Retry after a denial.** When a sandboxed command exits with a non-zero code and its output has a line starting with `sandbox-exec:` or `bwrap:`, or the text "Operation not permitted", the CLI asks whether to run it again outside the sandbox, with full system access. Auto-accept, session trust and trusted tools do not answer this prompt. Approving it for the session skips the question for the same command in the same directory, except for high-risk commands, which always ask. Commands started in the background, or called with `yield_time_ms`, are never retried. With `allowUnsandboxedCommands: false` the prompt is not offered. In headless mode the request is denied unless you pass `--dangerously-skip-permissions`; the ACP server asks the connected client and denies the request if there is no answer within 5 minutes. When a retry is denied, the agent receives the sandbox error.
- **Sandbox off.** While the sandbox is disabled, commands run with the normal permission prompts.

## Limitations

- **Not a container.** The sandbox shares the host kernel.
- **No CPU or memory limits.** Neither runtime sets resource limits.
- **Process isolation differs by platform.** On Linux, Bubblewrap runs the command in its own namespaces (`--unshare-all`). On macOS, the runtime applies a Seatbelt profile through `sandbox-exec` and creates no namespaces.

## Next steps

- [Commands](./commands.md) - all nine sandbox slash commands
- [Configuration](./configuration.md) - config schema and examples
- [Troubleshooting](./troubleshooting.md) - common issues and solutions
