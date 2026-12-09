---
title: Self-Host Configuration Reference
description: Core settings and connection details for the Docker Compose deployment
sidebar_position: 2
---

# Self-Host Configuration Reference

Start with [`.env.selfhost.example`](https://github.com/bike4mind/bike4mind/blob/main/.env.selfhost.example). It documents the settings for bundled services, model providers, and optional integrations. After editing `.env.selfhost`, recreate the affected services with the [quickstart](./index.md). Use the same project, overrides, and profiles you started with.

## Core (required to boot)

| Variable | Purpose |
| --- | --- |
| `B4M_SELF_HOST` | Enables the self-host runtime. The template sets it to `true`. |
| `MONGODB_URI` | MongoDB connection string. The app requires a replica set for transactions. |
| `JWT_SECRET`, `SESSION_SECRET` | Signing keys. Generate each separately with `openssl rand -hex 32`. |
| `SECRET_ENCRYPTION_KEY` | Encrypts credentials stored in the database. Keep a protected copy with your backups. |
| `CHAT_COMPLETION_INTERNAL_SECRET`, `INTERNAL_WS_SECRET`, `INTERNAL_S3_WEBHOOK_SECRET` | Shared secrets for internal service calls. Generate each separately. |
| `APP_URL` | Exact browser origin, including scheme and any port. Leave out the path and trailing slash. |
| `B4M_BOOTSTRAP_ADMIN_EMAIL` | Email for the first admin. Use the email-code sign-in flow. An unset value lets the first email-code registration become admin. |
| `MEMORY_KEY_SECRET` | Optional persistent key for durable user memory. Generate a separate key and back it up. |

## Local infra backends (bundled services)

| Service | Settings |
| --- | --- |
| MinIO | Keep `MINIO_ROOT_USER` and `MINIO_ROOT_PASSWORD` in sync with `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`. Keep `AWS_ENDPOINT_URL_S3` on the internal origin. Set `S3_PRESIGN_ENDPOINT` if browsers need a reachable S3 API origin for signed downloads. |
| ElasticMQ | The SQS endpoint and queue URLs in the template match `elasticmq.conf`. |
| Mailpit | Read sign-in emails on port `8025` by default. For outbound delivery, set `MAIL_*` to a real SMTP provider. |
| WebSocket | Update the browser-facing `WEBSOCKET_URL` when remapping `WS_HOST_PORT` or adding a proxy. |
| Completions | Update `CHAT_COMPLETION_PUBLIC_URL` when remapping `CHATCOMPLETION_HOST_PORT` or routing the standalone API through a proxy. |

See the [security notes](./index.md#security-notes) before exposing the stack to remote traffic.

## LLM providers

Set keys for the providers you use. Users can also configure their own provider keys under **Profile menu > More > API Keys**. For local inference, follow the [Ollama setup](./index.md#local-models-with-ollama-no-api-keys).

## Optional integrations

See [optional services](https://github.com/bike4mind/bike4mind/blob/main/SELF_HOST.md#optional-services) for profiles, local file search, and GitHub repository data lakes. The env template lists additional provider settings, including OAuth, Slack, and Bedrock.

## Rotating the encryption key

Use the [Compose rotation procedure](https://github.com/bike4mind/bike4mind/blob/main/docs/security/credential-storage.md#rotate-the-compose-encryption-key). Keep `SECRET_ENCRYPTION_KEY_PREVIOUS` available until the rewrite is verified and retain the old key for older backups. The previous key must be empty, `not-configured`, or 64 hexadecimal characters.

For an older install that stored credentials in plaintext, use the [legacy backfill](https://github.com/bike4mind/bike4mind/blob/main/docs/security/credential-storage.md#backfill-plaintext-credentials-on-compose). A throwaway Compose evaluation can set `B4M_ALLOW_PLAINTEXT_SECRETS=true` and leave the nonempty template encryption value in place. This keeps stored credentials in plaintext.
