---
title: Self-hosted Ollama
description: Connect B4M CLI to a self-hosted Ollama endpoint (local, remote, or B4M-hosted)
sidebar_position: 12
---

# Self-hosted Ollama

The B4M CLI can connect to any [Ollama](https://ollama.com) endpoint via `--ollama-host`. Models from that endpoint appear in the model picker alongside your B4M cloud models, and you can switch between them mid-session.

"Self-hosted" here means you point the CLI at a specific Ollama host. It can be:

- **Your machine** - for privacy or offline use
- **A remote server or EC2 instance** - shared inference across a team
- **B4M-hosted Ollama** - when B4M's own API surfaces Ollama models

---

## Connecting to an Ollama endpoint

```bash
b4m --ollama-host <url>
```

On startup you'll see:

```text
Self-hosted Ollama: 2 model(s) added to picker
```

Open the model picker (`/model`) to see both B4M cloud models and Ollama models listed together. Select any model to switch; you can switch mid-session.

### Examples

```bash
# Ollama running on your machine (default port)
b4m --ollama-host http://localhost:11434

# Ollama on a remote host
b4m --ollama-host http://ollama.example.com:11434

# Ollama with basic auth
b4m --ollama-host http://user:password@ollama.example.com:11434
```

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

When you are signed out and a local model is available, the CLI starts a local session and prints:

```text
Signed out: chatting with local models only. Run /login to use Bike4Mind cloud models.
```

The session lists only local models, and `/usage` answers that it needs you to be signed in. Run `/login` to use Bike4Mind cloud models. Finish or stop the current reply with Esc first, or the CLI says `Finish or stop the current reply (Esc) before running /login.` If you cancel the sign-in, you stay in the local session (`Still signed out; chatting with local models. Run /login to try again.`). See [Getting started](./getting-started.md) for the sign-in steps.

If no local model is found, the CLI says why instead (for example `No local model found: Ollama at <host> is not answering (<reason>). Start it (open the Ollama app or run "ollama serve").`) and then starts sign-in.

For a headless prompt, save a local default first:

```bash
b4m models use qwen3.5
b4m -p "say hello" </dev/null
```

A signed-out `b4m -p` uses the model you picked with `b4m models use`. If your default is a cloud model and you saved no local default, it exits with `Not signed in, and the default model <model> is not a local model. Pick a local model with: b4m models use <name>.` rather than choosing a model for you. ACP sessions also use local models while signed out.

---

## Desktop model settings

When you chat with a model on this computer's Ollama (`http://127.0.0.1:11434`), the CLI applies that model's settings from Desktop's Models screen: context size, keep-alive, draft tokens, sampling values, max output and, for models with effort levels, effort. Under Auto, the CLI keeps its own context size and applies only the model's cap. The CLI reads Desktop's `model-settings.json` on every turn and never writes it, but the context size is the one it read at startup, so restart the CLI after changing it.

The CLI finds the file in the same Desktop data folder as the saved model servers: `B4M_DESKTOP_USER_DATA` when set, otherwise `@bike4mind/desktop` or `Bike4Mind` under your operating system's application-data folder. With no file, no settings apply. A file that cannot be read, or has an invalid entry for the model in use, fails that model's turns with a message naming the file, the model and the field.

| Variable                          | Effect                                                                                                                  |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `B4M_DESKTOP_USER_DATA`           | Use this folder as Desktop's data folder                                                                                |
| `B4M_DESKTOP_MODEL_SETTINGS=path` | Read this file instead; it must exist                                                                                   |
| `B4M_DESKTOP_MODEL_SETTINGS=off`  | Ignore Desktop's settings (`0`, `false`, `no` and `none` also turn them off)                                            |

---

## Running Ollama yourself

If you want to host your own Ollama instance:

**Install:**

```bash
# macOS
brew install ollama

# Linux
curl -fsSL https://ollama.com/install.sh | sh
```

**Windows:** Download from [ollama.com/download](https://ollama.com/download).

**Start:**

```bash
ollama serve   # Linux / manual start
# macOS: starts automatically after install
```

**Pull a model:**

```bash
ollama pull qwen3.5        # recommended (9b, ~7 GB RAM)
ollama pull qwen3.5:4b     # lighter option (~3 GB RAM)
ollama pull qwen3.5:27b    # higher quality (~17 GB RAM)
```

[Qwen3.5](https://ollama.com/library/qwen3.5) is the recommended model family for use with the B4M CLI. It is specifically optimized for tool calling and reasoning, which maps well to how the CLI's ReAct agent uses tools.

---

## Limitations

- **Tool calling performance** - The CLI passes tool schemas to Ollama natively, which can add significant input tokens (~50 K for a typical session). Larger models on slower hardware may take a minute or more to respond. Using `qwen3.5:4b` or `qwen3.5:9b` gives the best balance of speed and capability.
- **Quality** - Open-source models generally produce lower-quality output than frontier cloud models for complex reasoning tasks.
- **Context window** - The CLI asks Ollama for the model's own context length, capped at 32,768 tokens. Set `OLLAMA_MAX_NUM_CTX` to change the cap.

---

## See Also

- [Chat with a model on a server](./model-commands.md#chat-with-a-model-on-a-server) - use models on the Ollama, vLLM and other servers saved in Desktop
- [Features Guide](./features.md) - full B4M CLI capabilities
- [Configuration](./configuration.md) - persistent settings
- [Troubleshooting](./troubleshooting.md) - common issues
