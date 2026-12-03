# Self-Host Quickstart

Run the open core of Bike4Mind on your own hardware - a laptop, a server, or your own cloud - with **no AWS account or hyperscaler required**. The app plus its dependencies (MongoDB, object storage, queues, and a local mail catcher) run as containers via Docker Compose.

**The standard path, at a glance** (each step is a section below):

1. Clone the repo and copy the env template.
2. Generate the six security secrets and set your LLM provider key(s).
3. `docker compose -f compose.selfhost.yaml --env-file .env.selfhost up -d`
4. Sign in at `http://localhost:3000` with a one-time code read from Mailpit at `http://localhost:8025`. The account whose email matches `B4M_BOOTSTRAP_ADMIN_EMAIL` becomes the admin (if it is unset, the first account to register with the emailed code does).
5. Create an API key in the app and make your first API call with `curl`.

## Prerequisites

- **Docker** and **Docker Compose** (Docker Desktop, or Docker Engine + the compose plugin).
- ~4 GB free RAM for the stack (more if you build the image yourself, see below).
- API keys for whichever LLM providers you want to use (Anthropic, OpenAI, Google Gemini, xAI, DeepSeek, Moonshot (Kimi), or a local Ollama endpoint).

You do **not** need Node, pnpm, or a local build - the app ships as a prebuilt image at `ghcr.io/bike4mind/bike4mind-selfhost` (multi-arch: amd64 + arm64), published by CI from `main`.

## 1. Get the compose files

Clone the repo (or copy `compose.selfhost.yaml`, `elasticmq.conf`, and `.env.selfhost.example` from it):

```bash
git clone https://github.com/bike4mind/bike4mind.git
cd bike4mind
```

## 2. Configure your environment

Copy the template and fill it in:

```bash
cp .env.selfhost.example .env.selfhost
```

**Generate the six security secrets** (each a fresh 32-byte hex string):

```bash
openssl rand -hex 32   # -> JWT_SECRET
openssl rand -hex 32   # -> SESSION_SECRET
openssl rand -hex 32   # -> SECRET_ENCRYPTION_KEY
openssl rand -hex 32   # -> CHAT_COMPLETION_INTERNAL_SECRET
openssl rand -hex 32   # -> INTERNAL_WS_SECRET
openssl rand -hex 32   # -> INTERNAL_S3_WEBHOOK_SECRET
```

Or replace every `change-me` value in one step:

```bash
for key in JWT_SECRET SESSION_SECRET SECRET_ENCRYPTION_KEY CHAT_COMPLETION_INTERNAL_SECRET INTERNAL_WS_SECRET INTERNAL_S3_WEBHOOK_SECRET; do
  sed -i.bak "s|^$key=change-me.*|$key=$(openssl rand -hex 32)|" .env.selfhost
done && rm -f .env.selfhost.bak
```

The app refuses to run with the template values: JWT signing and verification fail, the
ChatCompletion service exits at startup, and the internal websocket, upload webhook and quest
dispatch calls are rejected until each secret holds a generated value.

