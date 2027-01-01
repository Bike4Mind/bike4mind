// brand externalized
import { getBrandName } from '@client/config/general';
import {
  API_KEY_RATE_LIMIT_DEFAULTS,
  API_KEY_RATE_LIMIT_HEADER_NAMES,
  API_KEY_RATE_LIMIT_HEADERS,
  FREE_TIER_DAILY_CREDIT_HEADER_NAMES,
  FREE_TIER_DAILY_CREDIT_HEADERS,
  MAX_REQUEST_ID_LENGTH,
} from '@bike4mind/common';
import type { ApiKeyScopeOption } from '@bike4mind/server-utils/app/constants/apiKeyScopes';

// Generated from the same catalog the New-Key modals offer, so the table can't drift from
// what a user can actually select. A literal `|` would split a GFM table cell.
export const renderScopeTableRows = (scopes: ApiKeyScopeOption[]): string =>
  scopes.map(scope => `| \`${scope.value}\` | ${scope.description.replaceAll('|', '\\|')} |`).join('\n');

/**
 * `baseUrl` is the deployment's origin, so the examples are runnable as copied. `scopes` is the
 * viewer's generic scope list (useGenericApiKeyScopes), so premium scopes are hidden from viewers without Opti access.
 */
export const getApiReferenceContent = (baseUrl: string, scopes: ApiKeyScopeOption[]): string => `
# ${getBrandName()} API Reference

API reference for ${getBrandName()}, a cognitive workbench platform. All endpoints are served from \`${baseUrl}\`.

> **Scope of this page.** Internal and admin endpoints are intentionally not documented here.
> Public endpoints are documented in the generated, contract-driven docs at
> [/api/v1/docs](/api/v1/docs).
> What remains below is prose with no generated counterpart plus a few endpoint sections still
> waiting to be migrated.

---

## Authentication

${getBrandName()} supports two authentication methods: JWT bearer tokens and API keys.

### JWT Bearer Token

Include the token in the \`Authorization\` header:

\`\`\`
Authorization: Bearer <access_token>
\`\`\`

| Token Type | Lifetime | Description |
|------------|----------|-------------|
| Access Token | 30 minutes | Short-lived token for API requests |
| Refresh Token | 30 days | Used to obtain new access tokens |

**Obtaining tokens:** sign in through the product (passwordless email code or an OAuth provider).
\`POST /api/auth/refreshToken\` exchanges a refresh token for a new access token.

Browser clients never receive the refresh token in a response body: it is set as an
\`HttpOnly; Secure; SameSite=Strict\` cookie scoped to \`/api\`, and \`POST /api/auth/refreshToken\`
reads and rotates it from there. Non-browser clients (CLI, OAuth authorization-code and device
flows) get the refresh token in the response body and send it back the same way.

### API Key Authentication

API keys use the \`b4m_live_\` prefix. Send one as a bearer token:

\`\`\`
Authorization: Bearer b4m_live_xxxxx
\`\`\`

The legacy \`X-API-Key: b4m_live_xxxxx\` and \`Authorization: ApiKey b4m_live_xxxxx\` forms are still accepted.

**Managing API keys:**

| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | /api/user-api-keys | List your active API keys (add \`?includeDisabled=true\` to also return revoked ones) |
| POST | /api/user-api-keys | Create a new API key (scopes are checked against the caller's own, see Scopes below) |
| POST | /api/api-keys/create | Create a new API key |
| POST | /api/user-api-keys/[id]/rotate | Rotate an existing key (an API-key caller may only rotate a key whose scopes it already holds - see Scopes below) |
| POST | /api/user-api-keys/[id]/revoke | Revoke a key |
| POST | /api/api-keys/[id]/set-active | Activate/deactivate a key |
| DELETE | /api/api-keys/[id]/delete | Delete a key |

### Scopes

API keys can be scoped to limit access. Available scopes:

| Scope | Description |
|-------|-------------|
${renderScopeTableRows(scopes)}
| \`admin:*\` | Full admin access (superuser only; provisioned out of band, not selectable when creating a key) |

An API-key caller can't escalate through key management: creating a key via
\`POST /api/user-api-keys\` or rotating one is refused unless the calling key already holds
every scope involved. Containment is checked literally: \`admin:*\` is not treated as a
superset of other scopes, so an \`admin:*\`-scoped key still can't mint or rotate a key
holding scopes it doesn't literally list.

Keys minted for a connected app reach only routes that declare their scopes.

### Rate Limits

| Limit | Default |
|-------|---------|
| Requests per minute | ${API_KEY_RATE_LIMIT_DEFAULTS.requestsPerMinute.toLocaleString('en-US')} |
| Requests per day | ${API_KEY_RATE_LIMIT_DEFAULTS.requestsPerDay.toLocaleString('en-US')} |

A key can be minted with its own ceilings. Responses from rate-limited routes called with an API
key carry the current state of both windows (the streaming completions endpoint sends them only on
an API-key \`429\`):

${API_KEY_RATE_LIMIT_HEADER_NAMES.map(header => `- \`${header}\`: ${API_KEY_RATE_LIMIT_HEADERS[header]}`).join('\n')}

