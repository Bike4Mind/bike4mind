---
title: Sandbox Troubleshooting
description: Symptoms, causes and fixes for common CLI sandbox problems on macOS and Linux.
sidebar_position: 4
last_reviewed: 2026-12-16
tags: [troubleshooting, sandbox]
---

# Sandbox Troubleshooting

Common problems with the [CLI sandbox](./index.md), with their causes and fixes.

## "Sandbox runtime not available"

**Symptoms:** `/sandbox:enable` or `/sandbox:mode` prints "Sandbox runtime not available on this platform". Or, when your config already enables the sandbox, startup prints "Sandbox: enabled but runtime not available on this platform". With `allowUnsandboxedCommands: false`, every command the agent runs is blocked with "no sandbox runtime is available on this platform".

**Cause:** The platform is not macOS or Linux, or the runtime binary is not on your `PATH`. The CLI looks for `sandbox-exec` on macOS and `bwrap` on Linux.

**Solution:**

- **macOS:** check that `sandbox-exec` is on your `PATH`:
  ```bash
  which sandbox-exec
  ```
- **Linux:** install Bubblewrap, which provides `bwrap`, with your distribution's package manager, then check:
  ```bash
  which bwrap
  ```
- **Windows:** the sandbox is not available.

## A command fails with a permission error

**Symptoms:** A command fails with "Operation not permitted" or a read-only error, or a file looks missing or empty.