> **Upgrading an existing install: a valid `SECRET_ENCRYPTION_KEY` is now required.** A new `validate-secrets` service checks the key before the app, worker, ChatCompletion and the other services start. A Compose install that never set a key (the template value `change-me-openssl-rand-hex-32`) **will not start after this upgrade** until you either set a valid key or opt out. Update the image and your checkout together: an older pinned `B4M_IMAGE` does not contain the check and `validate-secrets` fails with "Cannot find module".
>
> - **Evaluation only:** set `B4M_ALLOW_PLAINTEXT_SECRETS=true` in `.env.selfhost` and leave the template `SECRET_ENCRYPTION_KEY` value in place (do not blank it: the services exit when the variable is empty). The stack starts keyless, stored secrets stay in plaintext, every process logs a warning at boot, and admin System Health shows a warning.
> - **Move to a key (recommended):**
>   1. Generate one: `openssl rand -hex 32`. Back it up somewhere other than this host; losing it makes everything encrypted under it unreadable.
>   2. Set it as `SECRET_ENCRYPTION_KEY` in `.env.selfhost`. The backfill below also needs a persistent `MEMORY_KEY_SECRET` (it wraps the per-user memory keys): if `.env.selfhost` has no non-empty value for it, generate one with `openssl rand -hex 32`, set it as `MEMORY_KEY_SECRET=...` (fill in an existing empty `MEMORY_KEY_SECRET=` line rather than adding a second one), and back it up next to the encryption key. Do not change it except by the rotation procedure in `docs/security/credential-storage.md`. Take a backup (see [Backup and restore](#backup-and-restore)), then recreate the services: `docker compose -f compose.selfhost.yaml --env-file .env.selfhost up -d`. If you normally start optional services with `--profile` flags (for example `agent-executor` or `render`) or `COMPOSE_PROFILES`, add the same ones here and in the restart below.
>   3. Encrypt the rows already stored in plaintext. Stop the writers (skip any that are not running):
>
>      ```bash
>      docker compose -f compose.selfhost.yaml --env-file .env.selfhost stop app worker chatcompletion ws agentexecutor render-worker subscriber-fanout
>      ```
>
>      Then, from the repo checkout (Node, then `pnpm install` and `pnpm core:build`, since the scripts import the built `@bike4mind/*` packages), export the values from `.env.selfhost` and run each command below. Use the same `MONGODB_URI` form as step 3 of [Rotating the encryption key](#rotating-the-encryption-key):
>
>      ```bash
>      export SECRET_ENCRYPTION_KEY="$(grep '^SECRET_ENCRYPTION_KEY=' .env.selfhost | cut -d= -f2-)"
>      export MEMORY_KEY_SECRET="$(grep '^MEMORY_KEY_SECRET=' .env.selfhost | cut -d= -f2-)"
>      export MONGODB_URI='mongodb://localhost:27017/bike4mind?replicaSet=rs0&directConnection=true'
>      pnpm --filter @bike4mind/scripts exec tsx --import ../../apps/client/server/chatCompletion/selfhostSstAlias.mjs migrate/protect-stored-credentials.ts --maintenance-window
>      pnpm --filter @bike4mind/scripts exec tsx --import ../../apps/client/server/chatCompletion/selfhostSstAlias.mjs migrate/encrypt-tokens-at-rest.ts
>      pnpm --filter @bike4mind/scripts exec tsx --import ../../apps/client/server/chatCompletion/selfhostSstAlias.mjs migrate/encrypt-admin-settings-and-apikeys.ts
>      ```
>
>      They cover, in order: API keys, security-question answers (hashed), per-user memory keys (wrapped under `MEMORY_KEY_SECRET`), MCP server secrets, Slack dev-workspace secrets, TOTP seeds and secret rotations; Atlassian, Google Drive, Slack user and blog tokens, webhook secrets and Slack bot tokens; sensitive admin settings and the remaining per-user provider API keys. Each command skips values that are already encrypted, so it is safe to repeat. Restart the stack afterwards with the `up -d` command from step 2 (with your `--profile` flags).
>
>      **Not covered:** sign-in provider tokens (`users.authProviders[]` and `users.oauthCredentials`). They are encrypted the next time each user signs in, and stay in plaintext until then.
>   4. `migrate:reencrypt-stored-secrets` (below) is **not** a substitute: it only moves existing ciphertext from one key to another and leaves plaintext rows as they are.
>
> `SECRET_ENCRYPTION_KEY_PREVIOUS` must be empty, `not-configured`, or 64 hex characters. Anything else also blocks startup, even with the opt-out.

> **Do not rotate `SECRET_ENCRYPTION_KEY` casually.** It encrypts other secrets stored in the database. If you must change it, follow [Rotating the encryption key](#rotating-the-encryption-key): set `SECRET_ENCRYPTION_KEY_PREVIOUS` to the old key so reads fall back to it and old ciphertext (admin settings, per-user API keys, OAuth tokens, social connections) stays readable, then re-encrypt the stored values. Dropping the previous key before that finishes makes anything still encrypted under it unrecoverable.

> **Rotating `JWT_SECRET`?** The rotation grace window (which briefly accepts tokens signed with the outgoing secret) stores that outgoing secret encrypted at rest, so it now depends on `SECRET_ENCRYPTION_KEY` being configured - and on `SECRET_ENCRYPTION_KEY_PREVIOUS` too if you are mid-way through an encryption-key rotation. With no encryption key set (only possible with `B4M_ALLOW_PLAINTEXT_SECRETS=true`) the outgoing secret is stored in plaintext (logged once) and the grace window still works; but if the encryption key is set at renew time and then changed without carrying the previous key, grace-window tokens fail to verify until they naturally expire.

> **Formatting:** compose reads `.env.selfhost` values verbatim - don't add comments on the same line as a value.

**Minimum required to boot:** the defaults in the template already point everything (MongoDB, MinIO object storage, ElasticMQ queues, Mailpit mail catcher) at the bundled services - you only need to set the six secrets above.

**Choose the admin account** - set `B4M_BOOTSTRAP_ADMIN_EMAIL` to the email address you will sign in with, before you start the stack for the first time. That account becomes the admin on first sign-in. Sign in with the emailed one-time code the first time, not OAuth (for example GitHub): the bootstrap applies only to the email-code sign-in. If you leave it unset, the first account to register with the emailed code becomes the admin. A self-host deploy mails the code even when the address's domain has no MX record (for example `admin@example.com` read from Mailpit); blocked and disposable domains are still refused.

```bash
B4M_BOOTSTRAP_ADMIN_EMAIL=you@example.com
```

> **Serving on anything other than `http://localhost:3000`?** Set `APP_URL` to the origin your browser actually hits - a remapped `APP_HOST_PORT`, a LAN hostname, a tailnet name, or the public `https` origin of a reverse proxy in front of the app. `APP_URL` is the CSRF origin allow-list, and it fails closed: every state-changing request (saving settings, generating an API key, uploading) returns a 403, with a different message per cause. Unset, it is `CSRF: APP_URL is not configured on this deployment.`; set to an origin you do not browse from, it is `Invalid request origin. CSRF protection triggered (expected <your APP_URL>).` Reads keep working either way, which makes both look like a permissions bug rather than a config one.

**LLM keys** - set the ones you'll use; blank disables that provider. Only models for providers with a key appear in the model picker. You can also add or override keys per-user later, in the app under Profile menu -> More -> API Keys.

```bash
ANTHROPIC_API_KEY=      # Claude
OPENAI_API_KEY=         # GPT
GEMINI_API_KEY=         # Google Gemini
XAI_API_KEY=            # Grok
DEEPSEEK_API_KEY=       # DeepSeek
TYPESAFE_API_KEY=       # TypeSafe Jev (Decisions API models)
SYSTEMONE_BASE_URL=     # optional: Jev-compatible server such as self-hosted Laya (default https://api.typesafe.ai); a malformed value logs an error and disables only the Jev models
MOONSHOT_API_KEY=       # Kimi
BFL_API_KEY=            # Black Forest Labs (FLUX image models)
# ...plus optional GitHub/Google OAuth, Stripe, Slack - see the template
```

Hosted (non-self-host) deployments set the TypeSafe key through the `typesafeApiKey` admin setting instead; `TYPESAFE_API_KEY` is read only when `B4M_SELF_HOST=true`.

**Organization feedback summaries** - set **Organization Feedback Summary Model** (`OrgFeedbackSummaryModel`) in Admin Settings to an available model for your configured provider. The default remains Claude 4.5 Haiku via Bedrock. To run without Bedrock, explicitly select another provider's model, for example Claude 4.5 Haiku with `ANTHROPIC_API_KEY` available to the worker. The job uses the system provider credentials, not the requesting user's key. An unavailable selected model fails the job instead of silently choosing another model. Completed-job replay delivers completion again without generating or uploading another summary. Generation is capped at 2,000 output tokens; provider retries can still add cost.

**No API keys? Run local models instead.** You can skip every provider key and run open-weight models (Qwen, Llama, etc.) locally via Ollama, with nothing leaving your machine. See [Local models with Ollama](#local-models-with-ollama-no-api-keys) below.

## 3. Bring up the stack

```bash
docker compose -f compose.selfhost.yaml --env-file .env.selfhost up -d
```

This pulls the app image, builds MinIO and its `mc` client from pinned upstream source, and starts the app alongside MongoDB, MinIO, ElasticMQ, and Mailpit. The first object-storage build needs network access to public GitHub source, Go modules, Docker Hub base images, and Debian packages; no MinIO registry credentials are required. Allow several minutes for the first build. Later starts reuse the local images. When it's healthy, open:

```
http://localhost:3000
```

**Building from source**: if the `docker pull` step fails with `unauthorized` or `manifest unknown` (the CI-published image is not available to your account, or hasn't been published yet), build the image locally instead:

```bash
docker compose -f compose.selfhost.yaml --env-file .env.selfhost build
```

Compose tags the build with the same name the stack expects, so the subsequent `up` uses your local image and won't try to pull. The Next.js monorepo build needs ~12-16 GB of memory available to Docker (Docker Desktop: Settings > Resources; on Linux this is just host RAM). A from-source build takes several minutes and produces a ~1 GB image.

### Rebuild after local code changes

Working from a checkout and want to run your own edits (or a freshly pulled `main`) instead of the published image? Build from your working tree and recreate the app in one step:

```bash
docker compose -f compose.selfhost.yaml --env-file .env.selfhost --profile ollama up -d --build
```

`--build` rebuilds the services that build from source - `app`, the `ws` gateway, `chatcompletion`, `worker`, MinIO, and its `mc` client - before starting; the pure-image backing services (Mongo, ElasticMQ, etc.) just restart. Drop `--profile ollama` if you are not running local models, and keep any `-f compose.ollama-*.yaml` overrides you normally pass (see [Local models with Ollama](#local-models-with-ollama-no-api-keys)). Thanks to the pnpm store cache mount and Docker layer caching, a warm rebuild (only app source changed, deps unchanged) takes about 1-2 minutes; a cold first build takes several.

> **Upgrading: rebuild the `ws` gateway in lockstep with the app.** The `ws` gateway is built from source (there is no published image for it), while the app is pulled by default. The browser and the gateway share a connection contract (the browser sends its realtime credential as a `?ticket=` query the gateway must forward), so a version skew between them breaks realtime for every browser silently - the socket is simply rejected. A pull-only upgrade (`docker compose ... pull && ... up -d`) refreshes the published `app` image but leaves the already-built `ws` container at its old version. When you move to a new version, `git pull` your checkout and bring the stack up with `--build` (which rebuilds `ws` too), or rebuild the gateway explicitly with `docker compose -f compose.selfhost.yaml build ws`. The gateway serves its management API on a separate internal port (`ws:3002`), so "connection refused" to `ws:3002` in the app, worker or fanout logs means the `ws` gateway was not rebuilt.

Confirm it came up, then follow the logs:

```bash
docker compose -f compose.selfhost.yaml ps                      # services Up / healthy
curl -s -o /dev/null -w '%{http_code}\n' localhost:3000         # expect 200
docker compose -f compose.selfhost.yaml logs -f app             # follow app logs (Ctrl-C to stop)
```

### Object-storage builds, updates, and rollback

MinIO and `mc` use the unmodified upstream releases and verified source commits listed in [selfhost/minio/README.md](selfhost/minio/README.md). Their Go toolchains and Debian bases are pinned by digest for both amd64 and arm64. Debian package downloads are not frozen, so these are repeatable source builds, not a promise of byte-identical images.

To build just object storage before the first start:

```bash
docker compose -f compose.selfhost.yaml --env-file .env.selfhost build minio createbuckets
docker compose -f compose.selfhost.yaml --env-file .env.selfhost up -d minio createbuckets
```

For updates, record the current checkout commit with `git rev-parse HEAD`, take a [backup](#backup-and-restore), update the checkout, and repeat those commands. The bucket initializer runs again and preserves existing buckets and objects. A new source pin takes effect only after rebuilding and recreating the services. Upstream MinIO and `mc` are archived and these pins are their final releases, so expect no further upstream pin bumps.

To roll back the container code, restore the previous checkout commit and repeat the same build and start commands. Keep the data volume. Before downgrading across MinIO versions, check upstream storage-format compatibility; restoring the corresponding backup may be necessary. Do not use `docker compose down -v` for an update or rollback.

### Frontend dev mode (host `next dev`)

Want hot reload on the Next app while the backing services keep running in compose? Run the app on your host with `next dev` and point it at the compose services over their published `localhost` ports. Two things need attention here - letting the host app reach Mailpit for sign-in, and how uploads get chunked - both covered below.

**First, let the host app reach Mailpit for sign-in.** Sign-in emails a one-time code, and the app sends it over SMTP to `MAIL_HOST:MAIL_PORT`. In compose that host is the internal `mail` service and only Mailpit's web UI port (8025) is published, so a host-run app can't reach its SMTP port (1025) and no code is sent. Publish it with a small compose override (`compose.hostdev.yaml`):

```yaml
services:
  mail:
    ports:
      - '127.0.0.1:1025:1025'
```

Bring the stack up with the override, then stop the compose `app` - it binds host port 3000, which `next dev` wants. Keep the `worker` running: it ingests uploads (queue consumers plus the safety-net scan), so chunking still happens even though the app now runs on your host.

```bash
docker compose -f compose.selfhost.yaml -f compose.hostdev.yaml --env-file .env.selfhost up -d
docker compose -f compose.selfhost.yaml --env-file .env.selfhost stop app
```

`next dev` reads `apps/client/.env.local` (gitignored), so create that file from your `.env.selfhost`, rewriting each compose service hostname to `localhost` and its published port:

```bash
B4M_SELF_HOST=true
# directConnection avoids replica-set discovery, which would advertise the internal `mongo` host
MONGODB_URI=mongodb://localhost:27017/bike4mind?replicaSet=rs0&directConnection=true
AWS_ENDPOINT_URL_S3=http://localhost:9000       # was http://minio:9000
AWS_ENDPOINT_URL_SQS=http://localhost:9324      # was http://sqs:9324
MAIL_HOST=localhost                             # was mail (so sign-in codes reach Mailpit)
# every *_QUEUE url: swap the `sqs` host for `localhost`, keep the path
FAB_FILE_CHUNK_QUEUE=http://localhost:9324/000000000000/fabFileChunkQueue
# ...the other *_QUEUE vars the same way
# copy the rest verbatim from .env.selfhost: the six secrets, AWS creds, bucket names, LLM keys
```

Then start the app from the repo root:

```bash
pnpm --filter client dev      # http://localhost:3000
```

Open http://localhost:3000 and sign in - the code lands in Mailpit at http://localhost:8025 (see [4. Sign in](#4-sign-in)).

> **Match your published ports.** The values above use the compose defaults. If you set `MONGO_HOST_PORT` / `MINIO_HOST_PORT` / `SQS_HOST_PORT` in `.env.selfhost` (for example to dodge a port already in use on your host), use those host ports here instead.

**Chunking in this mode.** MinIO's ObjectCreated webhook is wired to the compose `app` (`http://app:3000/...`), which your host `next dev` is not - so that notification dead-ends and never enqueues chunking. You do not have to fix this: the host upload route marks each file complete on its own, and the `worker`'s safety-net scan re-enqueues any complete-but-unchunked file once it is a couple of minutes old, so uploads still chunk (and become searchable) within a few minutes. To make chunking fire instantly instead, re-point the webhook at your host by adding MinIO to the same `compose.hostdev.yaml` override - set `MINIO_NOTIFY_WEBHOOK_ENDPOINT_primary` to `http://host.docker.internal:3000/api/internal/s3/object-created`, then recreate MinIO with `docker compose -f compose.selfhost.yaml -f compose.hostdev.yaml --env-file .env.selfhost up -d minio`. On Linux, also add `extra_hosts: ["host.docker.internal:host-gateway"]` to the `minio` service.

## 4. Sign in

Bike4Mind signs you in with a one-time code sent by email. In the self-host stack, all outgoing mail is caught by the bundled **Mailpit** - nothing leaves your machine:

1. Open `http://localhost:3000`, enter your email address, and request a code.
2. Open Mailpit at **`http://localhost:8025`** and read the code from the sign-in email.
3. Enter the code and pick a username.

**On a fresh install, the account whose email matches `B4M_BOOTSTRAP_ADMIN_EMAIL` becomes the admin** (no invite code needed). Set it before the first start. If it is unset, the first account to register with the emailed code becomes the admin instead. After that, invite-only registration applies - as admin you can issue invites or enable open registration in the admin settings.

For production use, point the `MAIL_*` variables at a real SMTP provider instead of Mailpit. Self-host skips the hosted check that refuses a sign-in code for a domain with no MX record, so with a real provider a code sent to such an address is accepted at sign-in and then bounces at the relay.

## 5. Make your first API call

Everything you can do in the UI is also available over the HTTP API, authenticated with a scoped API key.

1. **Create an API key**: in the app, open **Profile menu -> More -> API Keys** and create a key with the `ai:chat` scope. The key (starting `b4m_`) is shown once - copy it.

2. **Send a chat message**:

```bash
curl -X POST http://localhost:3000/api/chat \
  -H "x-api-key: $B4M_API_KEY" \
  -H "content-type: application/json" \
  -d '{"message": "Say hello in five words.", "wait": true}'
```

`wait: true` processes the message synchronously and returns the reply in the response; omit it to get a `sessionId`/`questId` back immediately and let processing continue in the background. The model defaults to the admin `DefaultAPIModel` setting; pass `"model": "..."` to pick any model from `/api/models` (only providers you configured a key for are available).

The same header works as `Authorization: ApiKey <key>`. Keys, scopes, and rate limits are managed per-user in Profile menu -> More -> API Keys.

### Structured tool output (`toolPayloads`)

The reply fields (`response`/`responses` synchronously, `reply`/`replies` when polling) carry the model's prose. A tool that produced machine-readable state - not just something to read - also reports it verbatim under **`toolPayloads`**, so a script can act on a turn without re-parsing English:

```json
{
  "response": "Scheduled 3 jobs across 2 machines.",
  "toolPayloads": [{ "type": "populateProblem", "payload": { "name": "shop", "jobs": [], "machines": [] } }]
}
```

- Present on both read paths: the `wait: true` response above, and `GET /api/v1/quests/{id}` when polling (which is also how you read an agent run's structured output).
- Always an array, `[]` when the turn fired no such tool. No opt-in flag.
- `type` tells you how to read `payload`; treat an unfamiliar `type` as "newer server than my client" and skip that entry.
- Entries are in emission order, which matters for a multi-step turn.
- Additive only - the prose reply is byte-for-byte what it was before, so nothing that reads `response` today needs to change.

If `toolPayloads` is empty on a turn you expected structure from, the tool most likely never ran. `promptMeta.functionCalls[].name` on the polled quest lists the calls the turn actually made; the `tools` field on the `/api/chat` response only reports what was _offered_ to the model, which is not the same thing.

## Streaming completions API (`/api/ai/v1/completions`)

`POST /api/chat` (above) is the high-level chat API. For a low-level streaming completion - one request in, a token-by-token Server-Sent Events (SSE) stream out - call `/api/ai/v1/completions`. This is the endpoint the CLI uses under the hood, and the one to target from a custom client or agent loop.

On self-host it is served by the **`chatcompletion` container**, not the `app` container: reach it at `http://localhost:8788` by default (override the host port with `CHATCOMPLETION_HOST_PORT`, and advertise the external origin via `CHAT_COMPLETION_PUBLIC_URL`).

**Request** - OpenAI-shaped JSON:

- `model` (**required**) - a model id from `GET /api/models`. Unlike `/api/chat`, this endpoint has **no server-side default**; omit it and the request is rejected.
- `messages` (**required**) - `[{ "role": "user" | "assistant" | "system", "content": "..." }]`. `content` is a string or an array of content parts.
- Optional: `temperature`, `max_tokens`, `tools`, `response_format`, `stream`. `tools` is **not** OpenAI-shaped - each entry is `{ toolSchema: { name, description, parameters } }` (see `CompletionToolSchema` in `b4m-core/common/src/schemas/cliCompletions.ts`), not `{ type: "function", function: {...} }`.

Authenticate with any one of: `x-api-key: b4m_...`, `Authorization: ApiKey b4m_...`, or `Authorization: Bearer <JWT>`.

**Response** - a **custom SSE contract, not OpenAI's**: there is no `choices[].delta`. Each frame is either an SSE comment (a line starting with `:`) or a `data:` line carrying one JSON object, and every frame ends with a blank line (`\n\n`). The stream opens and closes in the order below, but the middle is a stream: `content` and `tool_use` frames interleave one per chunk (a tool-calling turn emits `tool_use` frames among the `content` ones), and keep-alive comments keep recurring (about every 10s) throughout:

1. `: keep-alive` - an SSE comment sent once the provider call begins and then roughly every 10s so an intermediary does not drop an idle stream. EventSource ignores comment lines; a raw reader should skip any line starting with `:`.
2. `data: {"type":"meta","requestId":"..."}` - always the first JSON event; use `requestId` to correlate with server logs.
3. `data: {"type":"content","text":"...","usage":{...}}` - zero or more content chunks. `text` is the incremental output; `usage`, when present, carries `inputTokens`/`outputTokens` (and Anthropic cache-token deltas).
4. `data: {"type":"tool_use","text":"...","tools":[...]}` - sent instead of `content` for a chunk in which the model invoked a tool.
5. `data: {"type":"error","message":"...","requestId":"..."}` - on a failure after the stream has started; the stream then ends. A failure before the stream starts (invalid body, auth, rate limit, billing) is a JSON error response with a real HTTP status instead, so check the status before reading the stream.
6. `data: [DONE]` - terminal sentinel on success.

**Example** - a local Ollama model (`-N` disables curl buffering so the stream prints live):

```bash
curl -N -X POST http://localhost:8788/api/ai/v1/completions \
  -H "x-api-key: $B4M_API_KEY" \
  -H "content-type: application/json" \
  -d '{
    "model": "qwen3.5:2b-q4_K_M",
    "messages": [{ "role": "user", "content": "Say hello in five words." }]
  }'
```

Sample transcript:

```
: keep-alive

data: {"type":"meta","requestId":"1a2b3c4d"}

data: {"type":"content","text":"Hello"}

data: {"type":"content","text":" there, good"}

data: {"type":"content","text":" to meet you","usage":{"inputTokens":13,"outputTokens":5}}

data: [DONE]
```

## Drive it with the CLI (`b4m`)

Prefer the terminal? The [Bike4Mind CLI](./BIKE4MIND_CLI.md) talks to your self-hosted stack directly - the OAuth device-flow and chat APIs ship in the open core, so no hosted account or credits are involved.

```bash
npm install -g @bike4mind/cli        # requires Node.js 24+
b4m --api-url http://localhost:3000  # point it at your stack (use your APP_HOST_PORT if remapped)
b4m                                  # start, then /login - read the sign-in code from Mailpit at :8025
```

Auth is cached per environment, so you can keep a separate hosted login and switch with `--prod` / `--api-url`. Full guide (hosted **and** self-host, switching, troubleshooting): [**BIKE4MIND_CLI.md**](./BIKE4MIND_CLI.md).

Want other MCP clients (Claude Desktop, editors) to drive your stack? Run `b4m mcp serve` to expose it as an MCP server - see [Serve Bike4Mind as an MCP server](./BIKE4MIND_CLI.md#serve-bike4mind-as-an-mcp-server-b4m-mcp-serve).

## Local models with Ollama (no API keys)

Run open-weight models (Qwen, Llama, etc.) on your own hardware with **no provider API keys** and, once a model is pulled, **no internet**, using the stack's optional `ollama` service. Local models appear in the model picker under a **Local / Self-Hosted** section and work in chat like any other model.

### Start here: check your RAM

The template's default model needs **24 GB of system RAM**. Check what you have before the first `up` - if it is less, change one line in `.env.selfhost`, or the puller downloads ~17 GB of a model your machine cannot run well.

```bash
free -g | awk '/^Mem:/ {print $2, "GB RAM"}'                  # Linux
sysctl -n hw.memsize | awk '{print $1/1073741824, "GB RAM"}'  # macOS
```

**On Docker Desktop, match the row against the memory ALLOCATED TO DOCKER (Settings > Resources), not host RAM.** The VM defaults to a fraction of host RAM (commonly 8 GB) regardless of how much the host has, so a host with 24 GB does not mean the container gets 24 GB. Picking the "24 GB" row without raising the Docker VM allocation first makes chat silently fall back to the embedding model with a "Fallback Model Used" badge (the chat model failed to load, so the picker served the only other one available). Not an issue on Linux, where the daemon runs directly on the host.

| System RAM                   | Set `OLLAMA_PULL_MODELS` to                               | Download | MoE override |
| ---------------------------- | --------------------------------------------------------- | -------: | ------------ |
| **32 GB or more**            | `qwen3.6:35b-a3b-q4_K_M qwen3-embedding:0.6b`             |   ~25 GB | required     |
| **24 GB** - template default | `gemma4:26b-a4b-it-q4_K_M qwen3-embedding:0.6b`           |   ~18 GB | required     |
| **16 GB**                    | `gpt-oss:20b qwen3-embedding:0.6b`                        |   ~15 GB | required     |
| **8 GB**                     | `qwen3.5:2b-q4_K_M qwen2.5-coder:3b qwen3-embedding:0.6b` |    ~5 GB | not used     |
| **4 GB**                     | `qwen3.5:0.8b qwen3-embedding:0.6b`                       |    ~2 GB | not used     |

The first three rows are one sparse MoE model that handles chat, tools, artifacts, vision, and RAG on its own. The bottom two rows are small dense models: the 8 GB pair needs switching per task because a 2-4B model cannot finish an HTML artifact, and 4 GB is chat only. [Choosing a model](#choosing-a-model) has the full menu and the measured numbers behind these picks.

**A GPU is optional at every row.** With no GPU everything still runs on CPU, just slower. With one, the expert-offload override is what makes it count: on the reference box it is worth about +57% generation and cuts resident memory from 17 GB to 2.5 GB (see [MoE expert offload](#moe-expert-offload)). VRAM is not what gates the model choice here - the MoE experts live in system RAM, so a 26B model and a 2B model both need about 3 GB of VRAM.

### Enable it

1. In `.env.selfhost`, uncomment `OLLAMA_BASE_URL` and set `OLLAMA_PULL_MODELS` to your row above:

   ```bash
   OLLAMA_BASE_URL=http://ollama:11434
   OLLAMA_PULL_MODELS=gemma4:26b-a4b-it-q4_K_M qwen3-embedding:0.6b
   ```

2. Bring the stack up with the `ollama` profile (this also downloads the models on first run). This is the full command for the default - an NVIDIA GPU running the MoE model:

   ```bash
   docker compose -f compose.selfhost.yaml -f compose.ollama-gpu.yaml \
     -f compose.ollama-moe.yaml --env-file .env.selfhost --profile ollama up -d
   ```

   Adjust the override files for your setup:

   | Your setup                           | Change                            |
   | ------------------------------------ | --------------------------------- |
   | No NVIDIA GPU                        | drop `-f compose.ollama-gpu.yaml` |
   | A dense model (the 8 GB or 4 GB row) | drop `-f compose.ollama-moe.yaml` |

   The GPU override needs the [NVIDIA Container Toolkit](#gpu-acceleration-nvidia) installed first. The MoE override is what makes the large models fit - see [MoE expert offload](#moe-expert-offload). Pass the same `-f` set every time you bring the stack up: compose only applies overrides you name, so dropping one on a later `up` silently reconfigures the `ollama` service.

That's it - open the model picker and select your model under **Local / Self-Hosted**. No keys, no admin settings to flip.

### Choosing a model

The rows in [Start here](#start-here-check-your-ram) are the recommended pick per RAM tier; this is the full menu behind them. `VRAM` is what the model needs on the GPU with expert offload enabled; the experts sit in RAM, which is why the download is large and the VRAM figure is not. **Size the machine by the RAM column.** Throughput is measured on the reference box for this document - a 6P+8E laptop CPU, 32 GB of DDR5, and a 4 GB laptop GPU - at Q4_K_M with one model loaded and warm; faster hardware scales up. `prefill` is prompt processing - the wait before the first token on a tool or RAG turn.

Two things about the prefill column, because a single number for it is misleading. It rises with prompt length, so it is quoted here at the ~9K-token prompt an agent turn actually carries; see [Prefill and the prefix cache](#prefill-and-the-prefix-cache) for the curve. And it is bounded by the batch size Ollama pins on its llama.cpp runner, which is not adjustable through Ollama - the same section covers what that costs.

| Model tag                                              | Download |    VRAM |    RAM |  gen | prefill | Notes                           |
| ------------------------------------------------------ | -------: | ------: | -----: | ---: | ------: | ------------------------------- |
| **MoE - one model for everything**                     |          |         |        |      |         |
| `gpt-oss:20b`                                          |   ~14 GB | ~3.3 GB | ~16 GB |    - |       - | 21B total / 3.6B active         |
| `gemma4:26b-a4b-it-q4_K_M`                             |   ~17 GB | ~3.4 GB | ~24 GB | 22/s |    53/s | 26B/4B; **default**; multimodal |
| `qwen3.6:35b-a3b-q4_K_M`                               |   ~24 GB | ~2.9 GB | ~32 GB | 28/s |    39/s | 35B/3B; strongest coder         |
| **Small dense - needs a separate coder for artifacts** |          |         |        |      |         |
| `qwen3.5:0.8b`                                         |  ~1.0 GB |   ~2 GB |  ~4 GB |    - |       - | Tiny; multimodal                |
| `qwen3.5:2b-q4_K_M`                                    |  ~1.9 GB | ~3.0 GB |  ~8 GB | 85/s |  3240/s | Fastest; general/vision/tools   |
| `qwen3.5:4b`                                           |  ~3.4 GB |   ~6 GB |  ~8 GB |    - |       - | Spills to CPU under 6 GB VRAM   |
| `qwen2.5-coder:3b`                                     |  ~1.9 GB | ~3.1 GB |  ~8 GB | 73/s |  2309/s | Coding-tuned; artifacts         |

The MoE rows and `qwen3.5:2b-q4_K_M` were re-measured on the reference box. `qwen2.5-coder:3b` carries an earlier figure. `gpt-oss:20b` is blank because it could not be re-measured, not because it is slow.

Note the shape of those numbers: a 26B MoE generates at about a quarter the speed of a 2B dense model while fitting in the same VRAM. That trade is usually worth it, because the small dense models cannot finish an HTML artifact at all.

Prefill also decides which MoE to pick, and it does not rank them the way generation does:

| Prompt size       | ~900 tok | ~3.5K tok | ~9K tok |  gen |
| ----------------- | -------: | --------: | ------: | ---: |
| `gemma4:26b-a4b`  |     36/s |      44/s |    53/s | 22/s |
| `qwen3.6:35b-a3b` |     30/s |      35/s |    39/s | 28/s |

On a ~10K-token tool or RAG turn that is about 190s to first token for the 26B against 256s for the 35B. The 26B generates slower and still finishes the turn about a minute sooner, because prefill dominates a turn of that shape. Choosing a local model for tool or RAG work by generation speed alone can get you the slower one.

`gemma4:26b-a4b` is the default because it is the broadest fit: it writes complete, working single-purpose HTML artifacts (which the 2-4B dense models do not), answers knowledge-base queries with correct citations, calls tools natively, and reads images - from a single model on an entry-level GPU. `qwen3.6:35b-a3b` is the better coder but wants 32 GB of RAM, so it is the step up rather than the default.

Set one or more (space-separated) in `OLLAMA_PULL_MODELS`. Re-running `up` pulls any new ones and skips already-present models. To pull one ad hoc without editing the env: `docker compose -f compose.selfhost.yaml exec ollama ollama pull gpt-oss:20b`.

> **Not every MoE model offloads.** The override works by matching a model's expert tensors by name, and that match is not guaranteed. When it misses, llama.cpp tries to put the whole model on the GPU and fails outright on `cudaMalloc` rather than degrading. Verify any tag not listed above: pull it, send one request, and check `ollama ps` reports `100% GPU` with a `SIZE` of a few GB rather than the full model size.

#### What to expect from a local model

Calibrate expectations on artifact complexity. A self-contained widget - a calculator, a form, a single chart - comes out working. A dashboard combining four interacting features will render and partly work, but expect a dead click handler or a CSS layout bug. Local models at this size are not one-shotting large UIs. Generation time scales with output: a widget is about a minute, a few-hundred-line dashboard is several.

They do iterate, but they need precise direction. Reporting a symptom ("the chart is blank, the sort does nothing") is usually not enough - the model rewrites the whole file, misses the fix, and can introduce a fresh defect. Naming the actual cause ("each column div is 21px tall so the bar's percentage height collapses to 2px - give the column `height: 100%`"; "the `th` elements have no click listener attached") gets all of it fixed in one pass. Budget a full regeneration per follow-up: these models replace the artifact rather than patch it, so each round costs the same as the original generation.

### MoE expert offload

`compose.ollama-moe.yaml` (added as an extra `-f`, see [Enable it](#enable-it)) sets `LLAMA_ARG_N_CPU_MOE`, which keeps the expert weights in system RAM and leaves only the attention layers and KV cache on the GPU. For a 26B MoE that is roughly 16 GB of experts in RAM against 1.6 GB of weights in VRAM - which is why every MoE row in the tables above needs about the same VRAM as a 2B dense model.

Ollama will run these models without the override - it spills to CPU on its own - but slower and far larger. Measured on the reference box with the same prompt and context:

|              | Placement                          | Resident |  gen | prefill |
| ------------ | ---------------------------------- | -------: | ---: | ------: |
| Override off | 0/31 layers on GPU, 96%/4% CPU/GPU |    17 GB | 14/s | 21-37/s |
| Override on  | 31/31 layers on GPU, 100% GPU      |   2.5 GB | 22/s | 29-51/s |

Generation is the clear win at +57%. The prefill ranges overlap, so treat prefill as unchanged rather than improved. The reason to keep the override on is the footprint: 17 GB resident against 2.5 GB is what decides whether the model fits on the box at all. Without it the model runs, it just runs as a CPU model with a GPU attached.

The flag is inert for dense models, so it is safe to leave enabled for a mixed model set. Do not also pin `LLAMA_ARG_N_GPU_LAYERS`: that defeats llama.cpp's automatic layer placement and hard-OOMs any dense model too large for the card instead of letting it spill.

#### Prefill and the prefix cache

On an entry-level card with the experts in RAM, prompt processing is what you wait on, not token generation. A ~10K-token turn carrying tool schemas and retrieved chunks costs roughly three minutes before the first token on the default model. Two things follow.

**Keep the prefix stable.** llama.cpp reuses a cached prefix when the next request begins with the same tokens, and on the reference box that is worth about 200x: 53/s cold against 10187/s on a repeated prefix for the 26B, 12793/s for the 35B. So keep the system prompt and the tool set identical between turns, in the same order, and let retrieved context land after the stable part rather than being spliced into it. Changing the tool list mid-conversation pays the full prefill again.

**Batch size is fixed at Ollama's default.** Ollama writes `-b 512 -ub 512` on its llama.cpp runner command line, and llama.cpp lets command-line arguments win over environment variables, so `LLAMA_ARG_BATCH` and `LLAMA_ARG_UBATCH` have no effect here. That ceiling is real: measured against `llama-server` directly on the same model, raising `-ub` from 512 to 1024 gained 50-90% prefill for about 17% of generation speed. If prefill is your bottleneck and you are willing to run `llama-server` yourself, that is the lever, with three caveats. Ollama's model blobs do not load in upstream llama.cpp, so it means re-downloading the weights as a standard GGUF. The compute buffer scales with `-ub`, so on a 4 GB card `-ub 1024` only fits if you give back context or quantize the KV cache, and `-ub 2048` does not fit at all. And setting the expert-offload flag disables llama.cpp's own memory auto-fit, so every combination has to be found by hand.

None of this changes the recommended setup. It is why the prefill figures here are what they are, and why the first turn in a session is the slow one.

**Context window.** Requests are sized from the model's own reported context length, capped by `OLLAMA_MAX_NUM_CTX` (default 32768). The cap exists because KV cache is not free: a model advertising a 262K window would try to allocate far more memory than a typical box has, and nothing else clamps it. Budget this rather than maximising it - usable input is `OLLAMA_MAX_NUM_CTX - 8192 (reserved for the reply) - 1000 (safety buffer)`. A tool-enabled RAG turn spends roughly 2.2K tokens on the system prompt and 2.6K on tool schemas before any of your content, so 16384 leaves only about 2.4K for retrieved chunks and overflows; 32768 is the smallest value that comfortably fits tools plus RAG.

| VRAM   | Model class | Suggested | Usable input |
| ------ | ----------- | --------: | -----------: |
| 4 GB   | MoE 20-35B  |     32768 |       ~23.5K |
| 4 GB   | dense 2-4B  |     16384 |        ~7.2K |
| 8 GB   | MoE 20-35B  |     65536 |         ~56K |
| 12 GB+ | MoE 20-35B  |    131072 |        ~122K |

KV cache is what grows with this number, and MoE models are cheap here: at 32768 the default holds under 1 GB of KV. Do not assume KV scales linearly - `gemma4` uses sliding-window attention on most of its layers, so much of its cache is a fixed size. If you run out of VRAM, halve the KV cost with `OLLAMA_KV_CACHE_TYPE=q8_0` before lowering the context. Lower the cap if you are tight on VRAM/RAM (`OLLAMA_MAX_NUM_CTX=8192`), raise it if you have headroom and want longer conversations. Do not go below 8192: Ollama's own 4096 default is small enough to truncate the tool definitions out of a request and make a tool-capable model report it has no tools. Confirm what a loaded model actually got with `docker compose -f compose.selfhost.yaml exec ollama ollama ps` - the CONTEXT column shows the allocated window.

### GPU acceleration (NVIDIA)

The bundled `ollama` service runs on CPU by default so it works on any host. To use an NVIDIA GPU, install the [NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html) so Docker can pass the GPU into containers, then add the GPU override file.

Install the toolkit (Debian/Ubuntu; needs sudo and internet). This adds NVIDIA's apt repo first, which is why a plain `apt-get install nvidia-container-toolkit` fails with "Unable to locate package" on a machine that hasn't set it up:

```bash
curl -fsSL https://nvidia.github.io/libnvidia-container/gpgkey \
  | sudo gpg --dearmor -o /usr/share/keyrings/nvidia-container-toolkit-keyring.gpg
curl -s -L https://nvidia.github.io/libnvidia-container/stable/deb/nvidia-container-toolkit.list \
  | sed 's#deb https://#deb [signed-by=/usr/share/keyrings/nvidia-container-toolkit-keyring.gpg] https://#g' \
  | sudo tee /etc/apt/sources.list.d/nvidia-container-toolkit.list
sudo apt-get update
sudo apt-get install -y nvidia-container-toolkit
sudo nvidia-ctk runtime configure --runtime=docker
sudo systemctl restart docker
```

Verify Docker can see the GPU:

```bash
docker info | grep -i Runtimes                    # should list "nvidia"
docker run --rm --gpus all ubuntu nvidia-smi -L   # should print your GPU
```

With the toolkit in place, `-f compose.ollama-gpu.yaml` in the [Enable it](#enable-it) command is all that is needed. The GPU needs enough free VRAM for your chosen model (see the table above). Ollama offloads as many layers as fit and runs the rest on CPU; with MoE expert offload the experts stay in system RAM by design, so only the attention layers and KV cache compete for VRAM.

### Using an Ollama you already run

Already run Ollama on the host (e.g. a native GPU install)? Skip the `ollama` profile entirely and point the app at it:

```bash
OLLAMA_BASE_URL=http://host.docker.internal:11434
```

## Local web search (no SerpAPI key)

The `web_search` tool (and `deep_research`) can run against a self-hosted [SearXNG](https://docs.searxng.org/) metasearch engine instead of the paid SerpAPI, so search works with **no external search key**. The stack bundles an optional `searxng` service.

1. In `.env.selfhost`, uncomment `SEARXNG_BASE_URL`:

   ```bash
   SEARXNG_BASE_URL=http://searxng:8080
   ```

2. Bring the stack up with the `search` profile:

   ```bash
   docker compose -f compose.selfhost.yaml --env-file .env.selfhost --profile search up -d
   ```

Enable the **Web Search** tool in the composer and it will use SearXNG automatically. Provider selection follows the `WebSearchProvider` admin setting (default `auto`): `auto` leads with SerpAPI when a key is set (`SerperKey` in Admin > API Keys) and otherwise uses SearXNG, so a SearXNG-only install needs no extra setting; with both configured, the other provider is the backup. Set it to `serpapi` or `searxng` to lead with that provider (an unconfigured choice disables search rather than switching providers). The SearXNG config lives in `selfhost/searxng/settings.yml` (mounted read-only) and its `secret_key` comes from `SEARXNG_SECRET` in `.env.selfhost` - no secret is committed to the repo.

### Reading pages: web_fetch and Firecrawl

The `web_fetch` tool (reading a specific URL) and `deep_research` (which extracts page content) use [Firecrawl](https://www.firecrawl.dev/) when it is configured - set `FIRECRAWL_API_URL` (a self-hosted Firecrawl instance, no key needed) and/or `FIRECRAWL_API_KEY` (hosted cloud) in `.env.selfhost`, or the equivalents in Admin > API Keys.

Without any Firecrawl config, `web_fetch` falls back to a **keyless direct fetch** that downloads the page and converts its HTML to markdown - so reading pages works out of the box with no key. That fallback has two limits versus Firecrawl: it does not run JavaScript (heavily client-rendered pages may come back sparse) and it cannot parse PDFs (upload a PDF directly instead). `deep_research` likewise runs on just a web-search provider, using the same plain-fetch reader for extraction.

## Image generation and image edit

There are two independent paths to an image, and they support different things:

| Path                                                                                 | Where it runs                  | Models                                                           |
| ------------------------------------------------------------------------------------ | ------------------------------ | ---------------------------------------------------------------- |
| The image tools in chat (`image_generation`, `edit_image`)                           | inline in `chatcompletion`     | provider models, plus local SD.Next (`local-image/<checkpoint>`) |
| The `/image` chat command (`POST /api/ai/generate-image`, `POST /api/ai/edit-image`) | queued to the `worker` service | provider models only                                             |

The queued path needs a provider key set in **Admin > Settings** (or the user's own key under
**Profile menu -> More -> API Keys**) - OpenAI, Gemini, BFL, or xAI. Text-to-image works on all four.

**Image edit is limited to Gemini and BFL here.** OpenAI's edit and image-to-image endpoints
require the input image be re-encoded to PNG under a size cap, which the hosted stack does with
an `ImageProcessor` Lambda that self-host has no equivalent for - an OpenAI edit fails with
`ImageProcessor Lambda name is required for image processing`. Pick a Gemini or BFL image model
to edit locally.

Local SD.Next checkpoints (below) are reachable from the **image tools only** - the queued path
has no `local-image/` branch and would route the request to OpenAI.

## Local image generation (no API keys)

Generate images on your own hardware with **no provider API keys**. The stack bundles an optional `imagegen` service (SD.Next) that exposes the AUTOMATIC1111-compatible REST API. When `IMAGE_GEN_BASE_URL` is set, its installed checkpoints appear in the image model picker automatically (as `local-image/<checkpoint>`) and work in chat like any other image model. This is the image counterpart to local models with Ollama.

To enable it:

1. In `.env.selfhost`, uncomment `IMAGE_GEN_BASE_URL` and pick your checkpoint in `IMAGE_GEN_PULL_MODELS`:

   ```bash
   IMAGE_GEN_BASE_URL=http://imagegen:7860
   IMAGE_GEN_PULL_MODELS=https://huggingface.co/stable-diffusion-v1-5/stable-diffusion-v1-5/resolve/main/v1-5-pruned-emaonly.safetensors
   ```

2. Bring the stack up with the `imagegen` profile (this also downloads the checkpoint on first run):

   ```bash
   docker compose -f compose.selfhost.yaml --env-file .env.selfhost --profile imagegen up -d
   ```

Open the image model settings and pick your checkpoint. No keys, no admin settings to flip. The first checkpoint download is several GB; once it finishes, the puller triggers an SD.Next rescan automatically, so the checkpoint appears in the picker **within about a minute** (the app caches the model list for ~60s per user, so allow up to that TTL).

### Choosing a checkpoint (hardware)

Pick by the hardware you have. "Min GPU VRAM" is what it takes to run comfortably on a GPU; with less, it still runs but spills to CPU RAM (slower). "CPU-only RAM" is what it needs with no GPU at all.

| Checkpoint       | Download | Min GPU VRAM | CPU-only RAM | License                  |
| ---------------- | -------: | -----------: | -----------: | ------------------------ |
| SD 1.5 (default) |  ~4.0 GB |        ~4 GB |        ~8 GB | CreativeML OpenRAIL-M    |
| SDXL base 1.0    |  ~6.9 GB |    ~10-12 GB |       ~16 GB | CreativeML Open RAIL++-M |

Set one or more (space-separated) `.safetensors` URLs from a public host in `IMAGE_GEN_PULL_MODELS`. Re-running `up` downloads any new ones and skips already-present files. Any A1111-compatible checkpoint URL works. No GPU? Start with SD 1.5.

### Performance (CPU vs GPU)

The bundled `imagegen` service runs **CPU-only by default** so it works on any host - but Stable Diffusion is compute-heavy, so expect roughly **1-3 minutes per image** at 512x512 / 20 steps on CPU. On a GPU with ~4 GB+ free VRAM the same image is about **5-15 seconds**, so a **GPU is strongly recommended for interactive use** - CPU is fine for the occasional image but too slow to sit and wait on in a chat.

The **first generation after a fresh bring-up is slower still**: the checkpoint has to be loaded into memory before any image can render, which itself takes minutes on CPU. The puller preloads the first checkpoint right after downloading it, so by the time you generate it is usually already loaded; if it isn't (or you switch checkpoints), the app loads it on demand and the first request pays that one-time load cost on top of the render.

For NVIDIA GPU acceleration, install the [NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html) (see the same steps under "GPU acceleration (NVIDIA)" above), then add the GPU override file as a second `-f`:

```bash
docker compose -f compose.selfhost.yaml -f compose.imagegen-gpu.yaml --env-file .env.selfhost --profile imagegen up -d
```

The GPU override drops the CPU flag so SD.Next uses CUDA; the GPU needs enough free VRAM for your checkpoint (see the table above).

### Using an SD server you already run

Already run an A1111 / SD.Next server on the host? Skip the `imagegen` profile entirely and point the app at it:

```bash
IMAGE_GEN_BASE_URL=http://host.docker.internal:7860
```

### Pinning the image versions (reproducibility)

The bundled `imagegen` (`vladmandic/sdnext-cuda`) and `imagegen-pull` (`curlimages/curl`) services ship with floating `:latest` tags for convenience. `:latest` is not reproducible - a later upstream push can change the image under you between deploys. For a stable stack, pin a concrete version yourself. The `imagegen` image is env-overridable; set a specific tag or (best) an immutable digest in `.env.selfhost`:

```bash
IMAGEGEN_IMAGE=vladmandic/sdnext-cuda@sha256:<digest>
```

Resolve a digest for a tag you have pulled with `docker image inspect <image> --format '{{index .RepoDigests 0}}'`. The `imagegen-pull` image is not env-overridable; edit `compose.selfhost.yaml` directly if you need to pin it too. We intentionally do not ship a hard-coded pin here because the right tag/digest depends on your platform (CPU vs GPU) and drifts over time - and a wrong pin would break the stack.

## Offline RAG (file search / knowledge base)

Self-host embeds and searches your uploaded files two ways: a **local Ollama embedder** (the default, fully offline, no key) or a **cloud embedding key** (OpenAI / Voyage). The local path below is the out-of-the-box default; see "Cloud embeddings" further down for the hosted-key path.

Self-host can embed and search your uploaded files fully offline, using a local Ollama embedder - no OpenAI/Voyage key required. With a local Ollama server and no cloud embedding key, self-host defaults the embedding model to `qwen3-embedding:0.6b` automatically, so this works out of the box:

1. **Pull an embedder.** The default `OLLAMA_PULL_MODELS` already includes `qwen3-embedding:0.6b`; if you customized it, add an embedder tag (see the embedder table in `.env.selfhost.example`) and re-run `up`.
2. **(Optional) Switch the embedding model.** The default is auto-selected; to use a different one, go to **Settings -> AI -> Default Embedding Model** and pick another pulled embedder. The Ollama embedders only appear in this list in self-host.
3. **Leave auto-chunk on.** The **Enable Auto Chunk** admin setting (on by default in self-host) makes uploads chunk + embed automatically.
4. **Upload a file**, then watch its chunk/vector counts climb (the file card shows progress). Behind the scenes: MinIO notifies the app on upload -> the file is chunked -> chunks are embedded by the `worker` service.
5. **Ask a knowledge-base question** in chat, or use file search - retrieval now runs against the local embeddings.

### Verify the knowledge pipeline

With the stack running, `B4M_API_KEY=b4m_... python3 scripts/verify_selfhost_chunk_pipeline.py` uploads a file and checks that it is chunked, embedded and found by search, that a file whose upload webhook was withheld is recovered by the rescue sweep, and that replaying a chunk message leaves the chunk count unchanged. It needs the admin settings **Enable Auto Chunk** and **Enable Data Lakes** on (Data Lakes is off by default; search only reaches data-lake files), and archives a throwaway `verify-*` lake each run. It asserts the default Mongo vector path (not OpenSearch); `--help` lists the prerequisites and the `--only` / `--timeout` flags.

### Choosing an embedder (quality vs hardware)

`qwen3-embedding` leads retrieval benchmarks; the `0.6b` default fits any GPU or CPU. On a bigger card the `4b`/`8b` variants score higher. `nomic-embed-text` is the smallest, cheapest option. A self-host box often runs a chat model, an image model, and the embedder on ONE GPU, so size matters - see the embedder table in `.env.selfhost.example` for downloads, dimensions, and VRAM.

Notes:

- **Dimensions / re-indexing.** Each embedding model has its own vector dimensions (e.g. `qwen3-embedding:0.6b` = 1024, `nomic-embed-text` = 768, OpenAI = 1536). If you change the Default Embedding Model, previously embedded files stay on their old dimensions and are simply skipped in search until re-processed - re-embed them via **/api/files/reprocess** (or re-upload). Mixed dimensions never error; they just don't match.
- **Small GPUs (4 GB).** The embedder is unloaded promptly after each call (`OLLAMA_EMBED_KEEP_ALIVE` defaults to `0`) so it doesn't pin VRAM alongside your chat model. Raise it (e.g. `5m`) if you embed constantly and have VRAM to spare.

### Cloud embeddings (OpenAI / Voyage key)

Prefer a hosted embedder over the local one? Set a real key in `.env.selfhost` and it takes priority over the local Ollama default:

- `OPENAI_API_KEY` - enables OpenAI embeddings (`text-embedding-3-small` by default).
- `VOYAGE_API_KEY` - enables Voyage embeddings. Voyage can also be set per-user under **Profile menu -> More -> API Keys**.

Then pick the cloud model under **Settings -> AI -> Default Embedding Model** and re-upload (or reprocess via **/api/files/reprocess**) so files embed with it.

- **A placeholder value is treated as no key.** If `OPENAI_API_KEY`/`VOYAGE_API_KEY` holds a dummy value (e.g. `sk-oai-dummy-...`, `your-api-key`, `changeme`), self-host ignores it and keeps the keyless local embedder default - a copy-pasted placeholder no longer silently routes embeddings to a cloud provider that then rejects them. A key that is present but genuinely invalid fails fast with an actionable message (see Troubleshooting) instead of an opaque 401.
- **If you already selected a cloud embedder in Settings**, that choice is persisted and stays selected even after you clear the key. Set a valid key for that provider, or switch **Default Embedding Model** back to a local Ollama embedder for the fully-offline path.

### Faster retrieval with OpenSearch (optional)

By default, self-host Data Lake search ranks every chunk with a bounded brute-force scan - fine for smaller lakes, but it re-scans the whole scoped corpus on every query. An optional bundled OpenSearch container adds real kNN retrieval instead:

1. Uncomment `OPENSEARCH_ENDPOINT` and `B4M_SELF_HOST_OPENSEARCH` in `.env.selfhost` (see the file for the full quick-start, including a Linux host-kernel setting OpenSearch needs).
2. Bring the stack up with the `opensearch` profile:
   ```bash
   docker compose -f compose.selfhost.yaml --env-file .env.selfhost --profile opensearch up -d
   ```

Known limitations:

- **No backfill, and "resident in the index" is tracked separately from "vectorized".** Only chunks vectorized AFTER both variables are set get indexed into OpenSearch, and only once that OpenSearch write comes back successful is the chunk recorded as CONFIRMED resident - a file missing that confirmation on any of its chunks is routed to the scan path. Chunks that predate the feature, or whose write failed, keep working (still retrievable) but stay on the brute-force scan path indefinitely - nothing runs automatically to catch them up. This is correctness-neutral (retrieval always re-derives which files you can access from live data, so a chunk that isn't confirmed resident just gets scanned instead of returning nothing), but it does mean an unconfirmed corpus pays scan cost/latency instead of real kNN retrieval. The only way to get a file's chunks confirmed resident is to re-chunk it - re-upload, or POST `/api/files/reprocess` - which re-embeds it from scratch under the running version; there is no lighter-weight repair (a `retrievalIndexModel` value alone does NOT mean the confirm can be safely backfilled onto it, since that field is deliberately written before the OpenSearch write and stays set even when that write failed).
- **`B4M_SELF_HOST_OPENSEARCH_REQUIRE_RESIDENCY` gates whether the confirm above is actually enforced, and it defaults OFF.** Turning `B4M_SELF_HOST_OPENSEARCH` on for the first time is safe as-is: with the requirement off, retrieval falls back to the older stamp-only eligibility check. Once your corpus has been re-chunked under this version (so its chunks carry a real confirm) and you want the scan-only fallback for anything NOT yet confirmed, set `B4M_SELF_HOST_OPENSEARCH_REQUIRE_RESIDENCY=true`. Turning it on before re-chunking an existing corpus reverts that whole corpus to scan-only until you do.
- **A chunk lost to a transient indexing failure has no automatic repair.** If an OpenSearch write fails mid-vectorize (a transient cluster outage), that chunk's content is missing from OpenSearch results until a future re-embed re-processes the file, and its file goes back to the scan path in the meantime - the same shape as the no-backfill gap above, and equally correctness-neutral (the scan path still sees it in Mongo). The compensating cleanup that makes this safe is itself best-effort: it only ever touches the chunks from the batch that failed (never a sibling batch for the same file, so it cannot destroy already-good data), and if the cleanup delete itself fails - most likely from the same outage that failed the write - it logs and moves on rather than retrying.
- Disable it again by unsetting `B4M_SELF_HOST_OPENSEARCH` - search falls back to the scan path immediately, no data loss.

### In-app help search (keyword by default)

This is a separate corpus from your uploaded files: the **Help** panel and the Help AI chat search the product documentation shipped in `docs-site/docs`, not your Data Lakes. The two halves are built differently, and only one of them needs a key:

| Half                                           | Built by                                          | Needs a key        |
| ---------------------------------------------- | ------------------------------------------------- | ------------------ |
| The article index and the bundled markdown     | `prebuild`, on every `next build`                 | no                 |
| The embedding vectors (`help-embeddings.json` + `help-embeddings.bin`) | `pnpm --filter @bike4mind/scripts help:vectorize` | yes, an OpenAI key |

Neither artifact is committed to the repository, so **a stock self-host build has the index but no vectors, and help search runs on keyword matching.** That is the supported default, not a misconfiguration: the Help panel, article browsing and every help link work exactly the same, and the Help AI chat still answers - it just ranks passages lexically instead of semantically, so a question phrased in words the article does not literally use may retrieve less relevant sections.

To get semantic help search, run the vectorizer at build time with your own key:

```bash
pnpm --filter @bike4mind/client help:build            # index + bundled markdown, no key
OPENAI_API_KEY=sk-... pnpm --filter @bike4mind/scripts help:vectorize
```

The first command is not optional. `help:vectorize` does not read `docs-site` directly - it reads the bundled markdown that `help:build` writes under `apps/client/public/help-content/`, which does not exist in a fresh checkout. Running the vectorizer on its own fails with `help-index.json entries have no file in the content root matching its accessLevel`. Any `next build` also produces both, since `prebuild` runs `help:build`; the pair above is the standalone equivalent.

Run it before you build the image so the vectors land in the bundle. It takes well under a minute for the whole corpus and costs a fraction of a cent against `text-embedding-3-small`.

Re-run it whenever you edit the shipped docs. The failure is quieter than it sounds: article bodies are re-read from disk at query time, so an edit that leaves headings alone still serves your new text. What goes stale is the ranking - rename or re-split a heading and that section's vector no longer resolves, so it is dropped from the results silently, and only a query where every selected section drops falls back to keyword.

Without a key the command throws rather than skipping. Set `HELP_EMBEDDINGS_REQUIRED=false` to downgrade that to a logged skip, which is what a build pipeline that does not care about semantic help search wants.

**Upgrading from an older build:** the vectors used to live entirely in `help-embeddings.json`. An install that built them then and rebuilds without a key keeps serving keyword results until you re-run `help:vectorize`, which writes the new JSON + binary pair.

**You need the key in two places, not one.** Building the vectors is only half of it: at query time the app has to embed your question into the same vector space, so it re-reads the model the artifact was built with and asks that provider. Without a usable OpenAI credential on the running app, a perfectly good `help-embeddings.json` + `help-embeddings.bin` pair still serves keyword results. Set `OPENAI_API_KEY` in `.env.selfhost` (or under **Profile menu -> More -> API Keys**) as well as at build time.

This is also the one place OpenAI specifically is required: Help panel vectors are always embedded with `text-embedding-3-small`, whatever **Default Embedding Model** you picked for your own files, because the corpus and the query have to share a vector space.

### Help in any chat (the `system-help` data lake)

Separately from the Help panel, the public help articles are mirrored into a data lake named `system-help`, so any chat can search them through the knowledge base. The `worker` keeps it in sync: it runs on startup and every 6 hours, using the help corpus built into the worker image and your **Default Embedding Model**.

- **First run.** On an install where the lake has never existed, the worker creates it, owned by the oldest admin account. Until an admin exists, each run logs that it is waiting and does nothing. The lake owner's keys (or your instance-wide keys) pay for the embeddings.
- **Steady state.** Re-runs are differential: an unchanged corpus writes nothing and embeds nothing. Rebuilding the image after a docs change re-embeds only the articles that changed.
- **Missing embedding key.** If the Default Embedding Model's provider has no API key, the run fails and the worker logs `scheduled task "helpDatalakeIngest" failed` on startup and every 6 hours. Add the key or pick a local embedder under **Settings -> AI -> Default Embedding Model**.
- **Turning it off.** Delete the `system-help` lake, and purge it if you want its files gone too. The worker records the first help lake it sees, so it never recreates one that was deleted or purged. On a fresh install, lake creation and this marker commit together in a Mongo transaction; an interrupted bootstrap can retry without losing the deletion safeguard. To turn it back on, run `help:ingest-datalake`.

## Background worker

The `worker` service is the self-host replacement for the hosted background infrastructure (SST queue consumers + cron). It runs no HTTP server and publishes no ports; it just:

- **consumes queues** - research tasks, image generation and image edit, the RAG ingestion pipeline (`fabFileChunkQueue` -> `fabFileVectorizeQueue`), and the Google Drive and GitHub data-lake syncs (`driveLakeIngestQueue`, `githubLakeIngestQueue`, `githubLakeRevokeQueue`, `driveDisconnectPurgeQueue`);
- **consumes enrichment events** - memento creation, session auto-naming, summaries, and tagging, delivered via `SELF_HOST_EVENT_QUEUE`;
- **runs the scheduler** - the task scheduler (research follow-ups) every 5 minutes, plus a safety-net scan that re-enqueues any uploaded file whose chunking never started;
- **keeps the help lake in sync** - see [Help in any chat](#help-in-any-chat-the-system-help-data-lake).

It comes up automatically with the stack. To watch it:

```bash
docker compose -f compose.selfhost.yaml --env-file .env.selfhost logs -f worker
```

The worker reuses the chatCompletion image and connects to Mongo, ElasticMQ, MinIO, and (for embedding) Ollama using the same `.env.selfhost` values as the other services.

> **Run a single `worker` replica.** The scheduler and safety-net scan are not leader-guarded, so scaling `worker` to multiple replicas would double-run them (duplicate scheduled tasks and duplicate chunk enqueues). Queue consumers are safe to scale, but the bundled compose runs one `worker`; keep it that way.

Running the app on your host with `next dev` instead of the compose `app`? Keep this `worker` up and see [Frontend dev mode](#frontend-dev-mode-host-next-dev) for pointing the app at the compose services - and for why uploads still chunk when the MinIO webhook can't reach your host app.

### Status page

A public `/status` page, served by the app itself and readable without signing in (also in maintenance mode), is off by default. See [Status page](./docs/self-host/status-page.md) for the two admin settings, the `/api/status/*` files and what to monitor externally.

### Model discovery (off by default)

Model discovery refreshes the model catalog - new model ids, context windows, prices - by querying the providers you have keys for plus two public model catalogs. **It is off unless you turn it on**, and while it is off the stack makes no discovery request at all, so an offline install stays offline.

To enable it, set one flag in `.env.selfhost` and restart the stack:

```bash
# Makes the `worker` service the discovery driver. Comment on its own line:
# env_file values are read verbatim, so a trailing comment becomes part of the value.
B4M_DISCOVERY_DRIVER=true
# Optional re-run interval in ms; default 21600000 (6h), clamped up to 900000 (15 min).
# MODEL_DISCOVERY_INTERVAL_MS=21600000
```

The `worker` is the only service that runs discovery on a schedule, even though every service loads the same env file. It runs discovery once at boot (if no recent successful run exists) and then on the interval. The flag gates the admin "Run now" button too: without it the app answers 503 and starts nothing, so an install that never sets it stays offline however the run is asked for.

Discovery uses the provider keys already in `.env.selfhost` (or a user's own keys in Profile menu -> More -> API Keys) - there is nothing extra to configure, except for Bedrock (see [Amazon Bedrock](#amazon-bedrock-optional) below). Everything else is tuned in the app under **Admin > AI > Models**, in the **Settings** section: `modelDiscoveryMode` (`report` writes only a run report, `write` applies the diff to the catalog), `modelDiscoveryAutoEnable` (`priced` / `manual` / `all` - when a discovered model becomes usable), `modelDiscoveryPriceBandPct` (largest price move applied without review), and `modelDiscoveryAllowEgress` (off means no outbound request even with the flag on). The **Discovery** section of the same page shows the last run and what it found.

### Amazon Bedrock (optional)

Bedrock models are off on self-host by default: the stack's `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` are the MinIO credentials, so no Bedrock client ever signs with them. To use Bedrock, set a dedicated pair in `.env.selfhost`:

```bash
BEDROCK_AWS_ACCESS_KEY_ID=...
BEDROCK_AWS_SECRET_ACCESS_KEY=...
# Required for temporary (SSO / assumed-role) credentials.
BEDROCK_AWS_SESSION_TOKEN=...
```

With SSO, `aws configure export-credentials --format env` prints the three values; copy them under the `BEDROCK_` prefix. Temporary credentials expire after a few hours, and an expired set shows up as a Bedrock auth error in discovery runs and in chat - re-export and re-run `docker compose -f compose.selfhost.yaml --env-file .env.selfhost up -d` so the services pick them up (a plain `restart` keeps the old values). The account needs Bedrock model access in us-east-1 and us-east-2, the regions chat requests are sent to. Discovery lists models from `AWS_REGION` (default `us-east-1`), the same variable the stack uses for MinIO and SQS, so keep it at a region where the account has Bedrock access. A least-privilege policy needs `bedrock:InvokeModel` and `bedrock:InvokeModelWithResponseStream` for chat, embeddings and usage insights. Discovery also needs `bedrock:ListFoundationModels` and `bedrock:GetFoundationModelAvailability`. Grant them on `foundation-model/*` and `inference-profile/*`, because some models are called through cross-region inference profiles.

Once set, Bedrock models appear in the picker, discovery lists and promotes them, and chat to them works. Without them, each discovery run logs one `bedrock skipped` info line. The out-of-box default chat model stays the direct-Anthropic one. If an admin picks a Bedrock model as the default in Admin > Settings, it is used once the pair is set, and chat to it fails if the pair expires. Every Bedrock client (chat, discovery, embeddings, usage insights) signs with this pair and refuses to sign without it. AWS Transcribe (speech-to-text) stays hosted-only: it reads media from S3, which self-host keeps in MinIO.

### Abandoned agent execution recovery

The worker runs the shared abandoned-execution sweep at startup and every hour. Executions in eligible active statuses with no update for more than six hours become `failed` with reason `abandoned`, and their unfinished quests are settled. Fresh executions and parents waiting in `awaiting_subagent` or `awaiting_dag_children` remain unchanged. This releases abandoned work; it does not retry the execution.

The age comparison uses elapsed time, not a local-time calendar schedule. Restart runs one current-state sweep immediately; missed hourly slots coalesce into that scan, rather than replaying each missed slot. Startup and interval runs share the worker's in-flight guard, so a slow run skips overlapping ticks. Shutdown drains a running sweep within the existing worker grace period. Keep the documented single worker replica: this is an in-process guard, not a distributed lease. A quest whose settlement fails after its execution is marked abandoned is retried on later ticks until it succeeds; self-host uses local logs and does not send this sweep's CloudWatch metrics, so the hosted cron retains its metrics.

### Stuck quest recovery

The worker runs the shared quest timeout sweep at startup and every five minutes, the same cadence as the hosted cron. A quest still `running` with no update for more than two minutes is settled as `done`: any reply, image, or tool output it produced is kept, and a quest with nothing to show gets a timeout error instead. A live run refreshes its quest every ten seconds, so only a run that has stopped ages past the threshold. The sweep writes the database only and sends no client notification; an open chat picks up the settled quest on its next fetch. Quests last updated more than seven days ago are left alone, and one run settles at most 500, so a backlog drains over several ticks. After an upgrade, the first runs also settle quests left `running` during the previous seven days.

The age comparison uses elapsed time, not a calendar schedule. Restart runs one sweep immediately; missed slots coalesce into that scan. Startup and interval runs share the worker's in-flight guard, and shutdown drains a running sweep within the worker grace period. Each quest is written only if it is still unfinished at that moment, so a run that completes, or a client's read-time recovery that settles the quest first, is never overwritten. Keep the single worker replica. Self-host logs this sweep locally and sends no CloudWatch metrics; the hosted cron keeps its metrics.

## GitHub repository data lakes

A data lake can sync from a GitHub repository through a GitHub App you create and own. The integration is off until you configure it: with the App settings blank, connecting a repository fails with "The data-lake GitHub App is not configured on this deployment", and the webhook answers `503`.

**GitHub must be able to reach your instance.** Pushes and uninstalls arrive as webhooks on `<APP_URL>/api/webhooks/github/lake`. A tailnet-only install ([Path A](#path-a-tailscale-tailnet-recommended-for-friends)) is not reachable from GitHub, so repositories connect and sync once but never re-sync on push, and an uninstall is never seen. Use [Path B](#path-b-public-domain-with-the-bundled-caddy-proxy), whose Caddy proxy already forwards that path, or another public HTTPS front.

Create the App under **Settings -> Developer settings -> GitHub Apps** (personal or organization):

| GitHub App field                                       | Value                                                  |
| ------------------------------------------------------ | ------------------------------------------------------ |
| Callback URL                                           | `<APP_URL>/data-lakes/github/callback` (list it first) |
| Request user authorization (OAuth) during installation | on (this greys out Setup URL; leave it empty)          |
| Redirect on update                                     | on                                                     |
| Webhook URL                                            | `<APP_URL>/api/webhooks/github/lake`                   |
| Webhook secret                                         | a long random string (`openssl rand -hex 32`)          |
| Repository permissions                                 | Contents: read-only, Metadata: read-only               |
| Subscribe to events                                    | Push (installation events are always delivered)        |
| Where can this App be installed                        | your choice; users pick repositories when installing   |

`APP_URL` must be the exact public origin, the same value the CSRF allow-list uses. Then generate a client secret and a private key on the App page and fill these in `.env.selfhost`:

```bash
GITHUB_LAKE_APP_ID=123456                 # "App ID" on the App page
GITHUB_LAKE_APP_SLUG=my-b4m-lakes         # the github.com/apps/<slug> part
GITHUB_LAKE_APP_CLIENT_ID=Iv23...
GITHUB_LAKE_APP_CLIENT_SECRET=...
GITHUB_LAKE_APP_PRIVATE_KEY="-----BEGIN RSA PRIVATE KEY-----\n...\n-----END RSA PRIVATE KEY-----"
GITHUB_LAKE_APP_WEBHOOK_SECRET=...        # the same string as the App's webhook secret
```

The private key can be written on one line with literal `\n` separators, as above. All five App credentials are needed together: if any is missing, connecting stays refused. Re-run `docker compose -f compose.selfhost.yaml --env-file .env.selfhost up -d` after changing them so `app` and `worker` pick them up.

This App is separate from the GitHub OAuth app behind `GITHUB_CLIENT_ID`/`GITHUB_CLIENT_SECRET`; don't reuse one for the other. The `worker` consumes the ingest and revoke queues, so nothing else needs to run. Default-branch pushes trigger a re-sync, and uninstalling the App or removing a repository from it disconnects the lake.

## Queue storage and container replacement

ElasticMQ stores queue state, pending messages, and acknowledged deletions in the `sqs-data` named volume mounted at `/data`. Keep one `sqs` container as the sole writer to this H2 store. Do not scale it or mount the volume into another running broker. This is single-host persistence, not replication or protection against host/disk loss. Consumers must still tolerate duplicate deliveries.

Use the same Compose project name and Docker host for every lifecycle command. The default project is `bike4mind-selfhost`, so its volume is `bike4mind-selfhost_sqs-data`; changing `-p` or `COMPOSE_PROJECT_NAME` selects a different volume.

```bash
# Replace only the broker; the named volume is retained.
docker compose -f compose.selfhost.yaml --env-file .env.selfhost up -d --no-deps --force-recreate sqs

# Stop and remove containers while retaining named volumes.
docker compose -f compose.selfhost.yaml --env-file .env.selfhost down
docker compose -f compose.selfhost.yaml --env-file .env.selfhost up -d
```

Do not use `down -v`, `docker volume rm`, or volume pruning when retaining work. Those operations can permanently delete the store. Before initially enabling persistence on an existing in-memory broker, stop producers and drain pending work; replacement cannot recover messages that were never stored on disk. Back up the volume only while the broker is stopped, and restore it before starting its single writer. Disabling `messages-storage` or rolling back to an in-memory configuration stops persistence; re-enabling an old store can replay its older pending state. Persisted queue attributes take precedence over declarations in `elasticmq.conf`, so inspect existing queue attributes when changing those declarations.

To verify replacement with disposable state, run from a repository checkout with Python 3 and Docker Compose installed:

```bash
python3 scripts/verify-compose-queue-durability.py
```

The drill derives its broker image, configuration mount, and storage mounts from the actual `sqs` service. It uses random project names and loopback ports, starts no application or worker, and reads no `.env.selfhost`. Replacement renews anonymous volumes so a missing named-volume mount cannot accidentally pass. It proves that the same pending message ID and body survive replacement, then deletes that message and proves it stays absent after another replacement and its visibility timeout. A second project overrides only `messages-storage.enabled = false` and must lose its pending message after replacement. The script prints the UTC date, source revision, configuration hashes, image ID, commands, and outcomes, and removes only its disposable projects and volumes on exit. Run it again after changing the broker image or storage configuration.

## Backup and restore

`scripts/selfhost_backup.py` backs up the durable user state of the Compose stack while it is running, and restores it into a fresh project. Python 3 and Docker Compose are required; run it from the repository root with the same `-f`, `--env-file`, and `--profile` flags you use to run the stack.

**What is backed up:** the whole MongoDB instance (`mongodump --oplog`, a point-in-time-consistent archive) and all seven MinIO buckets (`APP_FILES`, `EMAIL_INGESTION`, `FAB_FILE`, `GENERATED_IMAGES`, `HISTORY_IMPORT`, `PUBLISHED_ARTIFACTS`, `SLACK_EXPORT`), mirrored with `mc mirror`. Bucket names and the Mongo URI come from your resolved Compose configuration. Mongo is dumped first, so a file may exist without a database row (harmless); the reverse is rare and needs an object deleted or expired during the backup window. A `manifest.json` records timing, revision, the archive checksum, and per-bucket object counts; restore refuses a backup whose archive checksum or per-bucket file counts do not match it. The counts come from the backup copy: they detect missing files, but do not verify object bytes or prove every source object was captured. After restoring, the tool re-counts each target bucket and fails if it differs from the manifest.

**Requirements:**

- Mongo and object storage must be the bundled `mongo` and `minio` services. The tool refuses an external `MONGODB_URI` or `AWS_ENDPOINT_URL_S3`; back those up with your provider's tooling.
- The user in `MONGODB_URI` must hold the `root` role (or a role granting `anyAction` on `anyResource`, which `--oplogReplay` requires), because it takes a whole-instance `--oplog` dump and replays the oplog on restore. If the URI has credentials and no `authSource`, the database in its path is used as the auth database.
- The `mongodump` and `mongorestore` run inside the `mongo` container. The URI is read from a 0600 temp file there, so the password is not in any process argv.

**What is not backed up:**

- `.env.selfhost`. Keep a copy somewhere separate, encrypted, and off the host. `SECRET_ENCRYPTION_KEY` (and `SECRET_ENCRYPTION_KEY_PREVIOUS` if set) encrypts admin settings, API keys, and OAuth tokens stored in Mongo; a restore without the original key cannot decrypt them.
- `sqs-data`: restoring stale pending messages can replay old work. See [Queue storage and container replacement](#queue-storage-and-container-replacement).
- `opensearch-data`: an optional, rebuildable index; the app falls back to a scan while it is rebuilt.
- `ollama-data`, `imagegen-*` and other model volumes: re-pullable.
- MinIO user metadata and object tags (only object bytes are mirrored; content types are re-derived from file extensions on restore) and bucket versions.

### Back up

```bash
python3 scripts/selfhost_backup.py -f compose.selfhost.yaml --env-file .env.selfhost \
  backup --dest /srv/backups/b4m-$(date -u +%Y%m%dT%H%M%SZ)
```

`--dest` must be empty or absent and is created `0700`, owned by you. The archive is not encrypted: protect it like the database, and encrypt any off-host copy. If a backup fails, the tool names the failed step and the directory is incomplete: remove it before retrying.

### Restore into a fresh project

```bash
python3 scripts/selfhost_backup.py -f compose.selfhost.yaml --env-file .env.selfhost \
  -p b4m-restored restore --from /srv/backups/b4m-20260101T000000Z
```

Before you restore:

- Put the original `.env.selfhost` in place.
- `-p b4m-restored` builds the `minio` and `createbuckets` images from source (they are named per project), which needs network access on a DR host. Build or tag them first if it is offline.
- If the original stack is still running on this host, set `MONGO_HOST_PORT`, `MINIO_HOST_PORT` and `MINIO_CONSOLE_HOST_PORT` in `.env.selfhost` to free ports.
- With MongoDB authentication, the fresh project's `mongo` needs the same root user and replica-set bootstrap as the original (and a healthcheck that authenticates) before you run restore. `scripts/verify-compose-backup-restore.py --auth` shows a working override.

Restore starts `mongo` and `minio`, runs `mongorestore --oplogReplay`, runs the `createbuckets` job (buckets, upload webhooks, lifecycle rules), then mirrors the objects back. It refuses a target that already holds data, in Mongo or in any bucket, unless you pass `--yes`.

Then bring up the rest of the stack with the same `-p`.

To restore over the original project, stop every service except `mongo` and `minio` first (the workers and app also write, and the upload webhook re-queues every restored object), for example `docker compose -f compose.selfhost.yaml --env-file .env.selfhost ps --services | grep -vx -e mongo -e minio | xargs docker compose -f compose.selfhost.yaml --env-file .env.selfhost stop`, then pass `--yes`. This drops every non-system database (`admin`, `config` and `local` are kept) and removes objects that are not in the backup, so everything written since is lost. It connects with the target's current `MONGODB_URI` credentials. Mongo users and roles are merged, not rolled back: users deleted since the backup are re-created with their old passwords, and users that exist keep their current credentials.

### Recovery point and retention

- **Recovery point:** Mongo is consistent as of the end of its dump; objects are a slightly later, non-atomic view. Use the manifest start time as a conservative recovery point, rather than its finish time. Database writes made during the object mirror are not included.
- **Retention:** the tool does no scheduling or rotation. Assumed policy: run it daily from cron, keep 7 daily and 4 weekly copies, and copy each off the host. If you need a tighter recovery point, use a managed MongoDB with point-in-time recovery and an S3-compatible store with versioning.
- **Alternative:** operators who already snapshot volumes can stop the stack and snapshot `mongo-data` and `minio-data` together. That copy is tied to the exact MongoDB and MinIO on-disk format and needs downtime.

### Prove it restores

```bash
python3 scripts/verify-compose-backup-restore.py          # add --auth for a Mongo with a root user and keyFile
```

With built `minio` and `createbuckets` images (see the storage build steps above) and `.env.selfhost`, the drill starts disposable `mongo` and `minio` projects, seeds one user, one 64 KiB file and one object in each of the seven buckets, keeps writing to Mongo so the dump has an oplog slice, runs a backup, deletes the source project, restores into a second fresh project, and prints `PASS user` and `PASS file sha256` only if the same user `_id` and the same file bytes come back. It also checks that a restore without `--yes` refuses a populated target and leaves it untouched. It starts no application, publishes no ports, and removes only its own projects and volumes. Run your own restore of a real backup before relying on it: the drill proves the tool, not your data.

## Rotating the encryption key

`SECRET_ENCRYPTION_KEY` encrypts secrets stored in the database. Reads fall back to `SECRET_ENCRYPTION_KEY_PREVIOUS`, but a stored value is not re-encrypted when it is read, so a rotation is finished by a command that rewrites every stored value under the new key. Take a backup first (see [Backup and restore](#backup-and-restore)).

1. In `.env.selfhost`, copy the current `SECRET_ENCRYPTION_KEY` value to `SECRET_ENCRYPTION_KEY_PREVIOUS` (it must be 64 hex characters; a malformed value stops the stack at startup), then set `SECRET_ENCRYPTION_KEY` to a new value (`openssl rand -hex 32`). If `HMAC_SIGNING_SECRET` is empty, signed links and hashed identifiers are keyed with `SECRET_ENCRYPTION_KEY`: to keep the ones issued so far valid, also set `HMAC_SIGNING_SECRET_PREVIOUS` to the old key and `HMAC_SIGNING_SECRET` to another new value.
2. Recreate the services so they load the new values:

   ```bash
   docker compose -f compose.selfhost.yaml --env-file .env.selfhost up -d
   ```

3. From the repo checkout on the host (Node and `pnpm install`), run the re-encrypt command against the published Mongo port. It reads the two keys and the database URI from the environment. Use the URI from `.env.selfhost` with the host changed to `localhost` and your published port, plus `directConnection=true`:

   ```bash
   export SECRET_ENCRYPTION_KEY="$(grep '^SECRET_ENCRYPTION_KEY=' .env.selfhost | cut -d= -f2-)"
   export SECRET_ENCRYPTION_KEY_PREVIOUS="$(grep '^SECRET_ENCRYPTION_KEY_PREVIOUS=' .env.selfhost | cut -d= -f2-)"
   export MONGODB_URI='mongodb://localhost:27017/bike4mind?replicaSet=rs0&directConnection=true'
   pnpm --filter @bike4mind/scripts migrate:reencrypt-stored-secrets --dry-run
   pnpm --filter @bike4mind/scripts migrate:reencrypt-stored-secrets
   pnpm --filter @bike4mind/scripts migrate:reencrypt-stored-secrets --verify
   ```

   `--dry-run` writes nothing and reports what a run would rewrite. The output is counts per stored field; no value is printed. Exit code 0 means every stored value is under the new key, 1 means some values are unreadable or changed while the command ran (run it again), and 2 means a usage or connection error, or a database with nothing encrypted in it.
4. Only after `--verify` exits 0, empty `SECRET_ENCRYPTION_KEY_PREVIOUS` in `.env.selfhost` and recreate the services again. Until then keep it set: anything still encrypted under the old key is unrecoverable without it.

## Troubleshooting

- **`validate-secrets` exited 1 / the app never starts** - run `docker compose -f compose.selfhost.yaml --env-file .env.selfhost logs validate-secrets`. It names the variable that failed: `SECRET_ENCRYPTION_KEY` must be 64 hexadecimal characters (`openssl rand -hex 32`), and `SECRET_ENCRYPTION_KEY_PREVIOUS` must be empty, `not-configured`, or 64 hex characters. For an evaluation install without a key (keep the template value and set the opt-out), see "Upgrading an existing install" under step 2. "Cannot find module" means the image predates the check: pull or rebuild it together with your checkout.
- **`docker pull` fails with `unauthorized` / `manifest unknown`** - the prebuilt image isn't available to your account (or isn't published yet). Build it from source instead - see "Building from source" in step 3.
- **`Error ... address already in use` / `failed to bind host port`** - another process on your host already owns one of the published ports (a local `mongod` on 27017 is the common one; also 3000, 9000, 9001, 9324, 9325, 8025). Override just the host side with the matching `*_HOST_PORT` var in `.env.selfhost` (e.g. `MONGO_HOST_PORT=27018`) - the services still reach each other over the compose network on their fixed internal ports, so nothing else needs to change.
- **MongoDB crashes on first boot with `WT_PANIC` / `Too many open files`** - WiredTiger opens a file per collection and index and needs a high open-files limit; Docker's default (1024) is far below MongoDB's documented minimum. The bundled `mongo` service raises `nofile` to 64000 via `ulimits`. If you've customized the compose file or run mongo outside it, set that limit yourself, then remove only the half-initialized Mongo volume and restart. Do not use `down -v`: it also deletes `sqs-data` and every pending queue message (see "Queue storage and container replacement"). Naming the service (`down -v mongo`) is not a safe shortcut either, because Compose releases before v2.29 still remove every volume in the project. The steps below read the volume name from the `mongo` container, so they follow whatever `-p` or `COMPOSE_PROJECT_NAME` the stack uses; pass the same one here. If the first command prints nothing, there is no `mongo` container to read from: create one with `docker compose -f compose.selfhost.yaml --env-file .env.selfhost up --no-start mongo` and run the steps again.

  ```bash
  MONGO_VOLUME=$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/data/db"}}{{.Name}}{{end}}{{end}}' "$(docker compose -f compose.selfhost.yaml --env-file .env.selfhost ps -aq mongo)")
  echo "$MONGO_VOLUME"
  # Remove the containers so nothing references the volume; named volumes, including sqs-data, are kept.
  docker compose -f compose.selfhost.yaml --env-file .env.selfhost down
  docker volume rm "$MONGO_VOLUME"
  docker compose -f compose.selfhost.yaml --env-file .env.selfhost up -d
  ```

- **App can't reach Mongo / "no primary" errors** - MongoDB must run as a replica set (`--replSet rs0`) for transactions; the bundled `mongo` service is configured for this. Give it a few seconds to elect a primary on first boot.
- **No sign-in email arrives** - check Mailpit at `http://localhost:8025`; if it's empty, check `docker compose -f compose.selfhost.yaml logs app` for mail errors and verify the `MAIL_*` values.
- **Saving settings / generating an API key / uploading returns `403`, but reading works** - `APP_URL` does not match the origin in your browser's address bar. It is the CSRF origin allow-list and it fails closed, so only state-changing requests break; `GET` is exempt, which is why the app looks fine until you try to save something. Unset, the response is `CSRF: APP_URL is not configured on this deployment.`; set to an origin you do not browse from, it is `Invalid request origin. CSRF protection triggered (expected ...)`, which names the value it is comparing against. `APP_URL` was added to the template after the initial release, so an **upgraded install may be missing it entirely** - an existing `.env.selfhost` does not gain it. Add `APP_URL=<the origin you browse>` (scheme + host + optional port, no trailing slash) and recreate the `app` container. Reaching the stack over Tailscale or the Caddy proxy? It must be the tailnet or public origin, not `http://localhost:3000` - see "Share your instance with friends".
- **After an upgrade, everyone gets `429 Rate limit exceeded` on sign-in** - you run your own reverse proxy and `TRUSTED_PROXY_HOPS` is unset, so all users share the proxy's rate-limit bucket. Set it in `.env.selfhost` and recreate the `app` container - see "Client IP and trusted proxies".
- **A model returns "unauthorized"** - that provider's API key is missing or wrong in `.env.selfhost`. Only the providers you set keys for are available.
- **The model picker is empty / "no models" warning** - no provider key is configured and no local Ollama is set up. Set at least one provider key in `.env.selfhost`, or enable local models (see "Local models with Ollama"), then restart with `docker compose -f compose.selfhost.yaml --env-file .env.selfhost up -d`.
- **Local models don't appear under "Local / Self-Hosted"** - make sure you started the stack with `--profile ollama` and that `OLLAMA_BASE_URL` is uncommented in `.env.selfhost`. Confirm the model pulled: `docker compose -f compose.selfhost.yaml exec ollama ollama list`. The picker caches models for ~60s after a pull.
- **Local model replies are slow** - with no GPU, inference runs on CPU; start with a small model (`qwen3.5:0.8b` or `:2b-q4_K_M`). For NVIDIA GPU acceleration, add `-f compose.ollama-gpu.yaml` (see that section). Running an MoE model without `-f compose.ollama-moe.yaml` also costs throughput - about a third of generation speed - and it keeps the whole model resident instead of a few GB.
- **An MoE model fails to load with `cudaMalloc failed: out of memory`** - the expert offload did not apply to that architecture, so llama.cpp tried to put the whole model on the GPU. Confirm the override is in the `up` command, then check placement with `docker compose -f compose.selfhost.yaml exec ollama ollama ps`: a working offload reports `100% GPU` with a `SIZE` of a few GB, not the full model size. Not every tag offloads; use one of the models listed in "Choosing a model", or verify a new tag with the check above.
- **A tool-enabled or RAG turn fails with "Your request is too large"** - `OLLAMA_MAX_NUM_CTX` is too low. The system prompt and tool schemas alone cost roughly 5K tokens, and usable input is the cap minus about 9K. Raise it to 32768 (see "Context window") and recreate the `app` and `chatcompletion` containers.
- **Local image checkpoint doesn't show in the picker** - make sure you started the stack with `--profile imagegen` and that `IMAGE_GEN_BASE_URL` is uncommented in `.env.selfhost`. The checkpoint download is several GB; watch it with `docker compose -f compose.selfhost.yaml logs imagegen-pull` and confirm the file landed with `docker compose -f compose.selfhost.yaml exec imagegen ls /mnt/models/Stable-diffusion`. The puller triggers an SD.Next rescan once the download finishes, and the picker caches models for ~60s. If it still isn't listed, force a rescan from the host: `curl -X POST http://127.0.0.1:7860/sdapi/v1/refresh-checkpoints`.
- **Image generation is very slow** - with no GPU, Stable Diffusion runs on CPU (~1-3 min/image). Start with SD 1.5, and for NVIDIA GPU acceleration add `-f compose.imagegen-gpu.yaml` (see "Local image generation").
- **`apt-get install nvidia-container-toolkit` says "Unable to locate package"** - NVIDIA's apt repo isn't set up. Add it first (see "GPU acceleration"), then re-run `sudo apt-get update`.
- **GPU override fails with "could not select device driver \"nvidia\" with capabilities: [[gpu]]"** - the NVIDIA Container Toolkit isn't installed or wired into Docker. Install it and run `sudo nvidia-ctk runtime configure --runtime=docker && sudo systemctl restart docker` (see "GPU acceleration"). Without a working GPU runtime, drop the `-f compose.ollama-gpu.yaml` and run CPU-only.
- **`opensearch` container exits at boot with a "max virtual memory areas" error** - the OpenSearch JVM needs a higher `vm.max_map_count` than most Linux kernels default to. Run once on the HOST (not in the container): `sudo sysctl -w vm.max_map_count=262144`, then restart the `opensearch` service. Not needed on Docker Desktop (macOS/Windows) - its VM already sets this.
- **Chat replies only appear after a refresh** - realtime isn't connecting. Check the `ws` gateway is up (`docker compose -f compose.selfhost.yaml ps ws`) and healthy, that `INTERNAL_WS_SECRET` is set and identical for the `app` and `ws` services, and that `WEBSOCKET_URL` points at the gateway's browser port (3001) and `WEBSOCKET_MANAGEMENT_ENDPOINT` at its private management port (`http://ws:3002`, pinned in `compose.selfhost.yaml`). In the browser console you should see `ws connected`; a reconnect loop usually means the gateway can't reach the app (`docker compose -f compose.selfhost.yaml logs ws`).
- **Changed `SECRET_ENCRYPTION_KEY` and now secrets fail to decrypt** - set `SECRET_ENCRYPTION_KEY_PREVIOUS` to the old key, or restore the original key. Keep the previous key set until the steps in [Rotating the encryption key](#rotating-the-encryption-key) finish: dropping it earlier makes anything still encrypted under it unrecoverable.
- **Notebook auto-naming / summaries / mementos never happen** - background enrichment runs on the `worker` service via the event queue. Check the worker is up (`docker compose -f compose.selfhost.yaml ps worker`) and that `SELF_HOST_EVENT_QUEUE` is set in `.env.selfhost` (the app warns and drops enrichment events when it's unset). Watch `docker compose -f compose.selfhost.yaml logs -f worker`.
- **Image generation or image edit never completes (the quest stays "pending")** - both are queued to the `worker` service. Check `IMAGE_GENERATION_QUEUE` and `IMAGE_EDIT_QUEUE` are set in `.env.selfhost` (added after the initial release, so an upgraded install may be missing them), then confirm the worker picked them up: its boot line names every queue it polls, e.g. `[selfHostWorker] started: polling 6 queue(s) [researchEngineQueue, ..., imageGenerationQueue, imageEditQueue]`. An unset var is warned about by name and the consumer is skipped, leaving the rest of the worker running. Also make sure the queues exist in `elasticmq.conf` and that a provider key is configured (see "Image generation and image edit"). An OpenAI **edit** fails by design here - use Gemini or BFL.
- **Research/deep-research tasks never complete** - the `worker` consumes the research queue. Confirm it's running and check its logs; a task that keeps failing is left for a few retries, then dropped with an error log (ElasticMQ has no dead-letter queue).
- **Files chunk but never get vectors / vectorize fails with a `401`** - your `OPENAI_API_KEY` (or `VOYAGE_API_KEY`) is set to an invalid or placeholder value, so embedding is routed to that cloud provider and rejected. Set a real key, or clear it and configure a local Ollama embedder (see "Offline RAG") for the airgapped path. A dummy/placeholder value is ignored automatically; a present-but-invalid key now surfaces an actionable error on the file instead of a raw 401. If you previously picked a cloud embedder in **Settings -> AI**, switch it back to a local one after clearing the key.
- **Uploaded files never chunk or become searchable** - ingestion is triggered by a MinIO -> app webhook. Verify `INTERNAL_S3_WEBHOOK_SECRET` is set (identical value reaches both the `app` and `minio` services via `.env.selfhost`), that `createbuckets` registered notifications on `FAB_FILE_BUCKET` (`docker compose -f compose.selfhost.yaml logs createbuckets`), and that a local embedder is configured (see "Offline RAG"). Even if the webhook is missed, the worker's 60s safety-net scan re-enqueues un-chunked files - so also check the `worker` logs. Running the app on your host with `next dev`? The webhook (aimed at the compose `app`) can't reach it at all - that is expected, and the safety-net scan still chunks within a few minutes. See [Frontend dev mode](#frontend-dev-mode-host-next-dev).

### History or notebook uploads never start importing

`createbuckets` registers ObjectCreated notifications on **both** `FAB_FILE_BUCKET` and `HISTORY_IMPORT_BUCKET`. The first drives uploaded-file ingestion; the second drives history and notebook imports. Both must point to `arn:minio:sqs::primary:webhook`, whose endpoint is `http://app:3000/api/internal/s3/object-created`. Verify that `HISTORY_IMPORT_BUCKET` names the same bucket for the app, MinIO registration and uploaded objects. The notebook data object uses `notebooks/<userId>/<timestamp>.json`; its `.options.json` sibling is configuration, not an import trigger.

Check the registrations without changing them:

```bash
docker compose -f compose.selfhost.yaml --env-file .env.selfhost run --rm --no-deps --entrypoint /bin/sh createbuckets -c '
  mc alias set local http://minio:9000 "$MINIO_ROOT_USER" "$MINIO_ROOT_PASSWORD" >/dev/null &&
  mc event list "local/$FAB_FILE_BUCKET" &&
  mc event list "local/$HISTORY_IMPORT_BUCKET"
'
docker compose -f compose.selfhost.yaml --env-file .env.selfhost logs createbuckets
docker compose -f compose.selfhost.yaml --env-file .env.selfhost logs -f minio app
```

Confirm both registrations include the `put` event and webhook target. If one is missing, correct the bucket environment values and rerun `createbuckets` with the same Compose files and environment. During a fresh import through the UI, inspect MinIO delivery failures and the app's webhook/import logs. Check that `INTERNAL_S3_WEBHOOK_SECRET` agrees between MinIO and the app, and that MinIO can reach the configured endpoint. When using host-side `next dev`, repoint the webhook as described in [Frontend dev mode](#frontend-dev-mode-host-next-dev); delivery to the stopped Compose app cannot trigger imports.

The FabFile safety-net filter in `apps/workers/src/s3/chunkScan.ts` (`buildFabFileChunkScanFilter`) scans FabFile records only. It does **not** recover history or notebook imports from missed notifications. A successful registration listing or notification delivered to a diagnostic sink proves configuration or delivery only. To prove a completed import, check its terminal application status and read the expected imported content after refreshing the app.

To run that proof as one command, mint an API key (`b4m_live_...`) with the `notebooks:read` scope and run the history-import check. It uploads a small Claude-format export through the app's upload proxy, so MinIO's webhook starts the import exactly as a UI upload does. It then waits for the new import job to reach `completed` and reads the conversations back through `GET /api/v1/sessions` and `GET /api/v1/sessions/{id}/quests`. It passes only when the conversation count and every prompt and reply match the export:

```sh
BASE_URL=https://your-host B4M_API_KEY=b4m_live_... pnpm --filter @bike4mind/scripts smoke:selfhost-history-import
```

Set `BROKEN_EXPORT=bad-json` or `BROKEN_EXPORT=invalid-conversation` to upload a deliberately broken export; the check must then fail. `invalid-conversation` is the case a job status alone misses: the importer skips conversations that do not match the export schema and still marks the job `completed`. The check refuses to start while another import of the key owner is pending or processing, because the webhook drops a second upload. A timeout with no job means the upload landed but the webhook never reached the app; use the checks above. Optional: `RUN_TIMEOUT_MS` (default 300000), `POLL_INTERVAL_MS` (default 3000). Exit code 0 is pass, 1 is fail, 2 is bad configuration. Each passing run leaves two small conversations named after its run token in the key owner's history.

## Security notes

The stack is configured for **local, single-host use**: the backing services (Mongo, MinIO, ElasticMQ, Mailpit, and OpenSearch if the optional `opensearch` profile is enabled) run without authentication and bind to `127.0.0.1` only. Before running on a public-facing server you must enable Mongo auth, change the MinIO credentials, use a real SMTP provider, and put the app behind a reverse proxy with TLS. See the header of `compose.selfhost.yaml`.

When you put the app behind a reverse proxy, forward the original `Host` header and set `X-Forwarded-Proto` (e.g. `https` once TLS is terminated at the proxy). The published-artifact viewer derives each page's Content-Security-Policy origin and scheme from those headers, so getting them right is what lets published artifact bundles load their assets over your real origin.

Publishing stages each bundle under a temporary `drafts/` prefix in the artifacts bucket and promotes it on finalize; a finalized publish deletes its own draft. The `createbuckets` one-shot sets a MinIO lifecycle rule that expires anything left under `drafts/` after 7 days, so abandoned or failed publishes do not accumulate. If you point object storage at a different S3 backend, add an equivalent lifecycle rule (or a periodic cleanup) on the `drafts/` prefix yourself - only the bundled MinIO gets the rule automatically.

Notebook exports, and the converted or zipped copies made when a curated notebook is downloaded, are written under `exports/` in the FabFile bucket and downloaded via a short-lived signed URL; `createbuckets` sets a MinIO lifecycle rule that expires them after 1 day. On a different S3 backend, add an equivalent 1-day rule on the `exports/` prefix of that bucket.

### Browser downloads from a private object store

QuestMaster ZIP exports, generic file presign responses and accessible-file download responses opt into `S3Storage.getSignedUrl` with `audience: 'browser'`. Accessible-file responses include both the SPA file route and the public file API; external API clients need the same reachable download origin. With the default container endpoint, the returned URL contains the internal MinIO hostname, which a browser cannot resolve. Set the optional `S3_PRESIGN_ENDPOINT` in the environment of both the app and workers to the S3 API origin the browser can reach. `AWS_ENDPOINT_URL_S3` stays on the private backend endpoint for uploads, metadata reads, downloads and default server-side signed URLs. `S3_PRESIGN_ENDPOINT` must be an absolute HTTP or HTTPS URL. If the signing override is unset, the existing signing behavior is unchanged.

The app adds the configured HTTP or HTTPS origin to its browser connection, image and media policy. Paths and query parameters are normalized to the origin; invalid values are omitted with a diagnostic naming `S3_PRESIGN_ENDPOINT`. Other policy directives and the default policy when unset remain unchanged. The object store must still provide appropriate CORS headers for cross-origin browser requests.

For the local Compose evaluation stack, MinIO's API is already published on loopback port 9000. Add this to `.env.selfhost`, then recreate the app and worker services so both receive the new environment:

```bash
AWS_ENDPOINT_URL_S3=http://minio:9000
S3_PRESIGN_ENDPOINT=http://localhost:9000
```

If `MINIO_HOST_PORT` is changed, use that host port in `S3_PRESIGN_ENDPOINT`. The signing origin is the API port, not MinIO's console port 9001.

For the Kubernetes evaluation chart, follow the [chart installation guide](selfhost/kubernetes/README.md). Its default `config.S3_PRESIGN_ENDPOINT` and MinIO API port-forward match `http://localhost:19000`; override the config value for the browser's actual object-store origin.

For a remote browser, use a trusted HTTPS S3 API origin that routes to the same backend and bucket namespace. A reverse proxy must preserve the signed host, path and query. Sign that origin directly; changing the hostname of an already signed URL invalidates its signature. Keep the backing service private, and configure the object store's CORS policy for the browser origin if using cross-origin fetches or PUT uploads.

This override covers explicit browser-audience calls to `S3Storage.getSignedUrl`: QuestMaster ZIP completion paths, generic file presigning, SPA/public single-file reads (`GET /api/files/{id}` and `GET /api/v1/files/{id}`), file list/search/bulk, session/quest and data-lake article responses (including public `GET /api/v1/quests/{id}/files` download URLs), and SPA file creation, URL-import, edit and copied-image responses. When the override is set, these file read, creation and edit responses use request-local signing without reading or updating the shared private server URL cache. When unset or blank, normal shared URL caching remains enabled. Creation and edit responses preserve URL-less uploads and moderation withholding; upload PUT URLs retain their existing endpoint and proxy behavior. Public v1 mutation responses remain metadata-only. Default callers, including server-side file and image fetchers, retain the private endpoint. `GET /api/files/presigned-url` defaults to the browser audience; a caller may pass `audience=server` for a private-endpoint URL. The internal data-lake `getArticle` tool uses this server audience. Routes that construct their own S3 client and call the SDK presigner directly do not use this override; it does not establish parity for every file upload or download path.

## Share your instance with friends (secure internet exposure)

The self-host stack is built for local, single-host use: it comes up on `localhost` with no authentication on its backing services. To let a few trusted people reach it, you have two supported paths (and a no-third-party variant of the first):

- **Path A - Tailscale (least setup).** A private, encrypted WireGuard network between your machines; nothing is published to the public internet. Tradeoff to know: hosted Tailscale uses a third-party control plane - a Tailscale account coordinates auth, keys, MagicDNS, and cert issuance (only the data path is direct WireGuard). For a private mesh with NO third party, run the bundled **Headscale** control server instead (the same Tailscale clients, your own coordination) - see the Headscale variant below.
- **Path B - a public domain with the bundled Caddy proxy.** A real DNS name with automatic HTTPS, reachable by anyone with the link (gated by invite-only sign-up). Fully self-contained: your DNS, your box, a Let's Encrypt cert, no proprietary service in the connectivity path. Use this when you want a normal `https://chat.example.com`-style address.

Plain WireGuard also works if you want a fully manual, zero-third-party tunnel - you handle key management and a reachable endpoint yourself.

> **Remote browsers need HTTPS, not plain HTTP.** The app uses browser crypto APIs (for example `crypto.randomUUID`) that browsers only expose in a "secure context" - HTTPS, or `localhost`. A remote browser opening `http://<host>:3000` (a bare IP or a hostname over plain HTTP) will fail to load the app. Both paths below serve the app over HTTPS, which satisfies this. This is also why you cannot simply hand a friend your LAN IP and port.

Whichever path you choose, do the checklist first.

### Before you expose anything

- [ ] **Change the MinIO credentials off the dev default.** `.env.selfhost.example` ships `minioadmin` / `minioadmin`. The app's S3 client authenticates to MinIO with the `AWS_*` keys, so set `MINIO_ROOT_USER` = `AWS_ACCESS_KEY_ID` and `MINIO_ROOT_PASSWORD` = `AWS_SECRET_ACCESS_KEY` to the same fresh values (generate the secret with `openssl rand -hex 24`).
- [ ] **Keep the backing services on loopback, and know the Docker/ufw footgun.** Mongo (27017), MinIO (9000/9001), ElasticMQ (9324/9325), Mailpit (8025), and OpenSearch (9200, if the optional `opensearch` profile is enabled) have **no authentication** and are already bound to `127.0.0.1` in `compose.selfhost.yaml` - never publish them. Be aware that on Linux, **Docker's published ports bypass `ufw`/`firewalld`**: Docker DNATs published ports through its own iptables chain before the filter table, so a "deny incoming" ufw policy does **not** block `3000`/`3001`/`8788`. Fixes: bind to `127.0.0.1` in compose (Path B's override does this for you), add `DOCKER-USER` iptables rules, use the `ufw-docker` helper, or - cleanest on a cloud VM - a provider security group that allows only inbound `80`/`443`. **Verify from a SECOND machine** (localhost always sees them), for example:

  ```bash
  # Run this from a DIFFERENT computer, against your host's public IP.
  # Add 9200 if you enabled the opensearch profile.
  nmap -Pn -p 22,80,443,3000,3001,8788,27017,9000,9324,8025 <your-host-public-ip>
  # Path B expectation: only 22 (if you use SSH), 80, and 443 open; everything
  # else closed/filtered. Tailscale-only expectation: none of these open publicly.
  ```

- [ ] **Use a real SMTP provider.** Mailpit is local-only, so remote friends cannot read their sign-in codes from it. Point `MAIL_*` at a real provider (port 587 STARTTLS or 465 implicit TLS).
- [ ] **Keep sign-up invite-only and cap per-user usage.** Registration is invite-only by default (`allowOpenRegistration` is OFF; the account matching `B4M_BOOTSTRAP_ADMIN_EMAIL` becomes admin, or the first account created if it is unset). Leave it off and invite friends explicitly from the admin settings. Self-host also defaults credit enforcement OFF - as admin, turn on **Enforce Credits** and give each friend a finite credit budget so a runaway (or a shared key) cannot burn your LLM spend. Per-key API rate limits default to 60/min and 1000/day.
- [ ] **Back up `SECRET_ENCRYPTION_KEY`** (see [Backup and restore](#backup-and-restore)). It encrypts other secrets in the database and losing it makes that data unrecoverable. If you ever change it, follow [Rotating the encryption key](#rotating-the-encryption-key) and keep `SECRET_ENCRYPTION_KEY_PREVIOUS` set until its verify step passes.

### Read-only production configuration preflight

Run the preflight with the same Compose files, merge order, interpolation env file, and profiles you plan to deploy. Python 3 and Docker Compose are required; the script only runs `docker compose config --format json`. It does not start containers, contact services, modify state, or print the resolved configuration or secrets.

```bash
python3 scripts/selfhost_production_preflight.py \
  -f compose.selfhost.yaml -f compose.caddy.yaml \
  --env-file .env.selfhost --profile proxy
```

The checks cover selected services: browser HTTPS/WSS URLs, missing/template secrets, encryption-key format, internal shared secrets, development mail catchers and SMTP settings, local Mongo auth flags and client credentials, local MinIO defaults, and non-loopback internal port publishes. External databases do not require a local Mongo service, but an active local Mongo is still checked. Non-root MinIO client accounts and SMTP relays without authentication are supported; their permissions and delivery are not tested. Custom Mongo entrypoints/config files and non-password local authentication require separate verification and fail this bounded check.

The base stack and the Caddy override still fail these checks until their development settings are replaced. Caddy alone does not configure database authentication or mail. Exit codes are `0` for passed checks, `1` for configuration findings, and `2` when Compose configuration cannot be inspected. Success prints `preflight checks passed; live TLS/mail/auth not proven; restore with scripts/selfhost_backup.py (SELF_HOST.md#backup-and-restore)`. This is not a production-readiness certification: independently test DNS/TLS, browser login and mail delivery, database/storage permissions, registration policy, backups and a restore, resource limits, and reachability from another machine. The script does not inspect proxy routing, mounted configuration contents, firewall rules, or live application settings.

Run the checks' tests, including real Compose config/profile resolution against disposable example configuration, with:

```bash
B4M_PREFLIGHT_COMPOSE_TESTS=1 python3 -m unittest discover -s scripts -p test_selfhost_production_preflight.py
```

### Path A: Tailscale tailnet (recommended for friends)

Tailscale puts your host and your friends' devices on one private encrypted network. You expose **nothing** to the public internet; only tailnet members can reach the app. This is the best fit when the host is a home server, a laptop, or any box that should not have a public presence. The stack bundles an opt-in `tailscale` sidecar (under the `tailnet` profile) that joins the tailnet and serves the app over tailnet HTTPS for you.

**1. Prepare your tailnet** (one-time, in the Tailscale admin console): enable **MagicDNS** and **HTTPS Certificates** (DNS settings), then create an **auth key** (Settings -> Keys; a reusable, ephemeral key suits a container).

**2. Set the auth key** in `.env.selfhost`:

```bash
TS_AUTHKEY=tskey-auth-...            # from the admin console
# TS_HOSTNAME=bike4mind              # optional; the tailnet name for this node
```

**3. Bring the stack up with the `tailnet` profile** (add your other profiles, e.g. `ollama`, as usual):

```bash
docker compose -f compose.selfhost.yaml -f compose.tailscale.yaml \
  --env-file .env.selfhost --profile tailnet up -d
```

The sidecar runs in userspace mode (no extra host capabilities), joins your tailnet, and serves `/` -> the app and `/ws` -> the realtime gateway over HTTPS (see `selfhost/tailscale/serve.json`).

**4. Point the app at the tailnet name.** Find the node's MagicDNS name (`docker compose -f compose.selfhost.yaml -f compose.tailscale.yaml logs tailscale`, or the admin console), then in `.env.selfhost` set both of these to it and re-up so browsers get them:

```bash
APP_URL=https://<your-node>.tailXXXX.ts.net
WEBSOCKET_URL=wss://<your-node>.tailXXXX.ts.net/ws
```

`APP_URL` is the CSRF origin allow-list and it is **not** optional here: left at the template's `http://localhost:3000`, it will not match the tailnet origin your friends browse from, and every state-changing request 403s with `Invalid request origin. CSRF protection triggered (expected http://localhost:3000).` while reads keep working.

**5. Invite your friends.** They install the Tailscale client, sign in, and accept your invite to the tailnet (or you share the specific node from the admin console). They open `https://<your-node>.tailXXXX.ts.net` in a browser.

Notes:

- Nothing is published to the public internet - no ports are opened. Tailscale connects outbound (UDP) and traverses NAT, so a home box behind a router works without port-forwarding.
- **If this host also has a public IP** (for example a cloud VM), the tailnet sidecar binds the app's `3000` to loopback but does not close the base stack's `0.0.0.0` publishes of `3001`/`8788`. Firewall those (see the checklist) or use Path B (Caddy) instead.
- **Published artifacts over the tailnet:** the app, chat, notebooks, and realtime run over the sidecar, but published artifact bundles derive their Content-Security-Policy from the `Host` header and `X-Forwarded-Proto`, and whether the sidecar's serve forwards those as the viewer needs is not verified. If a published `/p/` page fails to load its assets on the tailnet, use Path B (Caddy), which is verified correct on that header contract.
- **Prefer a host install?** Instead of the sidecar you can install Tailscale on the host (`curl -fsSL https://tailscale.com/install.sh | sh`, `sudo tailscale up`) and run `tailscale serve` yourself to proxy `/` to `127.0.0.1:3000` and `/ws` to `127.0.0.1:3001`. Same result, except that you must set `TRUSTED_PROXY_HOPS=1` yourself and keep `:3000` loopback-bound or firewalled (see "Client IP and trusted proxies"); run `tailscale serve --help` for the current flag syntax.

### Path A variant: Headscale (self-hosted tailnet, no Tailscale account)

Headscale is an open-source re-implementation of the Tailscale control server, bundled as an opt-in `headscale` profile (`compose.headscale.yaml` + `selfhost/headscale/config.yaml`). Your Tailscale clients join a tailnet coordinated entirely by you - no Tailscale account, no third party. The tradeoff: you run the control plane, and Tailscale clients require it over HTTPS, so Headscale needs a public HTTPS endpoint your clients (and off-network friends) can reach - the same public-reachability requirement as Path B, plus running this service. Use it when you specifically want a private mesh with no third party; use hosted Tailscale for less setup.

**1. Give Headscale a public HTTPS URL.** Set `server_url` in `selfhost/headscale/config.yaml` to your domain, then give it TLS: either enable its built-in Let's Encrypt (`tls_letsencrypt_hostname` in the config, publish 80/443) or front it with the Caddy proxy. HTTPS is required both for the embedded DERP relay and for clients to register.

**2. Bring it up** with the Tailscale sidecar as the joining client:

```bash
docker compose -f compose.selfhost.yaml -f compose.tailscale.yaml -f compose.headscale.yaml \
  --env-file .env.selfhost --profile tailnet --profile headscale up -d
```

**3. Create a user and a reusable pre-auth key:**

```bash
docker compose -f compose.selfhost.yaml -f compose.headscale.yaml exec headscale headscale users create b4m
docker compose -f compose.selfhost.yaml -f compose.headscale.yaml exec headscale headscale preauthkeys create -u b4m --reusable --expiration 24h
```

**4. Point the sidecar at your Headscale** in `.env.selfhost`, then re-up:

```bash
TS_AUTHKEY=<the pre-auth key from step 3>
TS_EXTRA_ARGS=--login-server=https://<your-headscale-domain>
```

Set `APP_URL` and `WEBSOCKET_URL` to the node's tailnet name as in Path A - the CSRF allow-list applies here identically. Friends install the Tailscale client and run `tailscale up --login-server=https://<your-headscale-domain>` with a pre-auth key you issue them. The published-artifact CSP caveat from Path A applies here too.

### Path B: public domain with the bundled Caddy proxy

For a real public address, the repo ships an opt-in Caddy reverse proxy (`compose.caddy.yaml` + `selfhost/caddy/Caddyfile`) that terminates TLS with automatic certificates and proxies to the app and the realtime gateway.

**1. Point DNS at your host.** Create an `A` record (and `AAAA` if you have IPv6) for your domain, for example `chat.example.com`, pointing at the host's public IP. No domain to spare? Use a free wildcard-DNS host that maps a name to your IP - `<your-public-ip>.sslip.io` (or `nip.io`) resolves to that IP and is a real hostname Caddy can get a Let's Encrypt cert for, so `B4M_DOMAIN=<your-public-ip>.sslip.io` works with no registrar.

**2. Open only 80 and 443.** Caddy needs 80 for the ACME certificate challenge and the HTTP-to-HTTPS redirect, and 443 for HTTPS. Everything else stays on loopback / the compose network. (The override binds the app/ws/chatcompletion host ports to `127.0.0.1` for you; still keep a cloud security group allowing only `80`/`443` as defense in depth.)

**3. Set the exposure env vars** in `.env.selfhost` (see `selfhost/env-additions.txt` for the full copy-pasteable block). At minimum:

```bash
B4M_DOMAIN=chat.example.com
APP_URL=https://chat.example.com
WEBSOCKET_URL=wss://chat.example.com/ws
```

`APP_URL` is the CSRF origin allow-list and must be the public `https` origin, not the container address: left at the template's `http://localhost:3000` it cannot match the origin your visitors browse from, so every state-changing request 403s with `Invalid request origin. CSRF protection triggered (expected http://localhost:3000).` while reads keep working.

The `WEBSOCKET_URL` path must be `/ws` to match the Caddyfile route: the browser uses `WEBSOCKET_URL` verbatim (plus a `?ticket=` query), and Caddy proxies `/ws` to the ws gateway, which accepts the upgrade on any path. No app-side change is needed.

**4. Bring the stack up with the `proxy` profile:**

```bash
docker compose -f compose.selfhost.yaml -f compose.caddy.yaml \
  --env-file .env.selfhost --profile proxy up -d
```

Caddy provisions a Let's Encrypt certificate for `B4M_DOMAIN` on first start (this needs port 80/443 reachable and DNS resolving correctly), then serves `https://chat.example.com`. Certificates persist in a named volume, so restarts do not re-request them. You can stack other profiles too, for example `--profile proxy --profile ollama`.

**5. Verify.** From a second machine, browse to `https://chat.example.com` and run the `nmap` check from the checklist (expect only 80/443 open). Watch Caddy if a cert does not appear:

```bash
docker compose -f compose.selfhost.yaml -f compose.caddy.yaml logs -f caddy
```

**Optional: expose the completions API / CLI publicly.** By default only the web app is reachable; the low-level `/api/ai/v1/completions` endpoint and the session turns endpoint `/api/v1/turns` (both served by the `chatcompletion` container) stay internal. If you want the CLI or a third-party API client to reach your stack from outside, add this route **inside** the existing site block in `selfhost/caddy/Caddyfile`, before the catch-all `handle { reverse_proxy app:3000 }` (the commented sample at the bottom of the file), and change `CHAT_COMPLETION_PUBLIC_URL` to `https://chat.example.com` in `.env.selfhost`:

```caddyfile
@completions path /api/ai/v1/completions /api/v1/turns
handle @completions {
	reverse_proxy chatcompletion:8080
}
```

It must be a `handle` block, like the `/ws` route: a bare `reverse_proxy @completions` loses to the catch-all `handle`, and the path 404s from the app. Caddy reads the file only at startup, so recreate it afterwards (along with `app`, which reads `.env.selfhost`): `docker compose -f compose.selfhost.yaml -f compose.caddy.yaml --env-file .env.selfhost --profile proxy up -d --force-recreate caddy app`.

**Running on a non-standard port (80/443 already in use).** The standard 80/443 above is recommended whenever it is available - it gets an auto-renewing trusted cert with no browser warning. If another service already owns 80/443 on this host (or your router forwards them elsewhere), you can run Caddy on a spare port instead, with a cert tradeoff: Let's Encrypt's HTTP-01 and TLS-ALPN-01 challenges only answer on the standard 80/443 of the domain's IP, so on a spare port you cannot get an auto cert that way.

1. Forward a spare external port to this box (for example external `8443` -> host `8443`).
2. In `selfhost/caddy/Caddyfile` change the site address from `{$B4M_DOMAIN}` to `{$B4M_DOMAIN}:8443`, and in `compose.caddy.yaml` publish `8443:8443` instead of `80:80`/`443:443`. Set `WEBSOCKET_URL=wss://<host>:8443/ws`.
3. Get a cert one of two ways:
   - **Self-signed** (`tls internal` in the Caddyfile): works immediately and is a valid secure context (the app loads), but every visitor gets a one-time browser warning. Fine for personal use, not for sharing widely.
   - **A real trusted cert via the ACME DNS-01 challenge**, which validates over a DNS record instead of a port and so works on any port. This needs a domain whose DNS provider Caddy has an API module for (see Caddy's `tls`/`acme_dns` docs); the `sslip.io` shortcut does not support DNS-01.

### What the bundled Caddy proxy does and does not do

It **does**: run Caddy on 80/443, obtain and renew TLS certificates automatically, proxy HTTPS to the app and (on `/ws`) to the realtime gateway, forward the original `Host` header and set `X-Forwarded-Proto=https` (which the published-artifact viewer needs to build the correct Content-Security-Policy origin), and rebind the app/ws/chatcompletion host ports to loopback so only Caddy is publicly reachable. It also sets `TRUSTED_PROXY_HOPS=1` on the app so per-IP rate limits key on the visitor's address (which Caddy writes into `X-Forwarded-For`) rather than on Caddy's own container IP.

It **does not**: enable Mongo authentication, change your MinIO credentials, configure SMTP, add application-level access control beyond the app's own invite-only sign-up, or replace a firewall. Do those yourself per the checklist. If you swap in your own reverse proxy instead of the bundled one, you must forward the original `Host` header and set `X-Forwarded-Proto=https`, and proxy both the app and the ws gateway (upgrading the WebSocket), or realtime and published artifacts will break.

### Client IP and trusted proxies (`TRUSTED_PROXY_HOPS`)

Per-IP rate limits (sign-in codes, unauthenticated endpoints), the SSO failure log behind the IP blocklist, and the auth, session, API-key and integration audit records all key on the client IP. On self-host the app **ignores every forwarding header by default** - `X-Forwarded-For`, `X-Real-IP`, `True-Client-IP`, `CF-Connecting-IP`, `CloudFront-Viewer-Address` and the rest - because with nothing in front to overwrite them, any client can forge a fresh "source IP" per request and walk straight past those limits. It uses the TCP peer address instead.

Behind a reverse proxy that peer is the proxy, so every visitor would share one rate-limit bucket. Tell the app how many proxies sit in front of it:

| Setup                                                         | `TRUSTED_PROXY_HOPS`                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No proxy (direct `:3000`)                                     | unset (or `0`) - on Docker Desktop (macOS/Windows) published ports arrive from the Docker gateway, so every client still shares one bucket                                                                                                                                                                                                   |
| Tailscale sidecar (Path A, including the Headscale variant)   | `1` - set for you by `compose.tailscale.yaml`, which also binds the app port to loopback; hops=1 trusts only the rightmost `X-Forwarded-For` entry, which `tailscale serve` (Go `httputil.ReverseProxy` in Rewrite mode) sets to the tailnet peer's address. This follows from serve's proxy design and has not been tested end to end here. |
| Bundled Caddy (`compose.caddy.yaml`)                          | `1` - set for you                                                                                                                                                                                                                                                                                                                            |
| Your own single proxy (nginx, Traefik, a cloud load balancer) | `1`                                                                                                                                                                                                                                                                                                                                          |
| Kubernetes chart via `kubectl port-forward`                   | unset - every connection arrives from the pod's loopback, so users share one bucket; add `TRUSTED_PROXY_HOPS` under the chart's `config:` once you put an ingress in front                                                                                                                                                                   |
| A CDN or load balancer in front of your proxy                 | `2`, and the inner proxy must append to (not replace) `X-Forwarded-For`                                                                                                                                                                                                                                                                      |

With `N` hops the client IP is the `N`th `X-Forwarded-For` entry counted **from the right** - the one your outermost trusted proxy wrote - so anything a client prepends is ignored. Only `X-Forwarded-For` is read; every proxy you count must append to it. Caddy discards a client-sent `X-Forwarded-For` unless you configure its `trusted_proxies`, so a CDN in front of Caddy also needs `trusted_proxies` set in the Caddyfile. **Whenever `TRUSTED_PROXY_HOPS` is 1 or more, the app port must be reachable only through the proxy** (loopback-bound, as `compose.caddy.yaml` does, or firewalled): a client that reaches `:3000` directly supplies the whole `X-Forwarded-For` chain itself and can mint a new IP per request. Setting the value higher than your real proxy count lets clients spoof their IP the same way, and a value that is not a whole number stops the app from starting rather than guessing.

**Upgrading an existing install:** earlier releases read `X-Real-IP` / `X-Forwarded-For` on self-host without being told to, so an install behind its own nginx, Traefik or load balancer got per-client IPs with no setting. After upgrading it gets the proxy's address instead, and every user shares one bucket - the 16th distinct person to request a sign-in code within 15 minutes gets `429 Rate limit exceeded`. If you run your own reverse proxy, add `TRUSTED_PROXY_HOPS=1` (or your real hop count) to `.env.selfhost` before upgrading and recreate the `app` container. Bundled-Caddy and Tailscale-sidecar installs need nothing; `compose.caddy.yaml` and `compose.tailscale.yaml` set it. The Tailscale override now binds the app port to `127.0.0.1` with the Compose `!override` tag, which needs Docker Compose v2.24+ (`docker compose version`), so reach the instance over the tailnet URL rather than `http://<host>:3000` from another machine.

## What you get (and don't)

Self-host runs the open-core engine - notebooks, multi-LLM chat, agents, the Quest Master, the knowledge engine, and artifacts (including publishing and sharing artifact bundles - uploads proxy through the app, so MinIO stays internal). It includes **realtime streaming**: the `ws` gateway + `subscriber-fanout` services stream chat replies token-by-token and push live document updates (notebooks, sync) without a page refresh - the same WebSocket experience as the hosted app, with no AWS API Gateway. It also includes **background enrichment and offline RAG**: the `worker` service runs the queue consumers and scheduler, so notebook auto-naming, summaries, tagging, memento creation, research tasks, and automatic file chunking + embedding all work (embeddings can run fully offline via a local Ollama embedder - see "Offline RAG"). Known gaps today:

- **Image moderation on upload** - the hosted upload path checks images with AWS Rekognition; self-host skips that check (no AWS), so uploaded images are not content-scanned. When `ImageModerationEnabled` is on (the default) each upload still gets its type check as it lands: the bytes are sniffed, not the declared type trusted. A file is served once that resolves, within seconds.
- **Hosted-service features** - billing, entitlements, and premium overlays are not part of the open core; see the [open/closed boundary](./CONTRIBUTING.md#the-openclosed-boundary). Overlay mount points are empty in this repo and `pnpm install` behaves accordingly; the mechanism is documented under [premium overlays and the tracked lockfile](./CONTRIBUTING.md#premium-overlays-and-the-tracked-lockfile).
- **Python artifacts need internet** - the in-browser Python runtime (Pyodide) is fetched from a public CDN, so running a Python artifact needs internet unless you point `PYODIDE_BASE_URL` at a local mirror (see below).

### Python artifacts offline

Python artifacts execute in the browser via Pyodide (WebAssembly), fetched by default from the public jsDelivr CDN - so a fully air-gapped box cannot run them out of the box. To run them offline, mirror the Pyodide v0.25.1 "full" distribution on a server you control and set `PYODIDE_BASE_URL` in `.env.selfhost` to that base (a trailing slash is added automatically if you omit it). A cross-origin mirror must send permissive CORS headers; its origin is added to the app CSP automatically. See the `PYODIDE_BASE_URL` block in `.env.selfhost.example` for what to mirror. Leave it unset to use the CDN.

Need help? Ask in [Discussions](https://github.com/bike4mind/bike4mind/discussions).

### Batch reconciliation timing

The worker runs its existing stuck-batch reconciliation once at startup and at 05:00 UTC, independent of the host timezone. Startup before 05:00 does not consume that day's scheduled run. Startup after 05:00 waits until tomorrow for the next scheduled run; it does not replay missed days. Startup exactly at 05:00 coalesces with that scheduled slot.

Startup and scheduled reconciliation share one in-flight guard and shutdown drain budget. A scheduled slot that overlaps an active run is skipped, as is an immediate retry after failure. Clock checks occur at most 60 seconds apart: a delayed wake or forward clock jump coalesces missed slots into one run, with at most one scheduled invocation per UTC day in that process. A backward clock adjustment does not replay consumed days. The separate startup run can add one invocation. There is no persistent schedule history or coordination between multiple workers; run one worker for this schedule.

This changes only when `runStuckBatchSweep` runs. Its existing database updates, taxonomy queue/status effects and CloudWatch metric attempts remain unchanged; it is not a Mongo-only maintenance job. It does not enable the full hosted reconciliation handler or other hosted daily maintenance jobs.

### Agent execution service

Optional and opt-in, behind the `agent-executor` profile - a fresh install that doesn't opt in gets the rest of the app (chat, notebooks, everything else) with agent execution simply unavailable. Build the app and executor from the same revision when adopting the container agent transport:

```sh
docker compose -f compose.selfhost.yaml --env-file .env.selfhost build app agentexecutor
docker compose -f compose.selfhost.yaml --env-file .env.selfhost --profile agent-executor up -d
```

Uncomment `AGENT_EXECUTOR_SERVICE=http://agentexecutor:8080` in `.env.selfhost` and generate an `AGENT_EXECUTOR_INTERNAL_SECRET` with `openssl rand -hex 32`. Both services load the same `.env.selfhost`. The executor also requires `MONGODB_URI`, `AGENT_CONTINUATION_QUEUE`, the SQS endpoint/credentials, and the same model and storage settings as the app. Its internal port is not published on the host. Hosted deployments continue using their linked Lambda function when `AGENT_EXECUTOR_SERVICE` is absent.

**Upgrading an existing install:** `AGENT_EXECUTOR_SERVICE` and `AGENT_EXECUTOR_INTERNAL_SECRET` are new. An existing `.env.selfhost` predating this feature has neither set, and the `agentexecutor` container is behind the `agent-executor` profile, so `docker compose ... up -d` with your current command line brings the stack up exactly as before - the app is not gated on the executor's health. Skip the rest of this section and nothing changes. To adopt container agent execution, add the two variables above to your existing `.env.selfhost` and re-run `up -d` with `--profile agent-executor` as shown above.

The executor validates its required configuration at startup. `/health` is ready only after Mongo and the configured queue are reachable. Check it inside the service:

```sh
docker compose -f compose.selfhost.yaml --env-file .env.selfhost exec agentexecutor node -e 'fetch("http://localhost:8080/health").then(async r=>{console.log(r.status,await r.text());process.exit(r.ok?0:1)})'
```

HTTP acceptance means the invocation was handed to `agentContinuationQueue`; the same service consumes starts, permission/confidence resumes, continuations, and dispatched children. Queue persistence is required for broker recreation recovery. Each consumer takes one message, supplies a decreasing 13-minute execution budget, and leaves unsuccessful deliveries for redelivery after 16 minutes. `AGENT_EXECUTOR_CONCURRENCY` defaults to 8 (range 2-64), allowing child work alongside parents. Shutdown stops admission and waits up to 13.5 minutes; Compose allows 14 minutes.

An explicit HTTP authentication or payload rejection restores a paused resume for retry. A network failure or server error is ambiguous: accepted work may still execute, so its execution ID and state remain intact. Check that ID before starting another run. Abandoned-execution reconciliation is a separate requirement for a dispatch that never reached the queue, and for a process killed after claiming work. A healthy service alone does not prove successful execution; verify the persisted execution reaches `completed` with the expected result.

To verify the executor end to end, mint an API key (`b4m_live_...`) in the app with the `ai:generate` scope, or `ai:chat` plus `notebooks:write`, and run the check against your deployment. It starts an agent run, polls `GET /api/v1/agent-executions/{id}` for that execution ID, and passes only when the run reaches `completed` and its answer echoes a per-run token. A `failed` or `aborted` run fails the check and prints the run's `error`, even though a failed run also saves an error reply into the session:

```sh
BASE_URL=https://your-host B4M_API_KEY=b4m_live_... pnpm --filter @bike4mind/scripts smoke:selfhost-agent-run
```

It needs a working model provider credential (or local model) in `.env.selfhost`. Optional: `MODEL`, `RUN_TIMEOUT_MS` (default 300000), `POLL_INTERVAL_MS` (default 3000). `RUN_TIMEOUT_MS` bounds the whole check, including each request, and a failure after the run started prints its execution ID. Exit code 0 is pass, 1 is fail, 2 is bad configuration.

Rollback requires draining the executor first. Do not switch the app back to Lambda until queued `selfhost_invoke` messages have drained: that envelope belongs to the container transport.

### Daily credit-lot expiry

The worker reconciles credit-lot consumption and expires unassigned stale credits at 04:00 UTC, using the same sweep as the hosted cron. The shared sweep groups holders in 500-holder pages and isolates failures per holder. It requires MongoDB transactions; the supplied Compose Mongo runs as a replica set. Standalone Mongo fails closed without a nontransactional fallback. No model provider, CloudWatch or hosted database reconnect is invoked by the local task.

Each holder is read again inside its transaction, including retries. Balance deductions, expiry ledger entries and lot assignments commit together; a failed write rolls them all back. Concurrent attempts on the same holder retry from its fresh balance. An optional settledAt stamp distinguishes stale-run retirement from provisional live FIFO assignments. Refunds can lower unexpired assignments; once stamped, replay preserves the retired lot and its original stamp. Historical unmarked lots are recalculated from the current balance on their first stale run; no settlement is inferred from consumedAssigned and no backfill runs. Other successfully processed holders retain their committed results. After all holders have been visited, the scheduler catches a partial-failure error and logs the task as failed; no retry occurs until the next 04:00 UTC slot. The hosted handler retains its existing 200 response and per-holder counts. The sweep does not delete holders, lots or transactions.

There is no startup run. Starting after 04:00 waits until the next day; an exact-boundary start runs that slot. Delayed ticks coalesce missed days, and an active local run does not overlap. Shutdown waits within the worker's existing grace period; an interrupted holder transaction cannot commit partially. This schedule has no cross-worker scheduler lock, although per-holder transactions protect its accounting writes. A restart after today's boundary does not retry the missed daily slot.

### Daily lake health trends

The worker records health snapshots for active data lakes at 06:00 UTC, using the same bounded sweep as hosted deployments and without CloudWatch metrics. It does not run this sweep at startup. Starting after the daily boundary waits until the next day; a delayed timer runs only the latest due slot, with at most one scheduled attempt per UTC day. An overlapping run consumes the slot without starting another sweep. Shutdown waits up to the worker's existing 20-second grace period; a sweep still running then is abandoned. Completed lakes keep their snapshots, while unvisited lakes retain their older check timestamps and sort first at the next 06:00 UTC run. A restart after today's boundary does not retry that day's missed snapshots.

Snapshots upsert by lake and UTC day. Failed lakes are isolated and their attempted-check timestamp advances so they cannot starve other lakes. The existing 2,000-lake cap and five concurrent computations remain; these are count bounds, not cancellation of a hung database request. This job reports health only. It neither repairs content nor runs inconsistency detection: absent or stale stored inconsistency results remain absent or stale. Other hosted maintenance jobs are not enabled by this registration.

### Integration health checks

The worker probes Slack, GitHub and Atlassian reachability every five minutes with the same unauthenticated checks hosted deployments run, and stores each result in MongoDB for the admin Integration Health dashboard. It emits no CloudWatch metrics and does not probe at startup, so a fresh container waits one full interval. Stored checks become eligible for MongoDB TTL cleanup after 25 hours.

An install with no outbound HTTPS to `slack.com`, `api.github.com` or `api.atlassian.com` records those integrations as unhealthy on every run. Three consecutive failures open that integration's platform-wide circuit breaker, which blocks its callers: Slack message sends and updates return without sending, and GitHub and Atlassian MCP requests are refused as unavailable. Those integrations cannot work without that egress anyway, so there is no opt-out switch.

A successful probe taking more than five seconds is also recorded as unhealthy. Three consecutive slow probes can therefore open the same circuit breaker even while the provider still responds.

Probes use global `fetch`. If proxy support is added to an integration client, the probes must use equivalent proxy routing so a failed direct connection does not mark a working proxied integration as unavailable.

### Storage counter drift check

Every hour the worker compares each user's and organization's `currentStorageSize` counter with the bytes of the files charged to that owner, using the same sweep hosted deployments run. Self-host always runs it as a dry run: drift is recorded in MongoDB, and no counter is ever rewritten. One pass walks every owner across successive hourly ticks, completing when the last owner is visited (about a day on a typical install), and resumes from a cursor persisted in MongoDB, so a restarted worker continues the pass instead of starting it again. It sends no CloudWatch metrics, and the Slack drift alert posts only if a Slack webhook resolves: the LiveOps or default channel webhook in admin settings, or `SLACK_WEBHOOK_URL`. There is no run at startup.

### Drive lake re-sync poll

Every hour the worker enqueues each connected Google Drive folder that is due onto the Drive lake ingest queue, the same path the manual Re-sync button uses, so connected folders stay in sync without a click. A folder is due once it has not been polled for 6 hours, and each run enqueues at most 200, the longest-waiting first. It runs only while both the `EnableDataLakes` and `EnableDataLakeDrivePoll` admin settings are on, and does nothing otherwise. A connection that has not been fully re-walked in 24 hours is re-walked in full; the rest sync incrementally. There is no run at startup, and Drive push notifications are not used.

### Daily telemetry retention

The single worker removes `promptMeta.contextTelemetry` from eligible Quest records older than 90 days at 03:00 UTC. The existing hosted cleanup and local worker share the same 5,000-record batches and database writes. The cutoff is fixed once per run using UTC calendar days; the exact cutoff remains excluded. Conversation content and other prompt metadata remain intact.

There is no bootstrap run. Starting after 03:00 waits for the next day; starting exactly at 03:00 runs that slot. Delayed ticks coalesce missed days, active runs do not overlap, and shutdown waits within the worker's existing grace period. This remains a single-worker schedule, without a distributed lock or a promise to finish after shutdown grace expires.

Database failures reject the run. Successful earlier batches remain cleaned; the next scheduled run retries the remaining eligible rows. Repeating a completed cleanup makes no further changes. This does not delete Quests, remove every type of telemetry, or change the model's existing record-selection policy.

Focused tests use disposable Mongo, exact retention boundaries and an injected later-batch write failure. CI also runs the retention tests with `TZ=America/New_York` set before Node starts, covering a daylight-saving transition. They establish persisted application effects, not a Kubernetes deployment drill.

```sh
VITEST_MAX_WORKERS=2 pnpm --filter @bike4mind/workers test src/cron/telemetryCleanup.test.ts src/mongoTestTimeoutBudget.test.ts
VITEST_MAX_WORKERS=2 pnpm --filter @bike4mind/workers test src/selfhost/telemetryCleanup.test.ts
TZ=America/New_York VITEST_MAX_WORKERS=2 pnpm --filter @bike4mind/workers test:integration src/cron/telemetryCleanup.retention.e2e.test.ts
pnpm --filter @bike4mind/workers test src/selfhost/selfHostWorker.dst.test.ts
```

The last command covers the worker scheduler itself, not just this task. It switches the process to `America/New_York` at runtime and checks that daily UTC tasks keep their UTC slot across both transitions and across a restart, and that interval tasks restart their cadence from the moment the worker starts again.

## Daily API-key usage baselines

The single local worker calculates usage baselines at 02:00 UTC using the existing calculator and Mongo repositories. It processes keys whose stored status is active, using their own user's usage logs from the inclusive trailing 30-day window. It preserves the existing averages, common IPs/endpoints and UTC peak-hour calculation. Keys without usage are skipped; existing baselines on skipped or inactive keys remain unchanged. This does not change key authorization, expiry enforcement or rate limits.

There is no bootstrap run. A start after 02:00 waits until the next day; an exact 02:00 start runs that slot. Delayed ticks coalesce missed days, active runs do not overlap, and shutdown uses the existing bounded worker grace period. There is no distributed scheduling lock or completion guarantee beyond that grace period.

A failed key does not prevent processing the others. The local task rejects after any per-key errors so the worker records a failed run, then retries on the next daily slot. Global query failures also reject. Successfully persisted baselines remain intact; failed writes leave their prior baseline for retry. The hosted adapter keeps its existing success/error responses and per-key counts.

Verification exercises the actual calculator and disposable Mongo, including user/key isolation, time boundaries, repeat results and write-failure recovery. This is application-level proof, not a Kubernetes deployment drill.

```sh
VITEST_MAX_WORKERS=2 pnpm --filter @bike4mind/workers test src/cron/apiKeyBaselineCalculation.test.ts src/selfhost/apiKeyBaselineCalculation.test.ts src/mongoTestTimeoutBudget.test.ts
VITEST_MAX_WORKERS=2 pnpm --filter @bike4mind/workers test:integration src/cron/apiKeyBaselineCalculation.e2e.test.ts
```

## Notebook submission errors

The notebook curation endpoint requires the configured local event queue to accept each start event. A missing queue URL or rejected enqueue reaches the API's existing error response instead of returning 202. The requirement is per call: the background session groomer publishes the same event with the default best-effort delivery, as do all other background enrichment events. The hosted publisher contract is unchanged.

A 202 response establishes broker acceptance only; export completion is recorded later by the curation consumer. No pending job row is created by the submission endpoint; job IDs exist only in the request/event payload at this stage.

Batch submission is not atomic. If one enqueue fails after another succeeds, the API returns an error while the accepted event remains queued. A lost acknowledgement can likewise leave accepted work behind. Retrying creates new submission IDs; this change does not promise rollback, deduplicated retries or exactly-once processing.

## Permanent data-lake cleanup

The local worker consumes `dataLakeCleanupQueue` one message at a time. Configure `DATA_LAKE_CLEANUP_QUEUE` and its `DATA_LAKE_CLEANUP_QUEUE_DLQ` from `.env.selfhost.example`, then recreate the broker with the updated `elasticmq.conf`. Keep the broker's retained volume. The source queue redrives to its dedicated dead-letter queue after three deliveries; this consumer does not use the worker's default exhausted-message deletion policy. Other queues retain their existing policies.

Run exactly one local worker. This path does not implement a distributed execution lease. A cleanup can take longer than the hosted twelve-minute visibility window, so the consumer renews that window every minute until dispatch settles. A renewal failure prevents acknowledgement, even if the cleanup subsequently completes; replay is idempotent. Shutdown waits only for the existing bounded grace period; it does not guarantee a full cleanup drain. If the process exits during cleanup, recovery relies on same-generation replay after visibility expires. Before maintenance or replay, verify the previous worker process has stopped, and do not start a second worker against the same queue.

Cleanup atomically marks its exact purge generation as started before destructive effects. A failed enqueue may release an unstarted claim to the deleted list, but retains its identity so a delayed acknowledgement cannot bypass a newer request. Started cleanup stays `purging` after failure and cannot be restored. Restores performed by this version rotate the generation so delayed keyed and unkeyed legacy messages cannot destroy a subsequently deleted lake; restores completed before this version are not retroactively fenced. Legacy messages are admitted only while the lake has no keyed generation. Stale generations are refused without destructive effects; an already-started matching generation can resume after its own cleanup removed the manager grants, including legacy unkeyed work only while the stored generation remains unkeyed. Missing claims on keyed generations and different claims still require authorization.

Stored objects are deleted before their file rows. Chunks are deleted in batches of at most 1,000, retaining the file row as a retry locator. The final transaction re-reads a bounded chunk set and commits it with the file row; an overflow returns to batch cleanup. This covers chunks committed before that transaction, not arbitrary ingestion after cleanup commits. Earlier batches can remain deleted after a failure; replay removes the remainder. Mongo must support transactions; the supplied Compose Mongo runs as a replica set. Optional connector, memory and retrieval-index cleanup retain their existing dependencies and failure behavior.

### Explicit dead-letter replay

Inspect and correct the failure before replaying one selected message. Preserve its complete body, including `purgeClaimId` and actor; do not create a new claim or manually mark a partly purged lake as deleted. A generation refused after restore or a newer purge is deliberately not replayable as the old request. The existing hosted DLQ admin UI is not newly wired for local queues by this change.

With the previous worker stopped, use an endpoint and queue URLs reachable from the machine running these commands. This example receives one message, copies its original body to the source, and removes the dead-letter copy only after an accepted send. A failed send leaves the original available after its visibility timeout. Lost send acknowledgements can create a duplicate; the same-generation recovery checks still apply.

```sh
(
set -e
aws --endpoint-url "$AWS_ENDPOINT_URL_SQS" sqs receive-message --queue-url "$DATA_LAKE_CLEANUP_QUEUE_DLQ" --max-number-of-messages 1 --visibility-timeout 60 > cleanup-replay.json
jq -e '.Messages | length == 1' cleanup-replay.json
jq -r '.Messages[0].Body' cleanup-replay.json > cleanup-body.json
aws --endpoint-url "$AWS_ENDPOINT_URL_SQS" sqs send-message --queue-url "$DATA_LAKE_CLEANUP_QUEUE" --message-body file://cleanup-body.json &&
  aws --endpoint-url "$AWS_ENDPOINT_URL_SQS" sqs delete-message --queue-url "$DATA_LAKE_CLEANUP_QUEUE_DLQ" --receipt-handle "$(jq -r '.Messages[0].ReceiptHandle' cleanup-replay.json)"
)
```

Resume the single worker and verify the lake, file rows, chunks and exact stored objects are gone; another lake's objects must remain. Keep the payload private. Queue emptiness alone does not establish completed cleanup.

Focused verification:

```sh
pnpm --filter @bike4mind/database test src/models/ai/DataLakeModel.purge.test.ts src/models/content/FabFileModel.cleanupTransaction.test.ts
pnpm --filter @bike4mind/services-core test src/dataLakeService/cleanupDeletedDataLake.test.ts
pnpm --filter @bike4mind/workers test src/selfhost/dataLakeCleanupQueue.test.ts
pnpm --filter @bike4mind/workers test src/queueHandlers/dataLakeCleanup.test.ts
# Requires an isolated loopback MinIO, a disposable bucket, and test AWS credentials.
CLEANUP_TEST_S3_ENDPOINT=http://127.0.0.1:19000 CLEANUP_TEST_S3_BUCKET=cleanup-test pnpm --filter @bike4mind/workers test:integration src/queueHandlers/dataLakeCleanup.e2e.test.ts
```

The external-service suite skips when its explicit endpoint/bucket are absent. The always-on `dataLakeCleanup.recovery.e2e.test.ts` runs the real handler and replica-set Mongo with controlled storage and existing connector/memory-key test boundaries, including grant-removal recovery and transactional rollback. Mongo fencing and bounded-batch crash tests also run independently. These are application-level controls, not current Kubernetes deployment acceptance.

### Daily lexical inconsistency sweep

The single worker runs the existing deterministic inconsistency scan at 04:00 UTC. It reads active lakes and writes findings for human review; it does not change source documents or invoke a model. There is no startup run: starting after 04:00 waits until tomorrow, while starting exactly at 04:00 runs that slot. A delayed wake coalesces missed days into one run. The worker prevents overlapping runs and waits within its existing shutdown grace period; it does not provide distributed coordination or guarantee completion beyond that grace period.

The shared scan retains the limits and between-page time budget defined in `apps/workers/src/cron/lakeInconsistencySweep.ts`. Attempted lakes are stamped for fairness even on failure. Findings use stable identities, and dismissed findings stay dismissed. A finding-write failure withholds a fresh summary timestamp; the next scheduled pass can retry. A failure in one lake does not abort the others. The local sweep emits no CloudWatch metrics; the hosted cron retains its run and outcome metrics.

Verification uses the actual lexical algorithm and disposable Mongo, asserting persisted source excerpts, finding identity, dismissals, summary timestamps and recovery after injected write failures. This establishes application behavior, not a Kubernetes deployment drill. Model-driven inconsistency detection remains a separate queue workflow.

```sh
VITEST_MAX_WORKERS=2 pnpm --filter @bike4mind/workers test src/cron/lakeInconsistencySweep.test.ts src/mongoTestTimeoutBudget.test.ts
VITEST_MAX_WORKERS=2 pnpm --filter @bike4mind/workers test src/selfhost/lakeInconsistencySweep.test.ts
VITEST_MAX_WORKERS=2 pnpm --filter @bike4mind/workers test:integration src/cron/lakeInconsistencySweep.e2e.test.ts
```

## Local notebook curation

The worker routes notebook start events to the notebook queue and consumes one curation job at a time. The default transcript export uses the existing curation service without a model. Executive summaries still require a configured operations model; transcript verification does not establish summary-provider availability.

Notebook worker startup requires `NOTEBOOK_CURATION_QUEUE_DLQ` and verifies that the source queue redrives after three deliveries to that configured queue's actual ARN. Missing, malformed or mismatched redrive, or an attribute lookup failure, logs an error and disables only notebook consumption for that worker process; unrelated queues and scheduled jobs still start. Correct the configuration or broker availability and restart the worker to retry admission. Persisted queue attributes require explicit verification and repair; updating the configuration file does not migrate them. If a later delivery exceeds three attempts, it is retained without running curation again; repair broker redrive and replay the unchanged job body. The worker never substitutes local deletion for dead-letter retention.

Curation uses a cooperative ten-minute budget and renews the fifteen-minute message visibility while the handler is active. The budget prevents starting subsequent persistence stages after expiry; it does not cancel an in-flight database, model or storage request. Run a single worker. Shutdown retains the existing bounded drain period, not an unlimited completion guarantee.

Prepared object keys include the job identity and the digest of the actual artifact bytes. A Mongo transaction commits the file row, session cache/link, credit deduction and completion receipt together. Duplicate deliveries within the receipt retention window reuse the committed result without another debit. Completion-notification failure does not reverse the persisted result. The existing completion-receipt retention is fourteen days; this does not promise indefinite deduplication.

Object storage is outside the Mongo transaction. A failed attempt without a receipt retains its content-hashed object, because deleting it could race another attempt using the same key. Identical transcript bytes reuse the key; generated summaries can differ between attempts and leave multiple unreferenced objects. A differing loser object is removed best-effort after a winning receipt is visible. A process crash can leave an unreferenced object; this change does not provide an orphan-object sweeper.

The notebook queue uses broker redrive after three failed deliveries; the shared local event queue preserves five attempts before redrive. The latter retains failed messages for all enabled local application-event handlers; intentionally ignored notification/telemetry event types remain ignored. Replay only after resolving the cause, retaining the original job identity. Queue acceptance is not export completion. The endpoint retains its per-call required-acceptance policy described above.

Verification includes the notebook curation service the API route calls (`startNotebookCuration`), both local queues, actual event and queue handlers, transcript generation, Mongo records and readable MinIO bytes. Authentication middleware and WebSocket delivery are controlled test boundaries. Tests also cover transactional rollback, concurrent result selection, completed replay and failure after commit. This is not a Kubernetes or external model-provider drill.

The live test calls that service directly, so route validation and the 401 stay with the route tests (`curate.e2e.test.ts`); it does not go through an HTTP server, and its restart check creates another worker instance, not another container. It also verifies native dead-letter retention and replay after second-hop enqueue failure and actual missing-bucket errors. Use disposable services and predeclare `notebookEvents` / `notebookEventsDLQ` and `notebookCurationQueue` / `notebookCurationQueueDLQ`, with event redrive count five and notebook redrive count three. Supply their local endpoints, queue URLs and fixture credentials through the environment; the MinIO fixture bucket is `notebook-proof`. These tests write fixture objects and must not target production services.

```sh
VITEST_MAX_WORKERS=2 pnpm --filter @bike4mind/workers test src/selfhost/eventDispatch.test.ts src/selfhost/notebookCurationQueue.test.ts
VITEST_MAX_WORKERS=2 pnpm --filter @bike4mind/workers test:integration src/selfhost/notebookCurationCommit.e2e.test.ts
# Also set AWS_ENDPOINT_URL_SQS, AWS_ENDPOINT_URL_S3, AWS_REGION and fixture AWS credentials.
B4M_SELF_HOST=true NOTEBOOK_LIVE_PROOF=true SELF_HOST_EVENT_QUEUE=http://127.0.0.1:29324/000000000000/notebookEvents NOTEBOOK_QUEUE_URL=http://127.0.0.1:29324/000000000000/notebookCurationQueue VITEST_MAX_WORKERS=2 pnpm --filter @bike4mind/workers test:integration src/selfhost/notebookCurationLive.e2e.test.ts
```

For operational replay, use the configured broker endpoint to receive the failed message from `notebookCurationQueueDLQ` or `selfHostEventQueueDLQ`, resolve the failure, send its unchanged body to the corresponding source queue, then delete the dead-letter message only after that send succeeds. Preserve `curationJobId`; submitting the API again creates a different job and is not the same replay guarantee.

### Quest exports

The hosted queue configuration uses `dlq.retry: 2` and eleven-minute visibility; the local broker uses `maxReceiveCount: 3` and fifteen-minute visibility.

`QUEST_EXPORT_QUEUE` and `QUEST_EXPORT_QUEUE_DLQ` enable the local quest-export consumer. It handles both existing payload types: QuestMaster ZIP exports and organization feedback summaries. Summary authorization and model requirements are unchanged. A plain ZIP can complete without its optional executive summary; an organization feedback summary still requires its configured model.

Startup verifies that the source queue redrives to the configured DLQ after three deliveries. Missing or incorrect redrive disables only this consumer. The singleton worker receives one job at a time, exposes a ten-minute cooperative budget, and renews its 900-second visibility every minute while dispatch remains in flight. Budget checks yield between stages; they do not cancel a hung storage or provider call. Failed dispatch or a final failed visibility renewal leaves the message unacknowledged. A later successful renewal allows acknowledgement after dispatch succeeds, but does not prove that the earlier visibility lease never lapsed; delivery remains at least once. Notebook curation shares this renewal behavior. Delivery-count overflow is refused rather than silently deleted.

Plain export artifacts use the requesting user, plan and export job ID as their stable identity. A replay rechecks plan access and reuses an existing ZIP even after midnight or a goal edit. A metadata lookup failure emits the existing failed progress status even when the queue will retry; a later successful attempt can still deliver the download. Only a definitive missing-object response allows generation; metadata permission/network failures and failed download notification remain retryable. The hosted dispatcher shares this new key scheme. Already-created legacy date/goal-named artifacts are not migrated: replay after an upgrade may generate a new scoped artifact and leave the legacy object. There is no durable plain-export receipt or concurrent exactly-once guarantee: a failure before artifact upload, or competing workers, can repeat model work. Organization summaries retain their existing persisted completion, active-window release and completed-replay behavior.

Docker-independent verification: `VITEST_MAX_WORKERS=2 pnpm --filter @bike4mind/workers test:integration src/queueHandlers/questExport.recovery.e2e.test.ts` uses disposable Mongo, actual ZIP serialization and access filtering, with storage, websocket and inference edges controlled. It checks permitted markdown/image bytes, excluded data, upload/notification recovery and organization-summary completion/replay. Unit tests cover enqueue rejection, metadata failures, midnight replay, redrive admission and ACK retention. Current live ElasticMQ/MinIO, selected Kubernetes deployment and external provider execution are not verified by these tests.

### Account data exports

`ACCOUNT_DATA_EXPORT_QUEUE` and `ACCOUNT_DATA_EXPORT_QUEUE_DLQ` enable the self-service "download your data" export offered in Settings. The worker writes a zip under the FabFile bucket's `exports/` prefix, so the same one-day MinIO lifecycle rule that expires notebook exports removes it, and emails the user a link to `APP_URL/account-data-export/<id>`. That page asks the API for a five-minute download link and refuses exports older than 24 hours. Without the queue variables the request endpoint answers 500 and nothing is queued; outgoing email must be configured for the link to arrive.

The consumer uses the same redrive admission, one-at-a-time receive, 900-second visibility renewal and ten-minute cooperative budget as quest exports. The worker reads the generated-images bucket as well as the FabFile bucket, copying images generated in notebooks under `images/`. It stops building notebooks once two thirds of the time before the last five minutes is used, and file bytes, generated images and artifacts five minutes before it ends, listing what is left in `notebooks/index.json`, `files/index.json` and `artifacts/index.json` as omitted, so a very large account can receive a partial export. A redelivery after the upload only re-sends the email.

### Admin data subject erasure

`ACCOUNT_ERASURE_QUEUE` and `ACCOUNT_ERASURE_QUEUE_DLQ` enable the admin data subject erasure, which runs the account purge for one user at once instead of waiting for the daily account deletion sweep. The consumer uses the same redrive admission, one-at-a-time receive and visibility renewal as account data exports.

## Kubernetes evaluation package

For an independent package using the current application and worker entrypoints, see [the Kubernetes self-host guide](selfhost/kubernetes/README.md). It runs on portable Kubernetes, including EKS, with retained database/object/queue volumes and explicit image references. It is an evaluation deployment; complete workflow parity and production readiness remain separate validation work.

### Background capability inventory guard

The scripts unit suite checks hosted background triggers against
`packages/scripts/src/selfhostParityPolicy.ts`. It is a static wiring guard: it parses
source without running SST, and proves nothing about runtime behaviour. New or changed
declarations, stale policy entries and changed mapped local registrations require review.
Mapped imports must resolve; boot-path checks are syntactic inside `main` and registered
callbacks, not proof that runtime gates are enabled. It includes disabled/conditional
schedules, shared function targets and dead-letter infrastructure; a DLQ is not another
application workflow.

Covered shapes (inventory kind in brackets):

- `sst.aws.Queue` and `aws.sqs.Queue` with their `subscribe()` consumers (`queue`)
- `sst.aws.Cron`, including shared Function `job` targets (`schedule`)
- `sst.aws.Bus` `subscribe()` / `subscribeQueue()` (`event`)
- bucket `notify()` notifications to a Function or queue (`notification`)
- `aws.cloudwatch.EventRule` with its `aws.cloudwatch.EventTarget`s (`eventRule`); a target that is a
  not-covered storage resource such as a log group delivers to no function
- `aws.ses.ReceiptRule` (`sesRule`)
- `aws.cloudwatch.LogSubscriptionFilter` (`logSubscription`)
- `aws.sns.TopicSubscription` and `sst.aws.SnsTopic` `subscribe()` (`snsSubscription`)
- standalone `sst.aws.Function` that no covered trigger targets and that has no `url` (`function`)
- `sst.aws.Service` (`service`)

A Function that a covered trigger delivers to is inventoried under that trigger. A declaration
built inside a named factory with a computed name (for example one log subscription per log
group) is identified by its factory site; computed queue and schedule names fail, because
local registrations are matched by that name. The exception is the queue pairs packages declare
in `b4mContributions.infraResources`: their constructors are listed by name expression in
`DATA_NAMED_QUEUES` and skipped, since self-host does not provision contributed queues.

Not covered: every other `sst.aws.*` / `aws.<ns>.*` constructor must be listed, with a one-line
reason, in the `NOT_COVERED` constant in `packages/scripts/src/selfhostParityInventory.ts`
(HTTP Functions, web/router/WebSocket surfaces, CDN origin request policies, topics and buses whose subscriptions are
covered, the request/response callable function runtime Lambda and its function-data bucket, alarms, dashboards, outbound SES metric destinations, IAM roles and policies, KMS keys and aliases, Secrets Manager secrets and
their resource policies, log groups and their resource policies, deploy-time invocations, network and WAF plumbing,
and infrastructure contributed by private overlays). A constructor that is neither covered nor
listed fails the guard.

Run the focused guard with:

```bash
pnpm --filter @bike4mind/scripts test:repo src/selfhostParityInventory.repo.test.ts
```

A failing guard reports the declaration identity, current declaration/local fingerprint
and changed AWS signals. Inspect the corresponding infra declaration, referenced cadence
and stage gates, selected registration/route and its imports before updating the policy.
Copy the reported fingerprint only after that review; keep the gap linked to its capability's
roadmap epic, or a reviewed wiring mapping. Do not automatically regenerate the policy to
clear CI. Fingerprints follow referenced handler, job, schedule, stage, link and permission
inputs but not environment, logging, VPC or sizing option values, so adding a key to a shared
environment constant does not invalidate every entry.

Review each changed record before updating its fingerprint. `portable` means checked
registration or routing only: it proves the mapped local symbol exists and is reachable from
`main`, not that it is behaviourally equivalent to the hosted handler. Required
resource/provider configuration and outcome proof remain separate. `pending` is a gap or
capability decision linked to a shared roadmap epic (one for schedules, one for every other
kind), not a per-gap issue. A
`pending` queue or schedule that a self-host file now registers under the hosted name is
reported as `Gap now has local wiring - review`. `excluded` records carry a one-line reason
that the guard requires. Dead-letter infrastructure is excluded as a separate workflow, but
still requires the associated consumer's broker configuration and recovery proof. A schedule
that only serves the hosted deployment (production analytics, hosted announcements, hosted
cloud-account scans, hosted error triage) is excluded as not applicable to a portable
deployment, and needs no local registration.

A hosted handler whose source file is missing fails the guard by name and path. The only
accepted absence is a handler generated from a private overlay into the gitignored
`apps/client/server/premium-generated/` directory.

AWS signals cover known exclusive hosted permissions and direct handler SDK imports.
They are review flags, not proof that AWS is required: a configured provider or portable
adapter can satisfy the capability. Compatible S3/SQS SDK use is not flagged as exclusive.
The guard does not analyze arbitrary transitive dependencies or discover every application
feature. Unsupported dynamic declaration names/options fail rather than disappear.
Passing this static guard does not prove browser workflows, runtime configuration,
retry/recovery behavior, actual timed effects or production parity.
