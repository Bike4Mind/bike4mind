---
title: Troubleshooting
description: Fix common B4M CLI problems with installation, sign-in, configuration, tools, connections and sessions
sidebar_position: 8
last_reviewed: 2026-12-16
---

# Troubleshooting

Fixes for common B4M CLI problems, and answers to frequent questions.

## Subscription access refused

Hosted CLI and desktop cloud access require an active paid subscription by default. This includes
browser device login, token refresh and existing sessions. Paid standalone plans, subscriptions an
administrator granted, organization seats and users who have bought credits qualify; administrators
and developer-tagged users are exempt. A plan sold only for another product does not qualify. Self-hosted installations default to open access.

If `/login` fails with `subscription_required`, or the browser approval page or a command reports "The
CLI and desktop app require an active paid subscription", check your plan or ask your administrator to check **Security > API Rate Limiting > API Key Access**.
Setting it to `all` opens access; `disabled` refuses access except for the exemptions. Changes apply
within 30 seconds. Logging in again does not bypass the policy. See
[API authentication](../api/completions/authentication.md#subscription-access) for key-specific rules.

## Installation issues

### "command not found: b4m"

**1. Check that the package is installed globally:**

```bash
npm list -g @bike4mind/cli
```

If it is not listed, install it:

```bash
npm install -g @bike4mind/cli
```

The package installs two commands, `b4m` and `bike4mind`.

**2. Check that npm's global bin directory is on your PATH:**

```bash
echo $PATH
npm config get prefix
```

On macOS and Linux, global commands go in the `bin` directory under that prefix; on Windows, they go directly in the prefix directory. If it is missing from your PATH, add it in `~/.bashrc` or `~/.zshrc`:

```bash
export PATH="$PATH:$(npm config get prefix)/bin"
```

Then open a new shell.

**3. Run it without installing:**

```bash
npx --package=@bike4mind/cli b4m
```

---

### "permission denied" (EACCES) on macOS or Linux

**Problem:** `npm install -g` fails with an EACCES permission error.

npm's guide, [Resolving EACCES permissions errors when installing packages globally](https://docs.npmjs.com/resolving-eacces-permissions-errors-when-installing-packages-globally), recommends reinstalling npm with a Node version manager. The guide also shows how to configure npm to use a different directory. You can also run the CLI without installing it:

```bash
npx --package=@bike4mind/cli b4m
```

---

### Node.js version too old

The CLI requires Node.js 24 or higher. Check your version:

```bash
node --version
```

With [nvm](https://github.com/nvm-sh/nvm) installed:

```bash
nvm install 24
nvm use 24
nvm alias default 24
```

Or download version 24 or newer from https://nodejs.org/en/download.

---

### Native module errors after install

The CLI uses the native module `better-sqlite3`. After `npm install -g @bike4mind/cli`, the package's install script checks that it loads and, if its bindings are missing, tries `pnpm rebuild better-sqlite3`. That step needs `pnpm` on your PATH. If it fails, it prints `Could not rebuild better-sqlite3 automatically. If the CLI reports a native-bindings error, run: npm rebuild better-sqlite3`.

---

## Authentication issues

### Sign-in fails

The CLI shows `Authentication Failed` with a reason. Common reasons:

- `Could not connect to <url> - is the server running?`: the CLI cannot reach the server. Run `/api-info` to see which server it uses, and see [Choose a backend](./configuration.md#choose-a-backend).
- `Could not resolve hostname: <url>`: the server URL is wrong. Set it again with `b4m --api-url <url>`.
- `Connection timed out - server may be unreachable`: check your network, proxy or VPN.
- `User denied the authorization request`: someone clicked **Deny** in the browser. Run `/login` again.
- `Authorization code has expired`: the code ran out before you approved it. Run `/login` again.

If the CLI declines to open the browser, the box says why (for example, `Not opening browser: verification URL origin ... does not match the configured server ...`). Only continue if you trust the address shown. When the address itself fails the check, the box offers no `c` copy key: open the address and type the code yourself. Otherwise press `c` to copy the link (or the code), or open the address and type the code.

### Signed in but requests fail

1. Run `/whoami` to check that you are signed in.
2. Run `/api-info` to check the server. If it is wrong, run `b4m --reset-api` or `b4m --api-url <url>`.
3. Run `/logout`, then `/login`.

### Sign-in seems stuck after switching servers

`--api-url`, `--reset-api`, `/set-api` and `/reset-api` clear the current sign-in. Restart `b4m` and run `/login`. If it still fails, run `/logout`, then `/login`.

### Asked to pick a server, or `/api-info` says `Unconfigured`

The CLI asks `Where should b4m connect?` in two cases: no server is set at all (`/api-info` shows `Type: Unconfigured`), or your build has a built-in default server, you have not chosen one yet and you are not signed in. Choose one at the prompt, or set one: `b4m --api-url <url>`. Running from source (no built `dist/`, or `NODE_ENV=development`) with no server set does not ask; it defaults to `http://localhost:3000`.

### Self-hosted instance

- **Can't reach it.** Check that the app is up and that you used the right host port. The default self-host stack serves the app on port 3000. See [Self-hosting](../self-host/index.md).
- **No sign-in code.** The default stack sends mail, including sign-in codes, to Mailpit at `http://localhost:8025`, not to your inbox.

---

## Configuration issues

### The CLI will not start because of the config file

If `~/.bike4mind/config.json` is not valid JSON, the CLI stops with `Could not load <path>: it is not valid JSON.` Check the file:

```bash
python3 -m json.tool ~/.bike4mind/config.json
```

To start over, move the file aside and start the CLI. It then runs with default settings, and you sign in again:

```bash
mv ~/.bike4mind/config.json ~/.bike4mind/config.broken.json
b4m
```

If the file is valid JSON but does not match the expected settings, the CLI prints `Global config validation error:` and `Using default configuration` and runs with defaults.

If the file does not exist, the CLI uses default settings.

The config file holds your sign-in tokens. If its permissions are anything other than `600`, the CLI warns and sets them to `600` when it loads the file.

---

## Tool execution issues

### decide is missing or unavailable

The CLI offers `decide` only while you are signed in. It also hides it when the decision-model lookup fails or your account has no callable model. Activate an OpenAI or TypeSafe key under the profile menu's **More > API Keys**, or ask your administrator to configure one on the server. Local chat model availability alone does not enable this tool.

Check that your agent's tool allowlist includes `decide` and its denylist does not exclude it. CLI eval runs exclude it deliberately. After correcting the configuration or connection, restart the CLI to rebuild its tools. Use `b4m --verbose` to check for a decision-model availability lookup failure.

### web_search or weather_info missing

`weather_info`, `web_search` and `web_fetch` run on the Bike4Mind server and need no key from you. The CLI offers them only while you are signed in, so run `/login` if you are chatting signed out with local models.

---

## Connection issues

### "Cannot connect to server"

1. Run `/api-info` to see the server URL, and check that you can reach it from this machine.
2. Ensure outbound HTTPS is allowed, or test without your VPN.
3. If the URL is wrong, run `b4m --reset-api` or `b4m --api-url <url>`.
4. Run `b4m doctor` to check the installation, and `b4m --verbose` to see debug logs in the console. Interactive sessions and headless runs also write a debug log under `~/.bike4mind/debug/`.

---

### SSL/TLS certificate errors

Check that your system clock is correct, since a wrong date makes valid certificates look invalid:

```bash
date
```

---

## Session issues

The CLI saves the current session to `~/.bike4mind/sessions/` after each message, one JSON file per session. `/save <name>` saves it under a name.

### /save fails

- `No active session to save` or `Cannot save session with no messages`: send a message first.
- Otherwise, check that you can write to the sessions folder and that the disk has space:

```bash
ls -ld ~/.bike4mind/sessions/
df -h ~
```

### /sessions shows no sessions

`/sessions` lists the 20 most recently updated sessions. If any session file is not valid JSON, the whole list fails: the CLI prints `Failed to list sessions:` and shows `No saved sessions found.`

Find the broken file and move it out of the folder:

```bash
for f in ~/.bike4mind/sessions/*.json; do python3 -m json.tool "$f" > /dev/null || echo "$f"; done
```

Listing sessions also deletes session files that have no messages.

---

## Common error messages

### "ERR_MODULE_NOT_FOUND"

Reinstall the CLI:

```bash
npm uninstall -g @bike4mind/cli
npm install -g @bike4mind/cli
```

---

### "fetch failed" or "ECONNREFUSED"

Check the server address and sign in again:

```text
/api-info
/logout
/login
```

If `/api-info` shows the wrong server, run `/reset-api` or `b4m --api-url <url>`.

---

## Getting more help

### Debug logging

Start the CLI with debug logs in the console:

```bash
b4m --verbose
```

Interactive sessions and headless runs also write a debug log to `~/.bike4mind/debug/<session-id>.txt`. To find the newest one:

```bash
ls -t ~/.bike4mind/debug/ | head -1
```

---

### Collect diagnostic info

When you report a problem, include:

```bash
# CLI version
b4m --version

# Node.js version
node --version

# OS (macOS or Linux)
uname -a

# Installation checks
b4m doctor
```

Add the end of the latest debug log, after removing anything sensitive. Do not share `~/.bike4mind/config.json`: it holds your sign-in tokens.

---

### Report issues

Report problems at https://github.com/bike4mind/bike4mind/issues. Include:

1. A clear description of the problem
2. Steps to reproduce it
3. Expected and actual behavior
4. The diagnostic info above

---

## FAQ

### Can I use the CLI offline?

Signed out, the CLI chats with local models only. Point it at an Ollama endpoint, which can run on your own machine; see [Self-hosted Ollama](./local-models.md). Bike4Mind cloud models, sign-in and the server-side tools (`web_search`, `web_fetch`, `weather_info`, `decide`) need a connection to your Bike4Mind server.

---

### What does the CLI cost?

The CLI is the `@bike4mind/cli` package on npm. Bike4Mind cloud models use your Bike4Mind account, and hosted CLI access requires a paid subscription by default (see [Subscription access refused](#subscription-access-refused)). See [pricing](https://bike4mind.com/pricing). You do not need third-party API keys for `web_search` or `weather_info`.

---

### Can I use my own models?

Yes. See [Self-hosted Ollama](./local-models.md) to use models from an Ollama endpoint. You can also self-host the whole platform; see [Self-hosting](../self-host/index.md).

---

### What does the CLI store on my machine?

Under `~/.bike4mind/`, the CLI stores, among other files:

- `config.json`: your settings and sign-in tokens. The CLI keeps it at `600` permissions.
- `sessions/`: your conversations, saved after each message.
- `debug/`: a debug log for each session. The folder is `700` and the files are `600`.

---

### How do I uninstall?

```bash
npm uninstall -g @bike4mind/cli
```

To also delete your local data, remove `~/.bike4mind`. This permanently deletes everything in it, including your settings and sign-in tokens, your trusted tools and trusted folders, saved sessions, input history, debug logs, your global context file (`AI.md` or `AI.local.md`), and any agents, commands and plugins you keep there:

```bash
rm -rf ~/.bike4mind
```

Removing the folder deletes the sign-in tokens from this computer only. `/logout` clears the sign-in for the current server from this computer only. Neither ends the sign-in on the server.

---

### Can I contribute?

Yes. See the [Contributing Guide](https://github.com/bike4mind/bike4mind/blob/main/CONTRIBUTING.md).

---

## Next steps

- [Getting Started](./getting-started.md) - install and sign in.
- [Configuration](./configuration.md) - config files and options.
- [Commands](./commands.md) - all slash commands.