**Cause:** The sandbox blocked a read of a denied path or a write outside the allowed locations. See [What the sandbox restricts](./index.md#what-the-sandbox-restricts).

**Solution:**

1. When the command exits with an error and its output contains "Operation not permitted" or a line starting with `sandbox-exec:` or `bwrap:`, the CLI asks whether to run it again outside the sandbox: **Retry once without sandbox**, **Allow this command unsandboxed for the session**, or **Deny**. Approve only if you have reviewed the command, because the retry runs it without the sandbox's restrictions. A session approval covers the same command in the same directory, so the question is not asked again for it; a high-risk command is asked about every time. The question is not asked for commands started in the background or with `yield_time_ms`, or when `allowUnsandboxedCommands` is `false`; the agent receives the sandbox error instead. In headless mode the retry is declined unless you pass `--dangerously-skip-permissions`, which approves it.
2. For a write, run the command from the directory it needs to write in, or add that directory with `/add-dir` and run the command there. Writes to `/tmp` also work: on macOS `/tmp`, `/private/tmp` and your temp directory (`$TMPDIR`) are writable, and with `writeOnlyToWorkingDir: false` writes are allowed everywhere except the protected paths; on Linux each command gets its own empty `/tmp`, discarded when it ends. See [What the sandbox restricts](./index.md#what-the-sandbox-restricts).
3. On Linux, a read outside your home directory, the working directory and the system directories needs an `allowedReadPaths` entry. On macOS, reads are blocked only for denied paths, and an `allowedReadPaths` entry cannot override a denied path on either platform.

## Private registry authentication fails

**Symptoms:** A package command cannot find registry credentials, returns an authentication error, or reads an empty configuration file.

**Cause:** Credential stores such as `~/.npmrc` and `~/.netrc` are denied by default and cannot be removed from the denied list. On Linux, a denied file appears empty.

**Solution:** Review the command and run it outside the sandbox, through the retry prompt when it is offered or by disabling the sandbox for that step. Re-enable the sandbox before you continue. Do not copy credentials into the project.

## Git staging or commits fail

**Symptoms:** Git cannot create a lock file, stage files or write a commit while the sandbox is enabled.

**Cause:** `.git` and `.bike4mind` are read-only inside the sandbox on both platforms, whatever `writeOnlyToWorkingDir` is set to.

**Solution:** Review the Git command and run it outside the sandbox, through the retry prompt when it is offered or by disabling the sandbox for that step, then re-enable it. Read-only Git commands such as `git status` and `git diff` work inside the sandbox.

## Network request blocked

**Symptoms:** `curl`, `npm install` or another network command fails. The terminal shows "BLOCKED Network proxy denied connection to `<domain>`" with a `/sandbox:trust-domain` tip.

**Cause:** The domain is not on the network allowlist.

**Solution:**

1. Check which domains were blocked:
   ```text
   /sandbox:violations
   ```
2. Add the domain:
   ```text
   /sandbox:trust-domain api.example.com
   ```
3. For many subdomains, use a wildcard:
   ```text
   /sandbox:trust-domain *.example.com
   ```

Each network violation shows the method, such as `CONNECT` for HTTPS or `GET` for plain HTTP.

If network commands fail and nothing is reported as blocked, run `/sandbox`. When **Network Filtering** shows `Enabled:  No`, sandboxed commands have no network access; turn filtering on with `/sandbox:network on`.

## Linux: "Sandbox network on Linux requires socat"

**Symptoms:** With network filtering on, every sandboxed command fails with "Sandbox network on Linux requires socat; install it or turn sandbox network off".

**Cause:** On Linux, sandboxed commands reach the proxy only through `socat`, which is not on your `PATH`.

**Solution:** Install `socat` with your package manager, or run `/sandbox:network off`.

If commands instead fail with `sandbox: network relay failed to start`, `socat` did not start accepting connections inside the sandbox within about 5 seconds (100 checks, 50 ms apart). The sandbox mounts only `/usr`, `/bin`, `/lib`, `/lib64`, `/sbin`, `/etc`, your home directory and the working directory, so a `socat` installed anywhere else is not visible inside it.

## macOS: a local test server is unreachable inside the sandbox

**Symptoms:** On macOS, a sandboxed command that starts a server on a loopback port and connects to it, such as a test suite or a dev server checked with `curl`, fails to connect. The same command works on Linux.

**Cause:** The macOS profile allows outbound loopback connections only to the network proxy port when network filtering is on, and denies all IP traffic when it is off.

**Solution:** Run the command outside the sandbox. If you use `/sandbox:disable` for this, note that it also turns network filtering off: after `/sandbox:enable`, run `/sandbox:network on` to restore it.

## Proxy won't start

**Symptoms:** The CLI prints that network filtering was requested but the proxy failed to start, or `/sandbox:network on` prints "Failed to start the network proxy; network stays disabled (fail-closed)."

**Cause:** The proxy could not listen on `127.0.0.1`. On Linux the CLI also has to create a unix socket in a new directory under your temp directory; if that fails, the proxy does not start.

**Solution:**

1. Check that your temp directory is writable.
2. Retry with `/sandbox:network on`.

Network access stays off until the proxy is running.

## Docker, Podman or watchman commands fail

**Symptoms:** `docker`, `podman` or `watchman` fails while the sandbox is enabled.

**Cause and solution:**

- With `allowUnsandboxedCommands: false`, excluded commands are blocked with "Command '`<name>`' is excluded from sandboxing and unsandboxed commands are not allowed". Set `allowUnsandboxedCommands` to `true` in your global config to run them unsandboxed with the normal permission prompt. A project or local config cannot set it to `true`.
- The command is matched on its first word only, after any leading `NAME=value` assignments and with any directory path removed (so `FOO=1 /usr/bin/docker ps` matches `docker`). `cd app && docker compose up` therefore runs inside the sandbox, where container engine sockets are blocked. Run `docker` as the first word, or, on macOS, set `allowContainerSockets: true` in your global config. On Linux the sandbox does not mount `/run` or `/var/run`, so the system Docker socket is not reachable from inside it either way.

## Violations not showing

**Symptoms:** `/sandbox:violations` prints "No sandbox violations recorded." although a command was restricted.

**Cause:** The CLI records a violation when:

- the network proxy blocks a domain;
- the CLI blocks a command before it runs; or
- the command's output contains a `sandbox-exec: deny(...)` line or a line starting with `bwrap:`.

**Solution:** Check the status with `/sandbox`, then look at the command's own error output, such as "Operation not permitted" or "No such file or directory". Violations are stored in `~/.bike4mind/violations.jsonl`.

## Commands feel slower

**Cause:** On macOS, the CLI writes a temporary Seatbelt profile for each sandboxed command and deletes it afterwards. On Linux, each command starts in a new Bubblewrap sandbox, plus the `socat` relay when network filtering is on.

**Solution:** For a run of commands where the sandbox is not needed, use `/sandbox:disable` and turn it back on with `/sandbox:enable` afterwards.

## Next steps

- [Sandbox overview](./index.md) - what the sandbox restricts on each platform
- [Commands](./commands.md) - the sandbox slash commands
- [Configuration](./configuration.md) - config schema and options