A request refused at the route scope gate (\`403\`) or for a bad key (\`401\`) never reaches the
limiter and carries none of these headers. Exceeding a ceiling returns \`429 Too Many Requests\` with
a \`Retry-After\` header giving the seconds to wait before retrying. That includes the streaming
completions endpoint (\`POST /api/ai/v1/completions\`), which rate-limits before it opens its event
stream.

Accounts that haven't paid can have a lower per-day ceiling. When that ceiling refuses a request, the
\`429\` (\`errorCode: api_key_daily_limit_exceeded\`) can also carry \`upgradeUrl\`, where the account
owner can buy credits or subscribe.

Some reads and job polls are exempt from the per-day ceiling and count only against the
per-minute one; the Rate limits section of the [generated API docs](/api/v1/docs) lists them.

### Free-tier daily credits

A Free-tier account also has a daily credit allowance that resets at midnight UTC. It is separate
from the request ceilings above. \`POST /api/chat\`, \`POST /api/ai/llm\`, \`POST /api/v1/turns\` and the
streaming completions endpoint report it on every turn a Free-tier account starts:

${FREE_TIER_DAILY_CREDIT_HEADER_NAMES.map(header => `- \`${header}\`: ${FREE_TIER_DAILY_CREDIT_HEADERS[header]}`).join('\n')}

