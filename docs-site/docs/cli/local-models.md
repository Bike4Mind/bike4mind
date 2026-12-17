---
title: Self-hosted Ollama
description: Connect B4M CLI to an Ollama endpoint on your machine or another machine, chat signed out with local models, and apply Desktop's model settings
sidebar_position: 12
last_reviewed: 2026-12-16
---

# Self-hosted Ollama

The B4M CLI can connect to any [Ollama](https://ollama.com) endpoint via `--ollama-host`. Models from that endpoint appear in the model picker alongside your B4M cloud models, and you can switch between them mid-session.

The host can be:

- **Your machine**
- **Another machine** that you reach over the network

---

## Connecting to an Ollama endpoint

```bash
b4m --ollama-host <url>
```

On startup you'll see a line like this one (the CLI prints it after an emoji):

```text
Self-hosted Ollama: 2 model(s) added to picker
```

The count is `0` when the host has no models or cannot be reached; a warning line says which.

Open the model picker (`/model`) to see both B4M cloud models and Ollama models listed together. Select any model to switch; you can switch mid-session.

Without `--ollama-host`, the CLI uses `B4M_OLLAMA_HOST`, then the host saved by `b4m models`. With neither, an interactive session, a signed-out `b4m -p` and a signed-out ACP session look for an Ollama at `127.0.0.1:11434` and add its models when it has any. A host without a scheme (such as `gpu-box`) gets `http://` and, when it has no port, port 11434. A full URL with a scheme is used as given, so `https://user:password@ollama.example.com` connects on port 443.

If the Ollama you set (with the flag, `B4M_OLLAMA_HOST` or `b4m models`) cannot be reached and other models are available, startup goes on with them and warns `Ollama at <host> is unreachable: <reason>`. If it has no models, the warning is `No models found in Ollama at <host>. Pull one with: ollama pull qwen3.5`. When you are signed in and no other model is available either, startup stops: with `No models available from server, and Ollama at <host> is unreachable: <reason>` when it cannot be reached, or with `No models available from server or Ollama at <host>.` and a pull hint when it answers with no models. Signed out, the CLI explains that no local model was found instead (see [Chat without signing in](#chat-without-signing-in)).

### Examples

```bash
# Ollama running on your machine (default port)
b4m --ollama-host http://localhost:11434

# Ollama on a remote host
b4m --ollama-host http://ollama.example.com:11434

# Ollama with basic auth
b4m --ollama-host https://user:password@ollama.example.com
```

When the URL holds both a user name and a password, the CLI sends them as a basic-auth header and takes them out of the URL it calls. Use an https URL for a host that needs credentials.

`b4m models` saves the host it reaches with `--ollama-host`; see [Use an Ollama on another machine](./model-commands.md#use-an-ollama-on-another-machine).

---

## Chat without signing in

You do not need a Bike4Mind account to chat with a local model. Start Ollama, pull a model, and open the CLI:

```bash
ollama serve
# In another terminal:
ollama pull qwen3.5
b4m
```

When you are signed out, or your saved sign-in has expired or cannot be checked, and a local model is available (on Ollama or on a model server saved in Desktop), the CLI starts a local session and prints:

```text
Signed out: chatting with local models only. Run /login to use Bike4Mind cloud models.
```

An expired sign-in adds `Your Bike4Mind sign-in expired; chatting with local models. Run /login to sign in again.` A sign-in that cannot be checked (for example, no network) adds a line naming the reason; the saved sign-in is kept and checked again the next time you start `b4m`.

The session lists only local models, and `/usage` answers that it needs you to be signed in. Run `/login` to use Bike4Mind cloud models. Finish or stop the current reply with Esc first, or the CLI says `Finish or stop the current reply (Esc) before running /login.` If you cancel the sign-in, or it fails, you stay in the local session (`Still signed out; chatting with local models. Run /login to try again.`). See [Getting started](./getting-started.md) for the sign-in steps.

If no local model is found, the CLI says why instead (for example `No local model found: Ollama at <host> is not answering (<reason>). Start it (open the Ollama app or run "ollama serve").`) and then starts sign-in.

For a headless prompt, save a local default first:

```bash
b4m models use qwen3.5
b4m -p "say hello" </dev/null
```

A signed-out `b4m -p` uses the model you picked with `b4m models use`. If your default is a cloud model and you saved no local default, it exits with `Not signed in, and the default model <model> is not a local model. Pick a local model with: b4m models use <name>. To use Bike4Mind cloud models instead, sign in: run b4m, then /login.` rather than choosing a model for you. ACP sessions also use local models while signed out.

---

## Desktop model settings

When you chat with a model on this computer's Ollama (an `http` URL to `127.0.0.1`, `localhost` or `[::1]` on port 11434), or on an Ollama server saved in Desktop, the CLI applies that model's settings from Desktop's Models screen: context size, keep-alive, sampling values, max output, draft tokens (for a model that can use a draft) and, for thinking models with effort levels, effort. Under Auto, the CLI keeps its own context size and applies only the model's cap. The CLI reads Desktop's `model-settings.json` on every turn and never writes it. A changed context size applies only after the model list is refreshed or the CLI restarts; the CLI writes a warning to its log file once when it sees the change.

The CLI finds the file in Desktop's data folder: `B4M_DESKTOP_USER_DATA` when set, otherwise `@bike4mind/desktop` or `Bike4Mind` under your operating system's application-data folder. With no file, no settings apply. A file that cannot be read or parsed, or has an invalid entry for the model in use, fails that model's turns with a message naming the file; for a bad entry it also names the model, and the field when one is invalid.

| Variable                          | Effect                                                                       |
| --------------------------------- | ---------------------------------------------------------------------------- |
| `B4M_DESKTOP_USER_DATA`           | Use this folder as Desktop's data folder                                     |
| `B4M_DESKTOP_MODEL_SETTINGS=path` | Read this file instead; it must exist                                        |
| `B4M_DESKTOP_MODEL_SETTINGS=off`  | Ignore Desktop's settings (`0`, `false`, `no` and `none` also turn them off) |

---

## Running Ollama yourself

If you want to host your own Ollama instance:

**Install:** on macOS and Windows, download the app from [ollama.com/download](https://ollama.com/download). On Linux:

```bash
curl -fsSL https://ollama.com/install.sh | sh
```

**Start:** open the Ollama app, or run:

```bash
ollama serve
```

Ollama listens on `127.0.0.1` port 11434 by default.

**Pull a model:**

```bash
ollama pull qwen3.5
```

The CLI's own hints suggest `ollama pull qwen3.5` when it finds no model. The [qwen3.5 library page](https://ollama.com/library/qwen3.5) lists smaller and larger tags, such as `qwen3.5:4b` and `qwen3.5:27b`, with their sizes. To check whether a build fits this computer before you download it, use [`b4m models pull`](./model-commands.md#pull-a-model).

---

## Limitations

- **Tool calling** - A request that offers tools carries the CLI's tool definitions to Ollama, which adds input tokens to that turn.
- **Context window** - The CLI asks Ollama for the model's own context length (8,192 tokens when the model reports none), capped at 32,768 tokens. Set `OLLAMA_MAX_NUM_CTX` to change the cap. A fixed context size set in Desktop's model settings replaces it, up to the model's trained length.

---

## See Also

- [Chat with a model on a server](./model-commands.md#chat-with-a-model-on-a-server) - use models on the Ollama, vLLM and other servers saved in Desktop
- [Features Guide](./features.md) - full B4M CLI capabilities
- [Configuration](./configuration.md) - persistent settings
- [Troubleshooting](./troubleshooting.md) - common issues
