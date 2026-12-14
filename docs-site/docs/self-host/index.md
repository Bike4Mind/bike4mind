---
title: Self-Host Quickstart
description: Run the open core of Bike4Mind on your own hardware with Docker Compose - no AWS account required
sidebar_position: 1
slug: /self-host
---

# Self-Host Quickstart

For local chat or coding on your own computer, [Bike4Mind Desktop](https://github.com/Bike4Mind/desktop-releases/releases/latest) is the simpler setup. Use Ollama or add an OpenAI-compatible inference server under **Settings > Models > Model servers**. To browse Hugging Face and install models for Ollama, open **Models > Explore**.

Run Bike4Mind on one machine with Docker Compose. The stack includes MongoDB, MinIO object storage, ElasticMQ queues, and Mailpit for sign-in emails. Use a cloud model provider or run a model locally with Ollama.

## Prerequisites

- Git, Docker with BuildKit, Docker Compose v2.24.4 or newer, and OpenSSL.
- Internet access on the first start for images, build dependencies, and any model downloads. Allow time and disk space for the local builds. The app image is published for amd64 and arm64, and Compose builds the supporting services from the checkout.
- One provider key for chat, or enough additional RAM and disk for the [Ollama model](#local-models-with-ollama-no-api-keys) you choose.

Use a trusted machine and network for the quickstart. The base stack publishes the app, WebSocket gateway, and completions API on all host interfaces. For an internet-facing host, follow the [remote access checklist](https://github.com/bike4mind/bike4mind/blob/main/SELF_HOST.md#security-notes) before starting.

## 1. Get the compose files

Clone the full repository so Docker has the source for the supporting images.

```bash
git clone https://github.com/bike4mind/bike4mind.git
cd bike4mind
```

## 2. Configure your environment

```bash
(umask 077; cp -i .env.selfhost.example .env.selfhost)
```

Edit `.env.selfhost`:

1. Replace the six `change-me` values for `JWT_SECRET`, `SESSION_SECRET`, `SECRET_ENCRYPTION_KEY`, `CHAT_COMPLETION_INTERNAL_SECRET`, `INTERNAL_WS_SECRET`, and `INTERNAL_S3_WEBHOOK_SECRET`. Run `openssl rand -hex 32` separately for each value.
2. Set `B4M_BOOTSTRAP_ADMIN_EMAIL` to the email you'll use to sign in. For local testing, `admin@example.com` works with Mailpit.
3. Set one model provider key, such as `OPENAI_API_KEY` or `ANTHROPIC_API_KEY`. For keyless local chat, follow [Local models with Ollama](#local-models-with-ollama-no-api-keys) before starting.

If you use durable user memory, set a separate `MEMORY_KEY_SECRET` with the same generator. Keep a protected copy of your environment and keys for restores. The [environment template](https://github.com/bike4mind/bike4mind/blob/main/.env.selfhost.example) lists additional providers and integration settings.

## 3. Bring up the stack

```bash
docker compose -f compose.selfhost.yaml --env-file .env.selfhost pull app validate-secrets subscriber-fanout
docker compose -f compose.selfhost.yaml --env-file .env.selfhost up -d
docker compose -f compose.selfhost.yaml --env-file .env.selfhost ps -a
curl -fsS http://localhost:3000/api/health
```

For bundled Ollama, use the profile command below in place of the `up -d` line. `validate-secrets` and `createbuckets` are initialization jobs that should exit with code 0. If the app is still starting, retry the health check or [read the logs](https://github.com/bike4mind/bike4mind/blob/main/SELF_HOST.md#troubleshooting). For an unavailable app image, see [source builds](https://github.com/bike4mind/bike4mind/blob/main/SELF_HOST.md#updates-and-source-builds).

## 4. Sign in

1. At [localhost:3000](http://localhost:3000), request a one-time code for your bootstrap email.
2. Read the email at [localhost:8025](http://localhost:8025), enter the code, and complete the registration form.
3. In a new chat, select a model from the provider you configured and send a test message.

Bootstrap applies to email-code sign-in. If you leave the bootstrap email unset, the first account to register by email code becomes admin. Subsequent registration is invite-only until an admin enables open registration.

## 5. Make your first API call

For API clients, create a scoped key with `ai:chat` and `notebooks:write` under **Profile menu > More > API Keys** and load it into `B4M_API_KEY` in your shell. Copy a chat model ID from the first response and the session `id` from the second into the third command.

```bash
curl -fsS http://localhost:3000/api/v1/models -H "x-api-key: $B4M_API_KEY"

curl -fsS http://localhost:3000/api/v1/sessions \
  -H "x-api-key: $B4M_API_KEY" \
  -H 'content-type: application/json' \
  -d '{"name":"Smoke test"}'

curl -fsSN http://localhost:8788/api/v1/turns \
  -H "x-api-key: $B4M_API_KEY" \
  -H 'content-type: application/json' \
  -d '{"session_id":"<session-id>","message":"Say hello in five words.","model":"<model-id>","prompt_mode":"raw","max_tokens":256}'
```

This short model check uses a plain prompt and returns a Server-Sent Events stream. In the default stack the turns endpoint is served by the chatcompletion service on port 8788, while sessions and quests stay on port 3000. The reply arrives as `delta` events, and a final `settled` event ends the turn. Treat `"failed":true` in `settled`, or an `error` event, as a failure. If you close the connection early, the turn still finishes and is saved to the session; read it back with `GET http://localhost:3000/api/v1/quests/<quest-id>`, using the `quest_id` from the `turn` event.

For terminal use, see the [CLI self-host setup](https://github.com/bike4mind/bike4mind/blob/main/BIKE4MIND_CLI.md#using-your-self-hosted-stack). The standalone [streaming completions API](../api/completions/index.md) listens at `http://localhost:8788` in the base stack. If you remap `CHATCOMPLETION_HOST_PORT`, also set `CHAT_COMPLETION_PUBLIC_URL` to the new origin for CLI discovery.

## Local models with Ollama (no API keys)

Set these values in `.env.selfhost`, replacing the template's larger model list. The small Qwen model and 4,096-token context cap are a starting point for a plain CPU chat. Increase the cap for longer prompts, tools, or retrieval as memory allows. Add `qwen3-embedding:0.6b` to the space-separated list if you also want local file search.

```dotenv
OLLAMA_BASE_URL=http://ollama:11434
OLLAMA_PULL_MODELS=qwen3.5:2b-q4_K_M
OLLAMA_MAX_NUM_CTX=4096
```

```bash
docker compose -f compose.selfhost.yaml --env-file .env.selfhost --profile ollama up -d
docker compose -f compose.selfhost.yaml --env-file .env.selfhost --profile ollama logs ollama-pull
docker compose -f compose.selfhost.yaml --env-file .env.selfhost --profile ollama exec ollama ollama list
```

Keep any Compose override files in these commands. Wait for the model to appear in `ollama list`, then select it in a new chat. The download job can exit successfully after a failed pull, so check its logs and the model list. Model files persist in the `ollama-data` volume.

- **Use an existing Ollama server.** Set `OLLAMA_BASE_URL` to its URL as seen by Docker. See the [repository guide](https://github.com/bike4mind/bike4mind/blob/main/SELF_HOST.md#local-models-with-ollama-no-api-keys) for a host-native Ollama. Start without the `ollama` profile.
- **Use an NVIDIA GPU.** With the NVIDIA Container Toolkit configured, add `-f compose.ollama-gpu.yaml` after the base file. The [MoE override](https://github.com/bike4mind/bike4mind/blob/main/compose.ollama-moe.yaml) is separate. Use `ollama ps` inside the container during inference to check CPU/GPU placement. Model weights and context both consume memory.

## Operate your instance

- [Configuration reference](./configuration.md)
- [Updates and source builds](https://github.com/bike4mind/bike4mind/blob/main/SELF_HOST.md#updates-and-source-builds)
- [Backup and restore](https://github.com/bike4mind/bike4mind/blob/main/SELF_HOST.md#backup-and-restore)
- [Upgrading MongoDB](https://github.com/bike4mind/bike4mind/blob/main/SELF_HOST.md#upgrading-mongodb)
- [Optional services](https://github.com/bike4mind/bike4mind/blob/main/SELF_HOST.md#optional-services)
- [Troubleshooting](https://github.com/bike4mind/bike4mind/blob/main/SELF_HOST.md#troubleshooting)

## Security notes

The base stack is for a trusted machine and network. Review the [security checklist](https://github.com/bike4mind/bike4mind/blob/main/SELF_HOST.md#security-notes) before giving remote users access. The repository guide covers [Tailscale and Caddy](https://github.com/bike4mind/bike4mind/blob/main/SELF_HOST.md#share-your-instance-with-friends-secure-internet-exposure).

## What you get (and don't)

The open core includes chat, notebooks, artifacts, realtime updates, and background processing. See [feature coverage and platform options](https://github.com/bike4mind/bike4mind/blob/main/SELF_HOST.md#what-you-get-and-dont).
