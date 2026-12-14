# Self-Host Quickstart

For local chat or coding on your own computer, [Bike4Mind Desktop](https://github.com/Bike4Mind/desktop-releases/releases/latest) is the simpler setup. Use Ollama or add an OpenAI-compatible inference server under **Settings > Models > Model servers**. To browse Hugging Face and install models for Ollama, open **Models > Explore**.

Run Bike4Mind on one machine with Docker Compose. The stack includes MongoDB, MinIO object storage, ElasticMQ queues, and Mailpit for sign-in emails. Use a cloud model provider or run a model locally with Ollama.

[Start and sign in](#1-get-the-compose-files) | [Ollama](#local-models-with-ollama-no-api-keys) | [Optional services](#optional-services) | [Updates](#updates-and-source-builds) | [Backups](#backup-and-restore) | [Remote access](#share-your-instance-with-friends-secure-internet-exposure) | [Troubleshooting](#troubleshooting)

## Prerequisites

- Git, Docker with BuildKit, Docker Compose v2.24.4 or newer, and OpenSSL.
- Internet access on the first start for images, build dependencies, and any model downloads. Allow time and disk space for the local builds. The app image is published for amd64 and arm64, and Compose builds the supporting services from the checkout.
- One provider key for chat, or enough additional RAM and disk for the [Ollama model](#local-models-with-ollama-no-api-keys) you choose.

Use a trusted machine and network for the quickstart. The base stack publishes the app, WebSocket gateway, and completions API on all host interfaces. For an internet-facing host, follow the [remote access checklist](#security-notes) before starting.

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

If you use durable user memory, set a separate `MEMORY_KEY_SECRET` with the same generator. Keep a protected copy of your environment and keys for restores. The [environment template](.env.selfhost.example) lists additional providers and integration settings.

## 3. Bring up the stack

```bash
docker compose -f compose.selfhost.yaml --env-file .env.selfhost pull app validate-secrets subscriber-fanout
docker compose -f compose.selfhost.yaml --env-file .env.selfhost up -d
docker compose -f compose.selfhost.yaml --env-file .env.selfhost ps -a
curl -fsS http://localhost:3000/api/health
```

For bundled Ollama, use the profile command below in place of the `up -d` line. `validate-secrets` and `createbuckets` are initialization jobs that should exit with code 0. If the app is still starting, retry the health check or [read the logs](#troubleshooting). For an unavailable app image, see [source builds](#updates-and-source-builds).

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

For terminal use, see the [CLI self-host setup](BIKE4MIND_CLI.md#using-your-self-hosted-stack). The standalone [streaming completions API](docs-site/docs/api/completions/index.md) listens at `http://localhost:8788` in the base stack. If you remap `CHATCOMPLETION_HOST_PORT`, also set `CHAT_COMPLETION_PUBLIC_URL` to the new origin for CLI discovery.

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

- **Use an existing Ollama server.** Set `OLLAMA_BASE_URL` to its URL as seen by Docker. For Ollama on the Docker host, use `http://host.docker.internal:11434` and make sure Ollama listens on an address the containers can reach. Start without the `ollama` profile.
- **Use an NVIDIA GPU.** With the NVIDIA Container Toolkit configured, add `-f compose.ollama-gpu.yaml` after the base file. The [MoE override](compose.ollama-moe.yaml) is separate. Use `ollama ps` inside the container during inference to check CPU/GPU placement. Model weights and context both consume memory.

## Optional services

Add `--profile NAME` to the Compose start command for each bundled service you enable. Find the settings for each profile in the [environment template](.env.selfhost.example).

| Profile | What to configure |
| --- | --- |
| `search` | Set `SEARXNG_BASE_URL=http://searxng:8080` for SearXNG. Select SearXNG in the web-search provider setting if you also configured SerpAPI. |
| `imagegen` | Set `IMAGE_GEN_BASE_URL=http://imagegen:7860` and choose a checkpoint in `IMAGE_GEN_PULL_MODELS`. SD.Next supports local text-to-image. Image edits use a compatible cloud provider. For NVIDIA, add [the image GPU override](compose.imagegen-gpu.yaml). |
| `opensearch` | Follow the OpenSearch block in the env template for optional indexed Data Lake retrieval. MongoDB remains the source of truth. |
| `agent-executor` | Set `AGENT_EXECUTOR_SERVICE=http://agentexecutor:8080` and a generated `AGENT_EXECUTOR_INTERNAL_SECRET`. Use matching app and executor revisions. The worker and executor have separate roles. |
| `render` | Starts the Studio video export worker. Clear `RENDER_JOB_QUEUE` if you want requests to fail immediately while the worker is disabled. |

### Offline RAG

Pull `qwen3-embedding:0.6b` and enable **Enable Auto Chunk and Vector** and **Enable Data Lakes** in Admin Settings. In **Settings > AI**, confirm that **Default Embedding Model** points at the local embedder. Upload a file to a data lake, wait for it to be chunked and embedded, then test retrieval from chat. OpenAI and Voyage are also supported. Changing the default affects new vectors. Reprocess existing files to migrate them to the new embedding model.

### GitHub repository data lakes

Use a separate GitHub App with read-only Contents and Metadata access, installation-time user authorization, redirect on update, and push events. Set its first callback URL to `<APP_URL>/data-lakes/github/callback` and its webhook to `<APP_URL>/api/webhooks/github/lake`. Configure the `GITHUB_LAKE_APP_*` block in the env template, recreate the services, then enable **Enable Data Lakes** and **Data Lakes: GitHub repository source**. GitHub needs the webhook reachable over HTTPS for push and uninstall delivery. Manual re-sync is available, and scheduled reconciliation is opt-in.

### Status page

A public `/status` page, served by the app itself and readable without signing in (also in maintenance mode), is off by default. See [Status page](./docs/self-host/status-page.md) for the two admin settings, the `/api/status/*` files and what to monitor externally.

## Updates and source builds

If your MongoDB is still on 7.0 (installs from before the 8.0 pin), pin `MONGO_IMAGE` to 7.0 before this update and follow [Upgrading MongoDB](#upgrading-mongodb) afterwards. Back up first. Record the checkout revision and deployed image digests or immutable tags, then update the checkout and compare `.env.selfhost` with the new template. For the published-app path, pull the image and rebuild the source-built services from the matching checkout.

```bash
docker compose -f compose.selfhost.yaml --env-file .env.selfhost pull app validate-secrets subscriber-fanout
docker compose -f compose.selfhost.yaml --env-file .env.selfhost build ws chatcompletion worker minio createbuckets
docker compose -f compose.selfhost.yaml --env-file .env.selfhost up -d
```

Rebuild `agentexecutor` and `render-worker` too if you use those profiles. For a fully local app build, set `B4M_IMAGE=bike4mind-selfhost:local` in `.env.selfhost`, then run:

```bash
docker compose -f compose.selfhost.yaml --env-file .env.selfhost build
docker compose -f compose.selfhost.yaml --env-file .env.selfhost up -d
```

Keep your Compose project, override files, profiles, and env file consistent for all lifecycle commands. Use `up -d` after editing environment values so Compose can recreate the affected containers. For a rollback, restore the prior checkout and image references, then rebuild the matching supporting services. Check MongoDB and MinIO data compatibility before downgrading. See the [MinIO build notes](selfhost/minio/README.md) for storage image pins.

## Upgrading MongoDB

The bundled MongoDB is pinned to 8.0 (`mongo:8.0.38`); installs from earlier releases run 7.0. A MongoDB major upgrade rewrites on-disk data, moves one major at a time, and MongoDB Community does not support a binary downgrade, so the only way back is a backup taken before the upgrade. `scripts/selfhost_backup.py` guards each step; nothing upgrades automatically.

Before you start, check the host: MongoDB 8.0 recommends transparent huge pages enabled (the reverse of 7.0). Containers share the host's setting and kernel, so change it on the host. Hosts on Linux kernel 6.19 through 7.0.13 need MongoDB 8.0.37 or later, which the pinned 8.0.38 satisfies. See the MongoDB [production notes](https://www.mongodb.com/docs/manual/administration/production-notes/).

Add your usual override files and profiles to every command below.

1. **Stay on 7.0 while updating.** Add `MONGO_IMAGE=mongo:7.0.48@sha256:41e8195b2791692695e1dc9bd21cd51d0a3af05fff8ace9304a5c1acf94f1ae1` to `.env.selfhost`, then follow [Updates and source builds](#updates-and-source-builds).
2. **Stop writers and back up.** The backup is your rollback point, so stop the stack and start only the storage services before taking it; anything written after it would be lost on rollback.

   ```bash
   docker compose -f compose.selfhost.yaml --env-file .env.selfhost stop
   docker compose -f compose.selfhost.yaml --env-file .env.selfhost up -d --wait mongo minio
   python3 scripts/selfhost_backup.py -f compose.selfhost.yaml --env-file .env.selfhost \
     backup --dest /srv/backups/b4m-20260101T000000Z
   ```

   The manifest records the MongoDB version and `featureCompatibilityVersion`.
3. **Run the preflight.** It is read-only. It verifies the backup's checksums and object counts against your configuration, and fails unless the running server is 7.0 with `featureCompatibilityVersion` "7.0" and the backup was taken on a 7.0 server less than 24 hours ago (`--max-backup-age-hours` changes the limit). Pass the backup you just took: the manifest does not identify the project it came from.

   ```bash
   python3 scripts/selfhost_backup.py -f compose.selfhost.yaml --env-file .env.selfhost \
     upgrade-preflight --from /srv/backups/b4m-20260101T000000Z
   ```

4. **Swap the image.** Remove `MONGO_IMAGE` from `.env.selfhost`, start the new binary on the same volume, then the rest of the stack:

   ```bash
   docker compose -f compose.selfhost.yaml --env-file .env.selfhost up -d --wait mongo
   docker compose -f compose.selfhost.yaml --env-file .env.selfhost up -d
   ```

   Data stays at `featureCompatibilityVersion` "7.0", so 8.0 features that change the data format stay off. Sign in and check your data.
5. **Burn in.** Run on 8.0 for at least 24 hours; a few days of normal use is better. Until the next step, the backup from step 2 is your rollback.
6. **Raise `featureCompatibilityVersion`.** This is the point of no return: afterwards a 7.0 binary cannot start on this data. The command refuses until `mongod` has run for 24 hours (`--burn-in-hours`; the clock restarts with `mongod`), and asks for `--yes`:

   ```bash
   python3 scripts/selfhost_backup.py -f compose.selfhost.yaml --env-file .env.selfhost set-fcv --target 8.0 --yes
   ```

Take a new backup after the upgrade: the earlier one stays your 7.0 rollback point.

**Rolling back** means restoring the step 2 backup into a fresh 7.0 project. Data written since that backup is lost. Stop the upgraded project first (`stop` keeps its volumes, and frees the host ports the new project needs), and keep its volumes until the restored one checks out.

```bash
docker compose -f compose.selfhost.yaml --env-file .env.selfhost stop
MONGO_IMAGE=mongo:7.0.48@sha256:41e8195b2791692695e1dc9bd21cd51d0a3af05fff8ace9304a5c1acf94f1ae1 python3 scripts/selfhost_backup.py -f compose.selfhost.yaml --env-file .env.selfhost \
  -p b4m-rollback restore --from /srv/backups/b4m-20260101T000000Z
```

Then keep `MONGO_IMAGE` pinned to 7.0 in `.env.selfhost` and pass `-p b4m-rollback` to every later command, starting with `up -d`. `restore` refuses a backup from a newer MongoDB major than the target (for example an 8.0 backup into 7.0), since the older binary cannot read it. A 7.0 backup restores into 8.0 normally. Backups from before version tracking carry no version, are assumed to be 7.0, and restore with a warning.

## Backup and restore

With Python 3 and Docker Compose, back up the bundled MongoDB and MinIO from the repository root. Include your usual Compose overrides and profiles before `backup`.

```bash
python3 scripts/selfhost_backup.py -f compose.selfhost.yaml --env-file .env.selfhost \
  backup --dest /srv/backups/b4m-$(date -u +%Y%m%dT%H%M%SZ)
```

The backup contains a consistent MongoDB dump and a later copy of MinIO object bytes. Protect it as database contents and encrypt off-host copies. Store the original `.env.selfhost` and encryption keys separately. Queue state, model and index volumes, object tags, metadata, and versions are outside this backup. Use provider tooling for external MongoDB or S3. With authenticated MongoDB, this tool needs a whole-instance dump/restore account with the `root` role or equivalent permissions.

Restore into a fresh Compose project using the same override files and profiles in both commands. Use the original environment, keys, and bucket names. The target MongoDB replica set and authentication must match your configuration. For a restore alongside the original stack, use a separate checkout and `.env.selfhost` with distinct host ports and matching browser-facing URLs.

```bash
python3 scripts/selfhost_backup.py -f compose.selfhost.yaml --env-file .env.selfhost \
  -p b4m-restored restore --from /srv/backups/b4m-20260101T000000Z

docker compose -f compose.selfhost.yaml --env-file .env.selfhost -p b4m-restored up -d
```

Start the app after the restore succeeds. Sign in and open a restored notebook and file to check your backup. The [disposable restore drill](scripts/verify-compose-backup-restore.py) tests the tool itself. See [script options](scripts/selfhost_backup.py) for details.

### Queue storage and container replacement

`down` retains named volumes. Avoid `down -v` and volume pruning when keeping data. ElasticMQ persists queue state in `sqs-data`; run one broker per volume and keep one worker replica. If you still run an older in-memory broker, pause producers and drain pending work before replacing it. Persisted queue attributes can outlive edits to `elasticmq.conf`. The [queue durability drill](scripts/verify-compose-queue-durability.py) tests broker replacement with disposable data.

### Rotating the encryption key

Follow the [Compose key rotation procedure](docs/security/credential-storage.md#rotate-the-compose-encryption-key) before changing `SECRET_ENCRYPTION_KEY`. Keep the previous key until the re-encryption check passes and retain it for backups taken before the rotation. If your install previously stored plaintext credentials, use the [legacy backfill procedure](docs/security/credential-storage.md#backfill-plaintext-credentials-on-compose).

## Security notes

Before allowing remote traffic, bootstrap your admin account and review registration and invites. Authenticate MongoDB, replace the development MinIO credentials (update the matching `AWS_*` values), and use real SMTP. Keep backing ports private and put the app and realtime gateway behind HTTPS. For a custom proxy, forward the original `Host` and `X-Forwarded-Proto`, proxy WebSocket upgrades, and set `TRUSTED_PROXY_HOPS` to the number of trusted proxies that append to `X-Forwarded-For`. The app port must be reachable only through those proxies when header trust is enabled.

Run the [read-only production preflight](scripts/selfhost_production_preflight.py) with your hardened Compose files and profiles. Replace or remove the Mailpit service as well as configuring `MAIL_*`. With Caddy, include your hardening override last:

```bash
python3 scripts/selfhost_production_preflight.py -f compose.selfhost.yaml -f compose.caddy.yaml \
  -f compose.production.yaml \
  --env-file .env.selfhost --profile proxy
```

In this example, `compose.production.yaml` is your hardening override. From another machine, verify reachable ports, HTTPS, email sign-in, and a streaming chat.

### Browser downloads from a private object store

If a browser download links to `minio:9000`, set `S3_PRESIGN_ENDPOINT=http://localhost:9000` for local use (or use your remapped MinIO API port). Keep `AWS_ENDPOINT_URL_S3` on the internal backend. Remote browsers need a reachable HTTPS S3 API origin for the same buckets. Preserve the signed host, path, and query through any proxy and configure S3 CORS for the app origin.

## Share your instance with friends (secure internet exposure)

### Path A: Tailscale tailnet (recommended for friends)

Enable MagicDNS and HTTPS certificates for your tailnet. Set `TS_AUTHKEY` in `.env.selfhost`. The override binds the app to loopback. Before starting, bind the standalone WebSocket and completions ports (`3001` and `8788` by default) to loopback with a Compose override, or block direct traffic to them with firewall rules that cover Docker-published ports.

```bash
docker compose -f compose.selfhost.yaml -f compose.tailscale.yaml \
  --env-file .env.selfhost --profile tailnet up -d
```

Read the node's DNS name from the Tailscale admin console or the `tailscale` logs. Set `APP_URL=https://<node-name>` and `WEBSOCKET_URL=wss://<node-name>/ws`, then rerun the start command. Grant users access to that node.

The [Headscale override](compose.headscale.yaml) runs a separate control plane. A Headscale deployment needs its own working HTTPS route for the app.

### Path B: public domain with the bundled Caddy proxy

Point your DNS at the host, allow inbound TCP 80 and 443, and apply the [Caddy env settings](selfhost/env-additions.txt). Set `B4M_DOMAIN=chat.example.com`, `APP_URL=https://chat.example.com`, and `WEBSOCKET_URL=wss://chat.example.com/ws` using your hostname.

```bash
docker compose -f compose.selfhost.yaml -f compose.caddy.yaml \
  --env-file .env.selfhost --profile proxy up -d
```

Caddy terminates TLS, routes `/ws`, and binds the direct app, WebSocket, and completions ports to loopback. To expose the standalone completions and turns APIs for the CLI, enable the sample route in the [Caddyfile](selfhost/caddy/Caddyfile), set `CHAT_COMPLETION_PUBLIC_URL` to the HTTPS app origin, and run `up -d --no-deps --force-recreate app caddy` with the same Compose files and profiles.

## Troubleshooting

```bash
docker compose -f compose.selfhost.yaml --env-file .env.selfhost ps -a
docker compose -f compose.selfhost.yaml --env-file .env.selfhost logs --tail 100 validate-secrets createbuckets app chatcompletion worker ws
```

| Symptom | Check |
| --- | --- |
| Port already in use | Set the matching `*_HOST_PORT` in the env template. If the app or WebSocket port changes, update `APP_URL` or `WEBSOCKET_URL` too. Use an origin with scheme, host, and optional port for `APP_URL`. |
| Secret validation fails | Make sure the current encryption key is 64 hex characters. A missing validation script means the checkout and app image are out of sync. |
| Writes return 403 | Set `APP_URL` to the exact origin in your browser. With a proxy, use its HTTPS origin. |
| No sign-in email | Check Mailpit, or check your SMTP configuration and provider logs. Use the email-code flow for initial admin setup. |
| No models or no reply | Check provider credentials or `ollama list`. Select an available model explicitly. Check `chatcompletion` logs and `curl -fsS http://localhost:8788/health` for the default direct setup. |
| Replies appear only after refreshing | Check `WEBSOCKET_URL`, the proxy's `/ws` route, and the `ws` and `subscriber-fanout` logs. Rebuild `ws` with the app when you update. |
| Upload or import stalls | Check `createbuckets`, MinIO delivery logs, and the app and worker logs. Both the FabFile and history-import buckets need the put-event webhook. After correcting the buckets, rerun the initializer with `docker compose -f compose.selfhost.yaml --env-file .env.selfhost run --rm createbuckets`. The file chunk recovery scan covers FabFiles. For history and notebook imports, verify the job completes and the imported content appears. |

## What you get (and don't)

The open core includes chat, notebooks, artifacts, realtime updates, and background processing. Agent execution uses the optional executor. Hosted billing, entitlements, and premium features follow the [open/closed boundary](CONTRIBUTING.md#the-openclosed-boundary). Python artifacts fetch Pyodide from a CDN by default. Set `PYODIDE_BASE_URL` to a local mirror for offline use.

For Kubernetes, see the [evaluation chart](selfhost/kubernetes/README.md).

### Background capability inventory guard

For worker coverage, see the [worker registrations](apps/workers/src/selfhost/main.ts) and the [static inventory](packages/scripts/src/selfhostParityInventory.ts) and [policy](packages/scripts/src/selfhostParityPolicy.ts). If the [guard](packages/scripts/src/selfhostParityInventory.repo.test.ts) detects changed wiring, review the declaration, schedule and local registration before updating the policy. Verify the workflows you depend on against your deployment.

Ask questions in [GitHub Discussions](https://github.com/bike4mind/bike4mind/discussions).
