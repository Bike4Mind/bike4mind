---
title: Local Models
description: Find, download, run, and tune local models in Bike4Mind Desktop with Ollama, Hugging Face, and llama-server
sidebar_position: 6
last_reviewed: 2026-12-16
tags: [desktop, models, ollama, llama-server, hugging-face]
---

# Local Models

Desktop chats with models that run on your computer through [Ollama](https://ollama.com/download), and with models on other machines you add as [model servers](./model-servers.md). Local models answer from your computer, so you can use them without a Bike4Mind account: choose **Use local models** on the sign-in screen.

## Run Ollama on your computer

Desktop talks to Ollama at `127.0.0.1:11434`. Install Ollama, download a chat model, then pick it in the model picker. Models that an Ollama daemon proxies to the cloud are left out of the local list.

If Ollama is not running, Desktop says "Ollama is not running on this computer" and offers **Start Ollama** when Desktop can start it. When Desktop cannot start Ollama itself, the **Models** screen offers **Install Ollama**, which opens the download page.

## Find and download models

Open **Models** from the account menu. It has three tabs:

- **Curated:** models picked for your hardware. A badge shows whether each one **Fits**, is **Tight**, or **Will not fit**, and its details can estimate how fast it replies when Desktop recognises your chip or GPU, or you enter your memory bandwidth.
- **Installed:** the models you have, with a **Settings** button on each chat model that has options to tune (see [Per-model settings](#per-model-settings)).
- **Explore:** search Hugging Face for GGUF builds. Only GGUF repos are listed, and the search runs from your computer. Pick a build and select **Download**: Ollama downloads it.

**Show abliterated models** on the Explore tab is off by default. Desktop remembers your choice on this computer.

### Private and gated Hugging Face models

Gated and private repos need a Hugging Face token:

1. In **Models > Explore**, select **Add token**.
2. Paste a read token from [huggingface.co/settings/tokens](https://huggingface.co/settings/tokens) and select **Check and save**. Desktop checks the token with Hugging Face before saving it. The token is sent only to huggingface.co.
3. Use **Replace** to change the token or **Remove** to delete it.

Desktop stores the token with your operating system's keychain, and the row reads "Hugging Face token: saved." On a computer with no keychain Desktop can use, the token is kept only until you quit, and the row reads "saved until you quit (no keychain)".

For a private repo, add Ollama's public key (usually `~/.ollama/id_ed25519.pub`) at [huggingface.co/settings/keys](https://huggingface.co/settings/keys) ([Hugging Face: Use Ollama with any GGUF model](https://huggingface.co/docs/hub/en/ollama)).

### Troubleshooting Hugging Face access

| Message | What to do |
| --- | --- |
| Hugging Face did not accept this token. | Check that you copied all of it and that it has not been revoked. |
| Needs access: your Hugging Face token cannot read this file yet. | Request access on the repo page, then open the repo again once access is granted. |
| Hugging Face refused Ollama's download. | Add Ollama's public key to the Hugging Face account that has access to the repo. |
| Could not read the saved Hugging Face token. | Select **Retry**. |
| Could not remove the token. | Try again. |

## Memory for local models

**Settings > Models > Memory for local models** sets how much context local models get. **Auto (fits this computer)** starts each model at the largest size that stays in memory, which is your GPU, or RAM when there is no GPU (up to 32K tokens then). When no size fits, or Desktop cannot measure the model or the GPU, the model starts at 16K tokens. A conversation that outgrows its size gets more room before Desktop summarises it. No model goes past the context it was trained on. You can also choose a fixed size.

In a chat using this computer's Ollama, open **Model settings** below the message field and select **Context** to change the same default. A fixed size stays visible when the tray is closed. Use **Reset context to Auto** to restore automatic sizing. If the tray says the context is set on the Models screen, change it in that model's settings. If a save fails, the current size stays in place and you can try again.

You can also select **Change context size** from the context ring's tooltip or from a reply that stops at the context limit. You can also focus the ring and press Enter. If the model has its own context size, the ring and stop row point to the Models screen where that override is set.

## Per-model settings

In **Models > Installed**, select **Settings** on a chat model to tune it where its server supports each option, then select **Save**. Your choices apply to every request for that model. **Clear all** restores the defaults.

- **Context:** keep the size from Settings, choose **Auto** when it is offered, or set a size for this model. The **Runs at** note shows the resulting size.
- **Draft tokens:** for models that support drafting. Leave it blank for the model's default, enter `0` to turn drafting off, or enter a whole number up to 16. A change reloads the model.
- **Keep loaded:** how long Ollama keeps the model loaded after its last request: **Server default**, **5 minutes**, **30 minutes**, **1 hour**, **4 hours**, or **Until Ollama stops**.

## Start local model servers from Desktop

**Settings > Models > Model servers** lists **This computer** first. For This computer and other servers on your computer, Desktop can **Start** a server that is not running, **Stop** and **Restart** one it started, and you can change its **Launch settings**. They include **Flash attention** and, for Ollama, **KV cache type**. The rest depends on the server:

- For Ollama, Desktop runs `ollama serve`.
- For an OpenAI-compatible address, Desktop runs a llama-server router. Enter the **Models folder** that holds your GGUF models and, if llama-server is not on your PATH, the full path in **llama-server program**. The router needs a llama-server build that accepts `--models-dir`.

Launch settings apply the next time Desktop starts the server. After you save a change, select **Restart to apply**. A server that was not started by Desktop keeps its own settings: stop it, then start it from Desktop to use them. A server on another machine runs there, so Desktop cannot start it.

### Troubleshooting local servers

- **In use by another program:** stop the program that holds the address, then select **Check now**.
- **Desktop could not find Ollama on this computer:** install it from ollama.com, then check again. For llama-server, enter its full path if it is not on your PATH.
- **If Desktop was running it before it closed unexpectedly:** on Windows, end `ollama.exe` or `llama-server.exe` in Task Manager, then start it in Desktop again.
- **A saved SSH server shows Refused and says "Remove this server and add it again.":** its saved SSH destination or port is not usable, and Desktop does not connect to it. Add it again with a destination such as `user@gpu.example.com` and, if you set one, the port the model server listens on, on that machine (1 to 65535). A server with no saved port uses Ollama's 11434.

To add a server on another machine, see [Model servers](./model-servers.md).
