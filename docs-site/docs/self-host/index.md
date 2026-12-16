---
title: Self-Host Quickstart
description: Clone the repository, configure .env.selfhost, start the Docker Compose stack, sign in, and make your first API call.
sidebar_position: 1
last_reviewed: 2026-12-16
slug: /self-host
---

# Self-Host Quickstart

This page takes you from a fresh checkout to a running Bike4Mind instance on one machine, with Docker Compose.

The stack includes MongoDB, MinIO object storage, ElasticMQ queues, and Mailpit for sign-in emails. You use a cloud model provider or run a model locally with Ollama.

To use local models on your own computer without running this stack, you can also use [Bike4Mind Desktop](https://github.com/Bike4Mind/desktop-releases/releases/latest). It works with Ollama or an OpenAI-compatible model server that you add under **Settings > Models > Model servers**. To search Hugging Face for GGUF models and pull them, open **Models** from the account menu and select **Explore**.

## Prerequisites

- Git, Docker with BuildKit, and OpenSSL.
- Docker Compose v2.24.4 or newer. The Caddy and Tailscale overrides use the Compose `!override` tag, which older versions reject.
- Internet access on the first start for images, build dependencies, and any model downloads. Allow time and disk space for the local builds. The app image is published for amd64 and arm64, and Compose builds the supporting services from the checkout.
- One provider key for chat, or enough additional RAM and disk for the [Ollama model](./configuration.md#local-models-with-ollama-no-api-keys) you choose.

Use a trusted machine and network for the quickstart. For a host that other machines can reach, follow the [security notes](./security.md#security-notes) before starting.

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
2. Set `B4M_BOOTSTRAP_ADMIN_EMAIL` to the email you use to sign in. For local testing, `admin@example.com` works with Mailpit.
3. Set one model provider key, such as `OPENAI_API_KEY` or `ANTHROPIC_API_KEY`. For keyless local chat, follow [Local models with Ollama](./configuration.md#local-models-with-ollama-no-api-keys) before starting.

The stack refuses to start until `SECRET_ENCRYPTION_KEY` is a valid 64-character hex key, unless you use the evaluation-only plaintext opt-out described in [Operations](./operations.md#rotating-the-encryption-key). If you use user memory, set a separate `MEMORY_KEY_SECRET` with the same generator. Keep a protected copy of your environment and keys for restores. The [environment template](https://github.com/bike4mind/bike4mind/blob/main/.env.selfhost.example) lists additional providers and integration settings, and the [configuration reference](./configuration.md) explains the main ones.

## 3. Bring up the stack

```bash
docker compose -f compose.selfhost.yaml --env-file .env.selfhost pull app validate-secrets subscriber-fanout
docker compose -f compose.selfhost.yaml --env-file .env.selfhost up -d
docker compose -f compose.selfhost.yaml --env-file .env.selfhost ps -a
curl -fsS http://localhost:3000/api/health
```

For bundled Ollama, use the `--profile ollama` command from [Local models with Ollama](./configuration.md#local-models-with-ollama-no-api-keys) in place of the `up -d` line. `validate-secrets` and `createbuckets` are one-shot initialization jobs that should exit with code 0. If the app is still starting, retry the health check or [read the logs](./troubleshooting.md). If the app image is unavailable, see [source builds](./operations.md#updates-and-source-builds).

## 4. Sign in

1. At [localhost:3000](http://localhost:3000), request a one-time code for your bootstrap email.
2. Read the email at [localhost:8025](http://localhost:8025), enter the code, and complete the registration form.
3. In a new chat, select a model from the provider you configured and send a test message.

Bootstrap applies to email-code sign-in, not OAuth. If you leave the bootstrap email unset, the first account to register by email code becomes admin. After the first account exists, a new account needs an invite unless an admin enables open registration or an enabled partner signup rule matches the email's domain.

## 5. Make your first API call

For API clients, open the profile menu, select **More > API Keys**, and create a key with the `ai:chat` and `notebooks:write` scopes. Load it into `B4M_API_KEY` in your shell. Copy a chat model ID from the first response and the session `id` from the second into the third command.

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

The third command uses a plain prompt and returns a Server-Sent Events stream. In the default stack the `chatcompletion` service serves the turns endpoint on port 8788, while sessions and quests stay on port 3000. The reply arrives as `delta` events, each appending text to a reply slot, and a `replace` event rewrites a slot whole. A single `settled` event ends the turn. Treat `"failed":true` in `settled`, or an `error` event, as a failure. If you close the connection early, the turn still finishes and is saved to the session. Read it back with `GET http://localhost:3000/api/v1/quests/<quest-id>`, using the `quest_id` from the `turn` event.

The standalone [streaming completions API](../api/completions/index.md) listens at `http://localhost:8788` in the base stack. If you remap `CHATCOMPLETION_HOST_PORT`, also set `CHAT_COMPLETION_PUBLIC_URL` to the new origin: the CLI discovers the completions endpoint from it.

## Next steps

- [Configuration reference](./configuration.md) - environment variables, Ollama, and optional services.
- [Operations](./operations.md) - updates, MongoDB upgrades, backups, and key rotation.
- [Security and remote access](./security.md) - harden the stack and share it over Tailscale or a public domain.
- [Troubleshooting](./troubleshooting.md) - diagnose common problems and see what the open core includes.
- [Use the CLI with your instance](../cli/configuration.md#use-your-self-hosted-instance) - point the `b4m` terminal agent at your stack and sign in.
