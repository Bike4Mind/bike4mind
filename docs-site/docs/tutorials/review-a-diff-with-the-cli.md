---
title: Review a git diff with the CLI
description: Write a shell script that pipes your staged git changes into the Bike4Mind CLI in headless mode and prints a review
sidebar_position: 2
last_reviewed: 2026-12-15
tags:
  - tutorial
  - cli
---

# Review a git diff with the CLI

In this tutorial you use the Bike4Mind CLI without its interactive interface: you pipe text in, get an answer out, and wrap that in a script.

**What you'll build:** `review-diff.sh`, a script that sends your staged git changes to the CLI in headless mode and prints a short review, or fails with a clear error. It takes about 15 minutes.

## Prerequisites

- Node.js 24 or later.
- A Bike4Mind account. See the [Quickstart](../getting-started/index.md) to create one.
- A git repository with a change you can stage.
- [jq](https://jqlang.org/), for step 5.

## 1. Install the CLI

```bash
npm install -g @bike4mind/cli
```

Check that it is on your `PATH`:

```bash
b4m --version
```

It prints the version number, for example `5.7.0`.

## 2. Sign in

Headless mode uses the sign-in you save in an interactive session. There is no API-key option for it.

1. Run `b4m` to start an interactive session.
2. Type `/login` and press Enter. The CLI shows **Device Authorization** with a link and a code. Press `c` to copy the link.
3. Open the link in your browser and sign in if asked. Under **Enter authorization code**, check that the code matches the one the CLI shows (type it in if the field is empty), then select **Approve Device**.
4. The CLI shows "Successfully authenticated!". Close the session.

If you skip this step, headless runs use local models only. If your default model is a cloud model, the run fails with "Not signed in, and the default model ... is not a local model."

## 3. Run one prompt headlessly

`-p` (or `--prompt`) runs a single prompt and exits:

```bash
b4m -p "Say hello in one sentence" </dev/null
```

The CLI prints only the final answer on stdout. Notices and warnings go to stderr, so stdout stays clean for scripts.

`</dev/null` tells the CLI that nothing is piped in. Without it, in a script with no piped input, the CLI waits for stdin and after 3 seconds prints `Waiting for input on stdin. If you are not piping anything in, add </dev/null.`

The run uses your default model. To see or change it, see [Model commands](../cli/model-commands.md). There is no per-run model flag.

## 4. Pipe a diff in

When stdin is not a terminal, the CLI reads all of it and appends it to your prompt inside `<stdin>` tags. Stage the files you want reviewed and pipe the diff. Only the staged changes are sent to the model:

```bash
git add path/to/file.ts
git diff --staged | b4m -p "Review this diff for bugs and unclear names. Reply with a short bulleted list."
```

## 5. Get JSON output

`--output-format json` prints one JSON object when the run finishes. The answer is in `result`:

```bash
git diff --staged | b4m -p "Review this diff for bugs. Be concise." --output-format json | jq -r .result
```

The object also has `schemaVersion`, `runId`, `steps` (each with `type` and `content`), `tokenUsage` (`totalTokens`, `inputTokens`, `outputTokens`), `iterations` and `toolCalls`.

If the run fails, the CLI exits with code `1` and prints `{"schemaVersion": ..., "runId": ..., "error": "<message>"}` instead. On success the exit code is `0`.

## 6. Write the script

Save this as `review-diff.sh`:

```bash
#!/usr/bin/env bash
set -euo pipefail

diff=$(git diff --staged)
if [ -z "$diff" ]; then
  echo "Nothing staged. Stage changes with git add first." >&2
  exit 1
fi

if ! output=$(printf '%s\n' "$diff" | b4m -p "Review this diff for bugs and unclear names. Reply with a short bulleted list." --output-format json); then
  message=$(printf '%s' "$output" | jq -r '.error // empty' 2>/dev/null || true)
  echo "Review failed: ${message:-see the error above}" >&2
  exit 1
fi

printf '%s' "$output" | jq -r .result
```

Make it executable and run it:

```bash
chmod +x review-diff.sh
./review-diff.sh
```

The script exits with `1` when nothing is staged or the CLI fails, so you can use it in a git hook or a CI step.

## 7. Tools in headless mode

Nobody is there to approve a tool in headless mode. When the agent asks for a tool that needs permission and you gave no rule for it, the CLI denies it, prints a warning to stderr, and the run continues. A diff review does not need tools.

If your own prompts need tools, pass a policy file with `--permission-policy <file>`, or allow every tool with `--dangerously-skip-permissions`. See [Permissions in headless mode](../cli/flags.md#permissions-in-headless-mode) before you use either.

## Next steps

- [Flags and Subcommands](../cli/flags.md) - every headless flag, including `--output-format stream-json` for live progress.
- [Call the API from a script](./call-the-api-from-a-script.md) - use an API key instead of the CLI.
- [CLI overview](../cli/index.md) - the interactive CLI.
