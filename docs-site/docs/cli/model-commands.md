---
title: Local Model Commands
description: Find, download, run and remove local models on Ollama with b4m models, chat with models on Desktop's saved model servers, the fit check, --force, resuming a pull, and the MCP models_pull tool
sidebar_position: 13
last_reviewed: 2026-12-16
---

# Local Model Commands

`b4m models` finds GGUF builds on Hugging Face, downloads them (or Ollama library models) into Ollama, makes one the model the CLI chats with, and removes them again. Listing, pulling, using and removing models need a running model runtime or a saved model server; `search`, `show` and `curated` do not. On this computer, `pull`, `use` and `rm` need [Ollama](https://ollama.com); `ls` also lists the models of another runtime it finds running here. To chat with an Ollama host's models without managing them, see [Self-hosted Ollama](./local-models.md).

| Command                                   | What it does                                                             |
| ----------------------------------------- | ------------------------------------------------------------------------ |
| `b4m models ls`                           | List the models installed on Ollama                                      |
| `b4m models search <terms>`               | Search Hugging Face for GGUF repos                                       |
| `b4m models show <owner/repo>`            | List a repo's builds with size, fit and the ref to pull                  |
| `b4m models curated`                      | List Bike4Mind's curated models, with picks for this computer first      |
| `b4m models pull <ref>`                   | Download a model after showing its size, license and fit                 |
| `b4m models use <name>`                   | Make an installed model, or a model on a saved server, the CLI's default |
| `b4m models rm <name>`                    | Remove an installed model                                                |
| `b4m models servers`                      | List the model servers saved in Desktop, with status                     |
| `b4m models servers discover <user@host>` | Find the model servers running on another machine, over SSH              |
| `b4m models servers login <name>`         | Give the CLI its own credential for a server                             |
| `b4m models servers logout <name>`        | Remove the CLI's credential for a server                                 |

`ls`, `search`, `show`, `curated` and `servers` print JSON with `--output-format json`. `ls`, `use`, `pull` and `rm` take `--server <name>` to act on a [Desktop model server](../desktop/model-servers.md) instead of the local Ollama.

## Pick and download a model

Search Hugging Face, then look at one repo's builds:

```bash
b4m models search smollm2 135m
b4m models show bartowski/SmolLM2-135M-Instruct-GGUF
```

`search` hides abliterated and uncensored builds and says how many it hid; add `--include-abliterated` to list them last. `show` lists every build, smallest first, with a fit rating for your machine and the ref to pull:

```text
Builds (smallest first):
  BUILD     SIZE    FIT   OLLAMA REF
  IQ3_XS    88 MB   fits  hf.co/bartowski/SmolLM2-135M-Instruct-GGUF:IQ3_XS
  ...
  Q4_K_M    105 MB  fits  hf.co/bartowski/SmolLM2-135M-Instruct-GGUF:Q4_K_M
  ...
  Fit is a rough estimate from each file's size for this machine (no GPU, 67.3 GB RAM); pull explains it.

Pull one with: b4m models pull bartowski/SmolLM2-135M-Instruct-GGUF:Q4_K_M
```

## Browse the curated list

`b4m models curated` lists the models Bike4Mind picked, with the picks for this computer's memory first, then every curated build with the ref to pull, its size, license and tags. It contacts no model runtime and downloads no model; pull a row with `b4m models pull <ref>`.

The CLI ships with a bundled list and can use a newer signed one. After a successful check it checks again once 6 hours have passed; after a failed one it retries sooner, from 15 minutes, doubling up to 6 hours. A command waits at most 3 seconds for a due check. The CLI verifies the list against the keys built into the CLI and caches it under `~/.bike4mind/model-hub/curated/`. A list that fails verification is ignored and the last good one stays. When the CLI can fetch newer lists, the output names where the list came from.

- `--refresh` checks for a newer list now.
- `--offline`, or `B4M_CURATED=off`, uses the last verified cached list (else the bundled one) and makes no request. `pull` accepts `--offline` too, for the curated list it reads; the download itself still goes to the network.

A license that is not permissive, the model's own or its base model's, shows as `restricted: <license>`, followed by `(base: <license>)` when the base model's license is not permissive. `pull` asks you to accept it first. Abliterated builds are never on the list.

## Pull a model

Pull a Hugging Face build as `owner/repo:quant` (Q4_K_M when you leave the quant out), or an Ollama library model by name:

```bash
b4m models pull bartowski/SmolLM2-135M-Instruct-GGUF:Q4_K_M
b4m models pull smollm2:135m
```

Nothing downloads without your confirmation. `pull` prints the size, license and fit first, then asks `Download 271 MB? [y/N]`. `--yes` skips that question. A license that is not a permissive open-source one, or no declared license, is named with a link and must be accepted at a prompt or with `--accept-license`. For an Ollama library model, the CLI reads the license from the model's own license texts, and only unmodified Apache-2.0 or MIT texts count as permissive. Refs that name any other registry are refused.

```text
Model:    smollm2:135m (Ollama registry)
Digest:   9077fe9d2ae1
Size:     271 MB
License:  Apache-2.0
Runtime:  Ollama at http://127.0.0.1:11434
Fit:      fits. Rough estimate from the file size: about 490 MB before context memory, at up to the 32K context the CLI requests, of the 50.5 GB a model can use in RAM here.
```

### Gated repositories

A gated Hugging Face repo needs access granted to your account first. `pull` tells you to request access on the repo's page, set `HF_TOKEN` to a token of that account, and add your Ollama public key (`~/.ollama/id_ed25519.pub`) at https://huggingface.co/settings/keys so Ollama's own download is allowed.

## Check whether a model fits

Every build is rated for the machine Ollama runs on:

- `fits`: the file and its working memory fit with room left for context.
- `tight`: it fits with little room to spare, or part of it runs from system RAM and replies are slower.
- `too large`: it does not fit in the memory a model can use here.
- `unknown`: the CLI cannot read the machine's memory, Ollama runs on another machine, the target is a saved model server (`--server`), or Hugging Face does not report the size of the build or its vision projector.

The rating is a rough estimate from the file size, at the context the CLI asks Ollama for: the model's trained length capped at 32K tokens, or at `OLLAMA_MAX_NUM_CTX` when you set it. When the trained length is unknown, as for an Ollama library model, the cap itself is used.

`pull` refuses a too-large build before asking anything:

```text
Fit:      too large. Rough estimate from the file size: about 50.8 GB before context memory, at the 32K context the CLI requests, more than the 50.5 GB this computer can hold for a model.
Error: Nothing was downloaded: this build is rated too large for this machine. Pick a smaller quant from: b4m models show bartowski/Llama-3.3-70B-Instruct-GGUF, or re-run with --force to download it anyway.
```

When the CLI could not read the GPU, the rating counts system RAM only and the error says so. Pick a smaller quant from `show`, or add `--force` to download it anyway. `--force` skips only the fit check: the license and download prompts still apply. A `tight` or `unknown` rating never blocks a pull.

## Resume an interrupted pull

Ctrl-C cancels a pull without installing anything:

```text
Pull cancelled. Nothing was installed; Ollama keeps the partial download, so pulling again resumes it.
```

Run the same `pull` again to resume. The CLI says how much was already on disk:

```text
pulling manifest
Already downloaded: 27 MB; pulling the rest.
...
Pulled smollm2:135m. Chat with it by default: b4m models use smollm2:135m
```

## Chat with a local model

```bash
b4m models use smollm2:135m
```

```text
Default model: smollm2:135m on Ollama at http://127.0.0.1:11434
Start chatting with: b4m
```

`b4m` and `b4m -p` use this default model. `b4m models ls` marks it `default`. To chat with a model on a server saved in Desktop, see [Chat with a model on a server](#chat-with-a-model-on-a-server).

## Remove a model

```bash
b4m models rm smollm2:135m
```

`rm` asks first; `--yes` skips the question. If the model was your default, the CLI says so and you pick another with `b4m models use`.

## Use an Ollama on another machine

With no host from `--ollama-host`, `B4M_OLLAMA_HOST` or a saved one, `b4m models` uses a runtime it finds running on this computer, preferring Ollama. To use a specific Ollama, pass `--ollama-host` once; a host that answers is saved for later commands:

```bash
b4m models ls --ollama-host http://gpu-box.example.com:11434
```

`--ollama-host` wins over `B4M_OLLAMA_HOST`, which wins over the saved host. A host without a scheme gets `http://` and, when it has no port, port 11434, so `gpu-box` means `http://gpu-box:11434`. A host written with a scheme is used as written. When a host is saved, `--ollama-host ''` clears it and prints `Cleared the saved Ollama host.`

The CLI cannot read another machine's memory, so builds on a remote host are rated `unknown` and never blocked. `show` says:

```text
  Fit is unknown. Ollama at http://gpu-box.example.com:11434 runs on another machine, whose memory this one cannot read.
```

An Ollama reached through an SSH tunnel looks local, so it is rated as the machine you run the CLI on:

```bash
ssh -N -L 11500:127.0.0.1:11434 user@gpu-box.example.com
b4m models ls --ollama-host http://127.0.0.1:11500
```

If the far machine has more memory than yours, add `--force` to pull a build rated too large.

## Use the model servers saved in Desktop

The CLI reads the server list you keep in Desktop (**Settings > Models > Model servers**). It never changes that list. `b4m models servers` shows each server with its kind, address, access, whether the CLI has a credential for it, and whether it answers:

```bash
b4m models servers
```

```text
NAME     KIND    ADDRESS                      ACCESS     CREDENTIALS                               STATUS             NOTE
shared   Ollama  http://127.0.0.1:11434       Manage     none                                      online (4 ms)
vllm     vLLM    http://127.0.0.1:8001        Chat only  none                                      online (6 ms)
gpu-box  Ollama  https://gpu-box.example.com  Manage     needed: b4m models servers login gpu-box  needs credentials

Tool support: not checked. Add --check-tools to send each OpenAI-compatible server a one-token request.
```

A server saved in Desktop with an SSH destination shows as `ssh user@gpu-box`, or as `ssh user@gpu-box port 8080` when it is not on Ollama's port 11434. The CLI reaches it through your computer's `ssh`, the same way Desktop does.

A saved SSH server with a missing or unusable destination or port stays in the list with its reason. Remove it in Desktop and add it again. You can still run `b4m models servers logout <name>` to remove its CLI credential.

The NOTE column warns when a server uses plain http on a private network ("Unencrypted"), says why when its address cannot be used (for example plain http to a public address), and warns when a public server answers anyone without credentials ("Open to anyone"). A server reached over SSH gets no address note. Add `--check-tools` to send each OpenAI-compatible server a one-token request that declares a tool; a server that refuses tool calls gets a note saying what to change on it.

Desktop keeps its credentials in your operating system's encrypted storage (without one, only in memory while Desktop runs), which the CLI does not read. For a server that needs one, type it once for the CLI. The input is hidden, and the CLI saves it only after the server accepts it:

```bash
b4m models servers login gpu-box
```

Pipe the credential instead with `--token-stdin`. Press Ctrl-C during `login` to end the credential check: the CLI prints `Cancelled.`, exits with code 130 and saves nothing. The CLI keeps its copy in `~/.bike4mind/config.json`, which it writes with owner-only file permissions (0600), next to its own sign-in tokens. `b4m models servers logout gpu-box` removes it, and also accepts the raw server id to clear a credential whose server was deleted in Desktop. The same address rules as in Desktop apply: the CLI refuses plain http to a public address, with or without a credential, and sends credentials over https, or over http only to this computer or a Tailscale IPv6 address.

### Find the servers on another machine

`b4m models servers discover` signs in to a machine with your `ssh` and looks for model servers on its `127.0.0.1`: Ollama on `11434`, LM Studio on `1234`, llama-server on `8080`, and vLLM on `8000`. Add `--port` to look on one other port instead. It sends no API key, and it gives up after 30 seconds:

```bash
b4m models servers discover user@gpu-box.example.com
```

```text
Looking for model servers on user@gpu-box.example.com (Ollama 11434, LM Studio 1234, llama-server 8080, vLLM 8000)
PORT   KIND               VERSION  MODELS  NOTE
11434  Ollama             0.12.0   3
8080   llama-swap                  12
8000   OpenAI-compatible                   asks for an API key

To use one, add it in Desktop under Settings, Model servers: choose SSH and enter user@gpu-box.example.com. The CLI then lists it in: b4m models servers
```

The CLI does not save servers; add one in Desktop, as the output says. When nothing answers, the command says why and what to do, such as starting the server or enabling `AllowTcpForwarding` in the machine's `sshd_config`. It exits with 1 when it finds nothing. Add `--output-format json` for JSON.

### Act on a server

Add `--server <name>` to act on one of these servers:

```bash
b4m models ls --server vllm
```

On an OpenAI-compatible server such as vLLM, `ls` shows each model once with its context length, the other names it answers to, and a LoRA adapter's base model. `pull` and `rm` work only on an Ollama server that Desktop lets you manage. A server set to Chat only in Desktop, and servers such as vLLM that serve a fixed set of models, refuse them. A pull still shows the size and license and asks first.

### Chat with a model on a server

`use --server` makes a model on one of these servers the CLI's default. A name the server also answers to is saved as the model's own name:

```bash
b4m models use qwen --server vllm
```

```text
qwen is another name for qwen-small on vllm; saving qwen-small.
Default model: qwen-small on vllm
Start chatting with: b4m
```

The default remembers the server, so `b4m` and `b4m -p` send it there and never to a model with the same name somewhere else. In an interactive session, `/model` lists every server's models next to the hosted and Ollama models, named by server (`qwen-small on vllm`). The same model on two servers is two entries. Startup waits only for the default model's server; the other servers join `/model` as they answer. When you are signed out and no other model is listed, startup waits for the other servers too. A server that is down, does not answer within 5 seconds (20 seconds over SSH), or was never logged into is left out without a startup line.

Tools are on whenever the server supports them. When it does not, the turn still answers without tools and the CLI says once why and what to change. With `b4m -p`:

```text
Notice: vllm was started without tool calling, so its chats run without tools. Restart vLLM with --enable-auto-tool-choice and a --tool-call-parser for the model, then start a new b4m session.
```

A server started with a small fixed context, such as vLLM's `--max-model-len 4096`, may not hold the CLI's instructions and tools. Then its chats run without tools and the notice names the context to restart with; if the instructions alone do not fit, the turn fails with an error that names the context to restart with. An Ollama model without tool support also chats without tools, with a notice, as does one whose tool support the CLI could not check.

When the default model's server cannot be used, the CLI stops and says why instead of switching to another model. `b4m -p` prints:

```text
Error: Cannot chat with qwen-small on vllm: vllm needs credentials. Run: b4m models servers login vllm
The CLI does not switch to another model on its own. To pick one, run: b4m models use <name>
```

The same happens when the server is down, does not answer within 60 seconds, no longer serves the model, or is no longer saved in Desktop. Start the server, log in, or pick another model with `b4m models use`. Fallback models set in the CLI's config never replace a model on a server, and a reply that stops arriving for 5 minutes ends with an error.

## Manage models from an MCP client

When the CLI runs as an MCP server over stdio (`b4m mcp serve` with its default toolsets, or `b4m mcp serve --local`, which serves only these tools), it offers `models_list`, `models_search`, `models_pull` and `models_remove` with the same checks. The host comes from `B4M_OLLAMA_HOST`, the saved host, or detection, as for `b4m models`. `models_remove` follows the same rule as `models_pull` below: a client that supports elicitation asks you before the model's files are deleted, and any other client gets a `b4m models rm` command to run in your terminal instead. `models_list`, `models_pull` and `models_remove` also take a `server` argument naming a Desktop model server, with the same credentials and the same pull and remove limits.

`models_pull` never downloads on its own. A client that supports elicitation asks you directly, showing the size, every license and the fit. Any other client gets the preview and a command to run in your terminal, where the CLI asks you:

```json
{
  "status": "confirm-in-terminal",
  "downloaded": false,
  "source": "ollama",
  "model": "smollm2:135m",
  "sizeBytes": 270898672,
  "size": "271 MB",
  "revision": null,
  "digest": "9077fe9d2ae1",
  "licenses": [
    "Apache-2.0"
  ],
  "license": {
    "label": "Apache-2.0",
    "link": "https://ollama.com/library/smollm2",
    "permissive": true
  },
  "acknowledgementRequired": false,
  "runtime": "Ollama at http://127.0.0.1:11434",
  "fit": {
    "verdict": "fits",
    "detail": "Rough estimate from the file size: about 490 MB before context memory, at up to the 32K context the CLI requests, of the 50.5 GB a model can use in RAM here."
  },
  "command": "B4M_OLLAMA_HOST=http://127.0.0.1:11434 b4m models pull smollm2:135m",
  "userApproval": "Nothing was downloaded. This MCP client cannot ask the user, so the download has to be approved in a terminal: show the user the size and licenses above and give them the command. The CLI shows them again and asks before downloading."
}
```

The `B4M_OLLAMA_HOST=` prefix appears only when the host came from that variable; a `--server` call adds `--server <name>`.

A model rated too large returns `"status": "too-large"` and nothing is downloaded. The client can call again with `force: true` if you ask for it anyway. That only lets the request reach you: you still approve the download, and the terminal command it returns includes `--force`.

## See also

- [Self-hosted Ollama](./local-models.md) - chat with an Ollama host's models from the picker
- [Configuration](./configuration.md) - where the CLI keeps its settings
