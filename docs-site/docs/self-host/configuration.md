---
title: Self-Host Configuration Reference
description: The core .env.selfhost settings, bundled backend services, local models with Ollama, and the optional Compose profiles.
sidebar_position: 2
---

# Self-Host Configuration Reference

This page explains the settings in `.env.selfhost` and the optional services you can turn on.

Start with [`.env.selfhost.example`](https://github.com/bike4mind/bike4mind/blob/main/.env.selfhost.example). It documents the settings for bundled services, model providers, and optional integrations. After editing `.env.selfhost`, run `up -d` again so Compose recreates the affected containers. Use the same project, override files, and profiles you started with.

## Core (required to boot)

| Variable | Purpose |
| --- | --- |
| `B4M_SELF_HOST` | Enables the self-host runtime. The template sets it to `true`. It also defaults the **Enforce Credits** admin setting to off, so requests do not need credits. |
| `MONGODB_URI` | MongoDB connection string. The app requires a replica set for transactions. |
| `JWT_SECRET`, `SESSION_SECRET` | Signing keys. Generate each separately with `openssl rand -hex 32`. |
| `SECRET_ENCRYPTION_KEY` | Encrypts secrets stored in the database. Must be 64 hex characters, or the stack does not start. For an evaluation install only, `B4M_ALLOW_PLAINTEXT_SECRETS=true` lets the stack start with a warning and keeps stored secrets unencrypted; keep the template's placeholder key in place, because an empty key still stops startup. `SECRET_ENCRYPTION_KEY_PREVIOUS`, when set, must be 64 hex characters or `not-configured`, with or without the opt-out. See [Operations](./operations.md#rotating-the-encryption-key). Keep a protected copy with your backups. |
| `CHAT_COMPLETION_INTERNAL_SECRET`, `INTERNAL_WS_SECRET`, `INTERNAL_S3_WEBHOOK_SECRET` | Shared secrets for internal service calls. Generate each separately. |
| `APP_URL` | Exact browser origin: scheme, host, and optional port. Leave out the path and trailing slash. |
| `APP_HOST_PORT` | Optional. Serves the app on a different host port (default `3000`). Services still reach each other on their internal ports. If you change it, update `APP_URL` to match. |
| `B4M_BOOTSTRAP_ADMIN_EMAIL` | Email for the first admin. Use the email-code sign-in flow. An unset value lets the first email-code registration become admin. |
| `MEMORY_KEY_SECRET` | Optional persistent key for durable user memory. Generate a separate key and back it up. The production preflight in [Security](./security.md#security-notes) fails while it is empty. |

## Local infra backends (bundled services)

| Service | Settings |
| --- | --- |
| MinIO | Keep `MINIO_ROOT_USER` and `MINIO_ROOT_PASSWORD` equal to `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`: the app's S3 client authenticates with the `AWS_*` values. Keep `AWS_ENDPOINT_URL_S3` on the internal origin. Set `S3_PRESIGN_ENDPOINT` if browsers need a reachable S3 API origin for browser-facing signed URLs. |
| ElasticMQ | The SQS endpoint and queue URLs in the template match `elasticmq.conf`. |
| Mailpit | Read sign-in emails on port `8025` by default. For outbound delivery, set `MAIL_*` to a real SMTP provider. |
| WebSocket | Update the browser-facing `WEBSOCKET_URL` when remapping `WS_HOST_PORT` or adding a proxy. |
| Completions | Update `CHAT_COMPLETION_PUBLIC_URL` when remapping `CHATCOMPLETION_HOST_PORT` or routing the standalone API through a proxy. |

To move a published port that is already taken on your host, set the matching `*_HOST_PORT` variable defined in `compose.selfhost.yaml`. The template lists the common ones. Services still reach each other on their fixed internal ports. See the [security notes](./security.md#security-notes) before exposing the stack to remote traffic.

## LLM providers

Set keys for the providers you use. For each provider, the app uses the user's own key first, then a key stored in the admin settings, then the key in `.env.selfhost`. Users add their own provider keys under **More > API Keys** in the profile menu. For local inference, follow the Ollama setup below.

`SUBQ_API_KEY` enables the SubQ Savant chat models and the SubQ Snap decision models in the Decisions API. Snap decision requests ask SubQ to skip storage. Savant chat follows SubQ's [Chat Completions data retention policy](https://docs.subq.ai/using-the-api/data-retention/).

## Local models with Ollama (no API keys)

Set these values in `.env.selfhost`, replacing the template's larger model list. The template suggests `qwen3.5:2b-q4_K_M` for a CPU-friendly first chat. `OLLAMA_MAX_NUM_CTX` is the upper bound for chat context in tokens: raise it for longer prompts as memory allows, and lower it if context allocation runs out of memory. Add `qwen3-embedding:0.6b` to the space-separated list if you also want local file search.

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

Keep any Compose override files in these commands. Wait for the model to appear in `ollama list`, then select it in a new chat. The `ollama-pull` job can exit successfully after a failed pull, so check its logs and the model list. Model files persist in the `ollama-data` volume.

<!-- docs-guard-ignore-next-line -->
- **Use an existing Ollama server.** Set `OLLAMA_BASE_URL` to its URL as seen by Docker. For Ollama on the Docker host, use `http://host.docker.internal:11434` and make sure Ollama listens on an address the containers can reach. Start without the `ollama` profile.
- **Use an NVIDIA GPU.** With the NVIDIA Container Toolkit configured, add `-f compose.ollama-gpu.yaml` after the base file. The [MoE override](https://github.com/bike4mind/bike4mind/blob/main/compose.ollama-moe.yaml) is a separate file, added after the GPU override, or on its own without a GPU. Use `ollama ps` inside the container during inference to check CPU and GPU placement. Model weights and context both consume memory.

## Optional services

Add `--profile NAME` to the Compose start command for each bundled service you enable. Find the settings for each profile in the [environment template](https://github.com/bike4mind/bike4mind/blob/main/.env.selfhost.example).

| Profile | What to configure |
| --- | --- |
| `search` | Set `SEARXNG_BASE_URL=http://searxng:8080` for SearXNG. If you also configured SerpAPI, set the **Web Search Provider** admin setting to `searxng` to lead with SearXNG, because `auto` leads with SerpAPI. With both configured, the other provider is the backup. |
| `imagegen` | Set `IMAGE_GEN_BASE_URL=http://imagegen:7860` and choose a checkpoint in `IMAGE_GEN_PULL_MODELS`. SD.Next supports local text-to-image. The local image service generates images but does not edit them; image edits need a cloud image provider. For NVIDIA, add [the image GPU override](https://github.com/bike4mind/bike4mind/blob/main/compose.imagegen-gpu.yaml). |
| `opensearch` | Set `OPENSEARCH_ENDPOINT` and `B4M_SELF_HOST_OPENSEARCH=true` for kNN Data Lake retrieval. Only chunks vectorized after both are set get indexed. Without OpenSearch, or when an OpenSearch query fails, retrieval scores the stored chunk vectors directly instead. |
| `agent-executor` | Set `AGENT_EXECUTOR_SERVICE=http://agentexecutor:8080` and a generated `AGENT_EXECUTOR_INTERNAL_SECRET`. Without `AGENT_EXECUTOR_SERVICE`, agent execution is unavailable and the rest of the app is unaffected. |
| `render` | Starts the Studio video export worker. Without it, an export waits until its deadline and its held credits are returned. |

### Offline RAG

Pull `qwen3-embedding:0.6b`, confirm that **Enable Auto Chunk and Vector** is on (it is by default), and turn on **Enable Data Lakes** in the admin settings. In the **AI** settings category, confirm that **Default Embedding Model** points at the local embedder. Upload a file to a data lake, wait for it to be chunked and embedded, then test retrieval from chat. OpenAI, Voyage AI, and Amazon Bedrock embedding models are also options. Changing the default affects new vectors: existing files keep their old vectors until you reprocess them.

### GitHub repository data lakes

Create a separate GitHub App with read-only Contents and Metadata access that subscribes to push events. Set its callback URL to `<APP_URL>/data-lakes/github/callback` and its webhook URL to `<APP_URL>/api/webhooks/github/lake`. GitHub must be able to reach the webhook URL to deliver push and uninstall events. Configure the `GITHUB_LAKE_APP_*` block in the env template and recreate the services. Then turn on **Enable Data Lakes** and **Data Lakes: GitHub repository source** in the admin settings. Manual re-sync is available. Scheduled reconciliation is off unless you turn on **Data Lakes: GitHub scheduled reconcile**.

### Status page

A public `/status` page, served by the app itself and readable without signing in, is off by default. See [Status page](https://github.com/bike4mind/bike4mind/blob/main/docs/self-host/status-page.md) for the two admin settings, the `/api/status/*` files, and what to monitor externally.

### Python artifacts offline

Python artifacts fetch Pyodide from the jsDelivr CDN by default. For offline use, host the Pyodide v0.25.1 full distribution yourself and set `PYODIDE_BASE_URL` to it.

### Other integrations

The env template lists additional provider settings, including OAuth, Slack, and Amazon Bedrock.

## Next steps

- [Quickstart](./index.md) - start the stack with your configuration.
- [Operations](./operations.md) - update, back up, and rotate the encryption key.
- [Security and remote access](./security.md) - prepare the stack for remote users.
- [Troubleshooting](./troubleshooting.md) - fix ports, models, uploads, and realtime problems.