The allowance is checked before a turn starts, never during one. Once it is spent, the next turn
gets \`429\` with \`errorCode: daily_free_limit_reached\`, a \`Retry-After\` until midnight UTC, and
these headers with nothing remaining. Other endpoints that spend Free-tier credits send them on that
\`429\` only. Paid and organization-billed turns carry none of them, and neither does a deployment
that caps Free-tier spend only in system cost rather than credits.

---

## Public endpoints (generated docs)

These endpoints are defined by a contract, and their full request/response reference lives in
the [generated API docs](/api/v1/docs) (raw spec: \`/api/v1/openapi.json\`, which a generator can
use to build a typed client). They are deliberately not repeated here, so the two cannot disagree.

- Chat and quests: \`/api/v1/turns\` (the chat entry point: add a turn to a session, streamed), \`/api/chat\` (deprecated, sunset 2027-06-30), \`/api/v1/quests/{id}\`, \`/api/v1/quests/{id}/files\`,
  \`/api/v1/agent-executions[/{id}[/cancel]]\`, \`/api/v1/delegations[/{id}]\`,
  \`/api/v1/obligations\` (hand off, list), \`/api/v1/obligations/{id}\` (get, correct + confirm)
- Sessions: \`/api/v1/sessions\`, \`/api/v1/sessions/{id}\`, \`/api/sessions/{id}\`, \`/api/v1/sessions/{id}/clone\`,
  \`/api/v1/sessions/{id}/files\`, \`/api/v1/sessions/semantic-search\`,
  \`/api/v1/sessions/{id}/messages/{messageId}\`, \`/api/v1/turns\` (add a turn to a session, streamed)
- Artifacts: \`/api/v1/artifacts\` (list, create), \`/api/v1/artifacts/{id}\` (get, update, delete),
  \`/api/v1/artifacts/{id}/versions[/{version}]\` (list, create, get), \`/api/v1/artifacts/search\`,
  \`/api/v1/artifacts/types\`, \`/api/v1/artifacts/{id}/publish\` (publish, unpublish),
  \`/api/v1/artifacts/{id}/republish\`
- Installed apps (desktop, JWT only): \`/api/v1/installed-apps\` (install, list),
  \`/api/v1/installed-apps/{appId}\` (revoke), \`/api/v1/installed-apps/{appId}/bundle\`,
  \`/api/v1/installed-apps/availability\`
- Published pages: \`/api/v1/published-pages\` (list), \`/api/v1/published-pages/uploads\` and
  \`.../uploads/{draft_id}/finalize\` (publish a bundle), \`/api/v1/published-pages/{public_id}\` (get, update,
  delete), \`.../{public_id}/share-links[/{link_id}]\`, \`.../{public_id}/restore\`,
  \`.../{public_id}/comments[/{comment_id}]\`, \`.../{public_id}/files/download\`
- Agents (custom personas; \`agents:read\` or \`agents:write\` to read, \`agents:write\` for the rest): \`/api/v1/agents\`,
  \`/api/v1/agents/{id}\`, \`/api/v1/agents/from-context\`, \`/api/v1/agents/{id}/transfer-credits\`,
  and the authoring assistants \`/api/v1/agents/{id}/generate-avatar\`, \`generate-description\`,
  \`generate-system-prompt\` and \`enhance-field\`
- Projects: \`/api/v1/projects\`, \`/api/v1/projects/{id}\`, \`/api/v1/projects/{id}/files[/{file_id}]\`,
  \`/api/v1/projects/{id}/sessions[/{session_id}]\`, \`/api/v1/projects/{id}/members/{user_id}\`,
  \`/api/v1/projects/{id}/invites\`, \`/api/v1/projects/{id}/system-prompts[/{file_id}]\`
- Files and data lakes: \`/api/v1/files[?search=]\` (list, upload), \`/api/v1/files/{id}\` (get, update,
  delete), \`/api/v1/files/{id}/chunk\`, \`/api/v1/files/search\`, \`/api/v1/files/by-ids\`, \`/api/v1/files/{id}/lineage\`,
  \`/api/v1/files/bulk-delete\`, \`/api/v1/data-lakes\`, \`/api/v1/data-lakes/*\`
- Generation: \`/api/v1/image-jobs\`, \`/api/v1/image-models\`, \`/api/v1/video-*\`,
  \`/api/v1/music-*\`, \`/api/v1/scene-compositions\`, \`/api/v1/voice/*\`, \`/api/ai/tts\`, \`/api/ai/sound-effects\`,
  \`/api/v1/image-generations\` and \`/api/v1/image-edits\` (deprecated, sunset 2027-02-17; use
  \`/api/v1/image-jobs\`), \`/api/ai/music\` (deprecated, sunset 2027-01-15; use \`/api/v1/music-generations\`)
- Transcription: \`/api/v1/transcriptions/uploads\`, \`/api/v1/transcriptions\`
- Completions, embeddings, text refinement and tools: \`/api/ai/v1/*\`, \`/api/v1/completion-runs\`,
  \`/api/v1/completion-runs/{runId}/usage\`, \`/api/v1/completion-runs/{runId}/budget\`,
  \`/api/v1/embeddings\`, \`/api/v1/embedding-models\`, \`/api/v1/text-refinements\`,
  \`/api/v1/medium-descriptions\`
- Web tools (search, page fetch, weather): \`/api/v1/tools/web-search\`, \`/api/v1/tools/web-fetch\`,
  \`/api/v1/tools/weather\`
- Decisions (typed questions answered with probabilities): \`/api/v1/decisions\`, \`/api/v1/decision-models\`
- Account and models: \`/api/v1/me\`, \`/api/v1/client-config\`, \`/api/v1/credits\`, \`/api/v1/models\`
- Skills (create and update from a SKILL.md): \`/api/v1/skills\`, \`/api/v1/skills/mine\`, \`/api/v1/skills/{id}\`
- Skill Market as a Claude Code plugin marketplace: \`/api/v1/skills/market/claude-marketplace.json\`,
  \`/api/v1/skills/market/{id}/claude-plugin.zip\`
- Skill Market listings: \`/api/v1/skills/market/listings\`, \`/api/v1/skills/market/listings/mine\`,
  \`/api/v1/skills/market/listings/{id}\` (+ \`/versions\`, \`/import\`),
  \`/api/v1/skills/market/versions/{vid}/rescan\`
- Skill Market review (org admins): \`/api/v1/skills/market/review-queue\`,
  \`/api/v1/skills/market/versions/{vid}/review\`
- Release notes: \`/api/v1/whats-new\`, \`/api/v1/whats-new/media/*\` (public, no key needed)
- Slack (post to channels an org owner enabled): \`/api/v1/slack/messages\`
- Functions (your live functions; \`functions:invoke\`): \`/api/v1/functions\`, \`/api/v1/functions/{id}\`,
  \`/api/v1/functions/{id}/invoke\`

Image, video, music and chat work is asynchronous; the Async jobs section of the
[generated API docs](/api/v1/docs) says what to poll for each kind of job and when it is terminal.

---

## Error Handling

Public endpoints share one JSON error envelope and one status table (400 vs 422 and the rest),
both described in the Errors section of the [generated API docs](/api/v1/docs); each generated
operation lists the statuses it can return.
Older hand-written routes may not follow the envelope exactly.

When an access token expires the API answers 401. Exchange the refresh token at
\`POST /api/auth/refreshToken\`: non-browser clients pass it in the body, and a browser sends an
empty body and the HttpOnly cookie supplies it.

---

## WebSocket Events

Real-time updates are delivered via WebSocket. Connect to the WebSocket endpoint with your access token.

### Key Events

| Action | Direction | Description |
|--------|-----------|-------------|
| \`streamed_chat_completion\` | Server -> Client | Streamed chat reply: the quest's partial or final \`reply\`, its \`status\` and, on failure, \`type: "error"\`. Frames leave out a prompt the connection already has |
| \`generation_job_updated\` | Server -> Client | A generation job's \`state\`, \`progress\` and \`output\` changed |
| \`update_file_chunk_vector_status\` | Server -> Client | A file's chunking / vectorizing status changed (\`ongoing\`, \`complete\`, \`failed\`) |

---

## Tips for Development

1. **Start chats on \`POST /api/v1/turns\`.** Create a session with \`POST /api/v1/sessions\`, pick a \`model\` from \`GET /api/v1/models\`, then send \`{ session_id, message, model }\` to \`POST /api/v1/turns\` and read the SSE stream (\`meta\`, \`turn\`, \`delta\`, \`replace\`, \`settled\`, \`error\`, then \`[DONE]\`). \`POST /api/chat\` is deprecated and sunsets on 2027-06-30; its responses carry \`Deprecation\`, \`Sunset\` and \`Link\` headers. If you still call it: by default it returns immediately with a queued ACK whose \`id\` is the quest id. Poll \`GET /api/v1/quests/{id}\` until it is terminal to get the response, or pass \`wait: true\` to block and receive the completed turn inline. A \`wait: true\` turn is bounded at about 45 seconds; a longer one is ended and answered with a 504 carrying its \`quest_id\`, so send long or tool-heavy turns async.

2. **Use streaming for better UX.** \`POST /api/v1/turns\` streams the reply over SSE. On the deprecated \`/api/chat\`, pass \`stream: true\` and listen for \`streamed_chat_completion\` WebSocket actions to display the reply as it arrives.

3. **Leverage RAG with file context.** Attach \`message_file_ids\` to a turn (\`fileIds\` on the deprecated \`/api/chat\`) to ground AI responses in your uploaded documents. Files uploaded via \`POST /api/v1/files\` are chunked and embedded automatically once the upload lands.

4. **Handle 429s gracefully.** On a 429, wait the number of seconds in the \`Retry-After\` header before retrying. Each window's \`Reset\` header, listed under Rate Limits, gives its reset time in Unix epoch seconds.

5. **Use Zod schemas for validation.** All request bodies are validated with Zod schemas on the server. Match the expected schema to avoid 422 errors. Shared schemas are in \`@bike4mind/common\`.

6. **Token lifecycle matters.** Access tokens expire after 30 minutes. Use the refresh token flow (\`POST /api/auth/refreshToken\`) to get new tokens without requiring re-authentication.

7. **Every response carries a request ID.** The API attaches an \`X-Request-ID\` header to every response (success and error) so you can correlate a failure with our server logs. Supply your own \`X-Request-ID\` and the server echoes it back; omit it and the server generates one. Caller-supplied values are sanitized to the characters \`A-Za-z0-9._-\` and capped at ${MAX_REQUEST_ID_LENGTH} characters. Include this ID in support tickets.

    \`\`\`bash
    # Send a correlation ID and read it back from the response headers
    curl -i -N -X POST ${baseUrl}/api/v1/turns \\
      -H "Authorization: Bearer $TOKEN" \\
      -H "Content-Type: application/json" \\
      -H "X-Request-ID: my-trace-001" \\
      -d '{"session_id":"<session-id>","message":"hello","model":"<model-id>"}'
    # Response header → X-Request-ID: my-trace-001
    # Error responses also include it in the body → { "request_id": "my-trace-001", ... }
    \`\`\`

    For streaming completions (\`/api/ai/v1/completions\`), the request ID arrives as the first SSE \`meta\` event:

    \`\`\`text
    data: {"type":"meta","requestId":"my-trace-001"}
    \`\`\`

    This is request **correlation**, not idempotency — reusing an ID does not deduplicate retries.
`;
