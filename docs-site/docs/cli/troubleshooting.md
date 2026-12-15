---
title: Troubleshooting
description: Common issues and solutions for B4M CLI
sidebar_position: 8
---

# Troubleshooting

Solutions to common issues and frequently asked questions.

## Subscription access refused

Hosted CLI and desktop cloud access require an active paid subscription by default. This includes
browser device login, token refresh and existing sessions. Paid standalone plans and organization
seats qualify; administrators and developer-tagged users are exempt. Self-hosted installations
default to open access.

If login or a command reports that it **requires an active paid subscription**, check your plan
or ask your administrator to check **Security > API Rate Limiting > API Key Access**. Setting it to
`all` opens access; `disabled` refuses access except for the exemptions. Changes apply within
30 seconds. Logging in again does not bypass the policy. See
[API authentication](../api/completions/authentication.md#subscription-access) for key-specific rules.

## Installation Issues

### "command not found: b4m"

**Problem:** After installing, `b4m` command isn't recognized.

**Solutions:**

**1. Check if installed globally:**

```bash
npm list -g @bike4mind/cli
```

If not listed, install it:

```bash
npm install -g @bike4mind/cli
```

**2. Check your PATH:**

```bash
echo $PATH
```

Ensure npm's global bin directory is in your PATH:

```bash
# Find npm global bin directory
npm config get prefix

# Should output something like: /usr/local
# The bin directory is: /usr/local/bin
```

**3. Add to PATH (if missing):**

```bash
# For bash (~/.bashrc)
export PATH="$PATH:$(npm config get prefix)/bin"

# For zsh (~/.zshrc)
export PATH="$PATH:$(npm config get prefix)/bin"

# Reload shell
source ~/.bashrc  # or ~/.zshrc
```

**4. Use npx as workaround:**

```bash
npx @bike4mind/cli
```

---

### "permission denied" on macOS/Linux

**Problem:** Installation fails with EACCES permission error.

**Solution:** Use one of these methods:

**Method 1: Fix npm permissions (recommended)**

```bash
mkdir ~/.npm-global
npm config set prefix '~/.npm-global'
echo 'export PATH=~/.npm-global/bin:$PATH' >> ~/.bashrc
source ~/.bashrc
npm install -g @bike4mind/cli
```

**Method 2: Use npx (no install)**

```bash
npx @bike4mind/cli
```

**Method 3: Use sudo (not recommended)**

```bash
sudo npm install -g @bike4mind/cli
```

**Why avoid sudo?**

- Can cause permission issues later
- Security risk
- Method 1 is better long-term solution

---

### Node.js version too old

**Problem:** Error about unsupported Node.js version.

**Check version:**

```bash
node --version
```

**Requirements:** Node.js 24 or higher

**Update Node.js:**

**Using nvm (recommended):**

```bash
# Install nvm if needed
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.39.0/install.sh | bash

# Install latest Node.js
nvm install 24
nvm use 24
nvm alias default 24

# Verify
node --version  # Should show v24.x.x
```

**Using official installer:**

- Download from: https://nodejs.org/
- Install LTS version (24.x recommended)

---

### Native module errors after install

The CLI uses the native module `better-sqlite3`. After `npm install -g @bike4mind/cli`, the package's install script checks that it loads and tries to rebuild it if its bindings are missing. If that fails, it prints `Could not rebuild better-sqlite3 automatically. If the CLI reports a native-bindings error, run: npm rebuild better-sqlite3`.

---

## Authentication Issues

### Sign-in fails

The CLI shows `Authentication Failed` with a reason. Common reasons:

- `Could not connect to <url> - is the server running?`: the CLI cannot reach the server. Run `/api-info` to see which server it uses, and see [Choose a backend](./configuration.md#choose-a-backend).
- `Could not resolve hostname: <url>`: the server URL is wrong. Set it again with `b4m --api-url <url>`.
- `Connection timed out - server may be unreachable`: check your network, proxy or VPN.
- `User denied the authorization request`: someone clicked **Deny** in the browser. Run `/login` again.
- `Authorization code has expired`: the code ran out before you approved it. Run `/login` again.

If the browser does not open, the box says why (for example, `Not opening browser: verification URL origin ... does not match the configured server ...`). Only continue if you trust the address shown. Otherwise press `c` to copy the link, or open the address and type the code.

### Signed in but requests fail

1. Run `/whoami` to check that you are signed in.
2. Run `/api-info` to check the server. If it is wrong, run `b4m --reset-api` or `b4m --api-url <url>`.
3. Run `/logout`, then `/login`.

### Sign-in seems stuck after switching servers

`--api-url`, `--reset-api`, `/set-api` and `/reset-api` clear the current sign-in. Restart `b4m` and run `/login`. If it still fails, run `/logout`, then `/login`.

### Asked to pick a server, or the banner says `Unconfigured`

Your build has no default server and none is set. Choose one at the prompt, or set one: `b4m --api-url <url>`. A source checkout does not ask; it defaults to `http://localhost:3000`.

### Self-hosted instance

- **Can't reach it.** Check that the app is up and that you used the right host port. The default self-host stack serves the app on port 3000. See [Self-hosting](../self-host/index.md).
- **No sign-in code.** The default stack sends mail, including sign-in codes, to Mailpit at `http://localhost:8025`, not to your inbox.

---

## Configuration Issues

### Config file corruption

**Problem:** CLI won't start due to invalid config.

**Solution:**

```bash
# Backup corrupt file
mv ~/.bike4mind/config.json ~/.bike4mind/config.broken.json

# Start CLI (creates new config)
b4m
/login
```

**Validate JSON:**

```bash
# Check if JSON is valid
cat ~/.bike4mind/config.json | python3 -m json.tool

# Or with jq
cat ~/.bike4mind/config.json | jq .
```

---

### Can't find config file

**Problem:** CLI can't read `~/.bike4mind/config.json`.

**Solutions:**

**1. Check if directory exists:**

```bash
ls ~/.bike4mind/
```

**2. Create if missing:**

```bash
mkdir -p ~/.bike4mind
chmod 700 ~/.bike4mind
```

**3. Fix permissions:**

```bash
chmod 700 ~/.bike4mind
chmod 600 ~/.bike4mind/config.json
```

---

## Tool Execution Issues

### decide is missing or unavailable

The CLI hides `decide` when the decision-model lookup fails or your account has no callable model. Activate an OpenAI or TypeSafe key under the profile menu's **More > API Keys**, or ask your administrator to configure one on the server. Local chat model availability alone does not enable this tool.

Check that your agent's tool allowlist includes `decide` and its denylist does not exclude it. CLI eval runs exclude it deliberately. After correcting the configuration or connection, restart the CLI to rebuild its tools. Use `b4m --verbose` to check for a decision-model availability lookup failure.

### web_search or weather_info missing

`weather_info`, `web_search` and `web_fetch` run on the Bike4Mind server and need no key from you. The CLI offers them only while you are signed in, so run `/login` if you are chatting signed out with local models.

---

## Connection Issues

### "Cannot connect to server"

**Problem:** the CLI can't reach the Bike4Mind server.

1. Run `/api-info` to see the server URL, and check that you can reach it from this machine.
2. Ensure outbound HTTPS is allowed, or test without your VPN.
3. If the URL is wrong, run `b4m --reset-api` or `b4m --api-url <url>`.
4. Run `b4m doctor` to check the installation, and `b4m --verbose` to see requests in the console. Every session also writes a debug log under `~/.bike4mind/debug/`.

---

### SSL/TLS errors

**Problem:** Certificate validation errors.

**Solutions:**

**1. Update Node.js:**

```bash
node --version
# Update to latest LTS if old
```

**2. Check system time:**

```bash
date
# Ensure system clock is correct
```

**3. Update certificates (macOS):**

```bash
brew install ca-certificates
```

**4. Update certificates (Linux):**

```bash
sudo apt update
sudo apt install ca-certificates
```

---

## Session Issues

### Session won't save

**Problem:** `/save` command fails or session not persisted.

**Solutions:**

**1. Check directory permissions:**

```bash
ls -ld ~/.bike4mind/sessions/
# Should be writable

# Fix if needed:
mkdir -p ~/.bike4mind/sessions
chmod 755 ~/.bike4mind/sessions
```

**2. Check disk space:**

```bash
df -h ~
```

**3. Try with different name:**

```bash
/save test-session
```

---

### Can't list sessions

**Problem:** `/sessions` shows no sessions but files exist.

**Solutions:**

**1. Check files exist:**

```bash
ls -la ~/.bike4mind/sessions/
```

**2. Validate JSON:**

```bash
# Check if session files are valid JSON
cat ~/.bike4mind/sessions/*.json | python3 -m json.tool
```

**3. Remove corrupt sessions:**

```bash
# Backup first
cp -r ~/.bike4mind/sessions ~/.bike4mind/sessions.backup

# Remove corrupt files (if identified)
rm ~/.bike4mind/sessions/corrupt-file.json
```

---

## Common Error Messages

### "ENOENT: no such file or directory"

**Cause:** Missing file or directory.

**Solution:**

```bash
# Recreate B4M directory structure
mkdir -p ~/.bike4mind/{sessions,debug}
chmod 700 ~/.bike4mind
```

---

### "EACCES: permission denied"

**Cause:** Insufficient file permissions.

**Solution:**

```bash
# Fix permissions
chmod 600 ~/.bike4mind/config.json
chmod 755 ~/.bike4mind/
chmod 755 ~/.bike4mind/sessions/
chmod 755 ~/.bike4mind/debug/
```

---

### "ERR_MODULE_NOT_FOUND"

**Cause:** Missing dependencies or build issue.

**Solution:**

```bash
# Reinstall CLI
npm uninstall -g @bike4mind/cli
npm install -g @bike4mind/cli

# Or clear npm cache
npm cache clean --force
npm install -g @bike4mind/cli
```

---

### "fetch failed" or "ECONNREFUSED"

**Cause:** Network or API endpoint issue.

**Solution:**

```bash
# 1. Check internet
ping app.bike4mind.com

# 2. Verify API endpoint
b4m
/api-info

# 3. Try reset
/reset-api
/logout
/login
```

---

## Getting More Help

### Enable Debug Logging

Always start here when troubleshooting:

```bash
b4m --verbose
```

View debug logs:

```bash
ls -ltr ~/.bike4mind/debug/ | tail -1  # Find latest log
tail -100 ~/.bike4mind/debug/[latest-file].txt
```

---

### Collect Diagnostic Info

When reporting issues, include:

```bash
# 1. Version
b4m --version

# 2. Node version
node --version

# 3. OS info
uname -a  # Linux/macOS
# or
ver  # Windows

# 4. Config (remove sensitive data!)
cat ~/.bike4mind/config.json | sed 's/"access.*"/"REDACTED"/g'

# 5. Recent debug log (last 50 lines, remove sensitive data!)
tail -50 ~/.bike4mind/debug/*.txt
```

---

### Report Issues

**GitHub Issues:** https://github.com/bike4mind/bike4mind/issues

**Include:**

1. Clear description of problem
2. Steps to reproduce
3. Expected vs actual behavior
4. Diagnostic info (see above)
5. Debug logs (sanitized)

---

## FAQ

### Q: Can I use B4M CLI offline?

**A:** No, B4M CLI requires internet connection for:

- Authentication
- API requests to Bike4Mind
- External tool APIs (weather, search, etc.)

Local models are supported via [Ollama](/cli/local-models) - point the CLI at your Ollama host to run models offline. Cloud features still require a connection.

---

### Q: How much does B4M CLI cost?

**A:** B4M CLI itself is free. You need:

- Bike4Mind account (check [pricing](https://bike4mind.com/pricing))
- Optional: Third-party API keys (OpenWeather, Serper) for specific tools

---

### Q: Can I use my own LLM?

**A:** Yes - see [Local Models](/cli/local-models) for running your own models via Ollama. You can also self-host the whole platform; see [Self-Hosting](/self-host).

---

### Q: Is my data secure?

**A:** Yes:

- Tokens stored with 600 permissions (owner-only)
- HTTPS for all API communication
- No data stored on device except sessions you explicitly save
- Self-hosted option available for enterprises

---

### Q: How do I uninstall?

```bash
# Remove CLI
npm uninstall -g @bike4mind/cli

# Remove data (optional)
rm -rf ~/.bike4mind
```

---

### Q: Can I contribute?

**A:** Yes! See [Contributing Guide](https://github.com/bike4mind/bike4mind/blob/main/CONTRIBUTING.md)

---

## See Also

- [Getting Started →](/cli/getting-started) - Setup guide
- [Configuration →](/cli/configuration) - Config options
- [Commands Reference →](/cli/commands) - All commands
- [GitHub Issues](https://github.com/bike4mind/bike4mind/issues) - Report problems
