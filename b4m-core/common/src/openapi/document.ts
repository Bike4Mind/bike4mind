import { OpenApiGeneratorV31 } from '@asteasolutions/zod-to-openapi';
import { registry } from './registry';
import { REQUIRED_SCOPES } from './security';
import { API_KEY_RATE_LIMIT_DEFAULTS, PUBLIC_DOC_API_KEY_SCOPES } from '../types/entities/UserApiKeyTypes';
import { UNNAMED_ACCOUNT_PAYER } from '../schemas/billingOrganization';
import { API_KEY_RATE_LIMIT_HEADERS, API_KEY_RATE_LIMIT_HEADER_NAMES } from '../apiKeyRateLimitHeaders';

// Importing these modules is what registers their schemas/paths against the
// shared registry (side-effect imports). Keep them before generateDocument().
// `registeredContracts` is the same import: it reports what ./operations put in
// the registry, which is the only honest source for per-operation metadata.
import './schemas';
import { registeredContracts } from './operations';

// Neutral placeholder default so the committed openapi.json never hardcodes a
// real deployment domain in this public repo.
// Real deployments set B4M_OPENAPI_PROD_URL at build time.
const PLACEHOLDER_PROD_URL = 'https://your-deployment.example.com';

/** The production base URL - single source for both servers() and codeSamples(). */
function prodUrl(): string {
  return process.env.B4M_OPENAPI_PROD_URL ?? PLACEHOLDER_PROD_URL;
}

/**
 * Server URLs are env-overridable with neutral placeholder defaults so the
 * committed openapi.json never hardcodes a real deployment domain in this public
 * repo. Real deployments set these at build time.
 */
function servers() {
  return [
    { url: prodUrl(), description: 'Production' },
    {
      url: process.env.B4M_OPENAPI_STAGING_URL ?? 'https://staging.your-deployment.example.com',
      description: 'Staging',
    },
    { url: process.env.B4M_OPENAPI_LOCAL_URL ?? 'http://localhost:3000', description: 'Local dev' },
  ];
}

/** `scopes` is the Scopes list; a deployment spec widens it to what its own operations require. */
export function infoDescription(scopes: readonly string[] = PUBLIC_DOC_API_KEY_SCOPES): string {
  return [
    'Programmatic access to the Bike4Mind API. Schemas are generated from the same Zod definitions ' +
      'that validate requests at runtime, so this spec cannot drift from the implementation - with ' +
      'one documented exception: a `pollResult` schema (see the `x-poll-result` extension) describes ' +
      "a handoff response's outcome on a plain, non-contract endpoint, so it is hand-maintained " +
      'against that handler rather than runtime-validated, and can drift if the handler changes ' +
      'without a matching schema update.',
    '',
    '## Getting started',
    '1. Create a key in the web app under **Profile > API Keys** (pick a scope preset).',
    '2. Make a first call: `GET /api/v1/me` with `Authorization: Bearer b4m_live_<key>`. It needs only the ' +
      '`me:read` scope, spends no credits, and returns your identity, plan tier and credit balance.',
    '3. Read the rest of this page for the behaviour shared across endpoints: rate limits, credits, errors ' +
      'and async jobs.',
    '',
    'Endpoints are grouped by tag: **AI** (chat, completions, embeddings, agent runs, tools, quest polling), ' +
      '**Images**, **Audio**, **Videos**, **Music**, **Transcriptions**, **Sessions**, **Artifacts**, **Files**, **Projects**, **Agents**, **Data Lakes**, **Data Lake Research**, **Skills**, **Functions** and **Account**.',
    '',
    '## Authentication',
    'Send an API key as `Authorization: Bearer b4m_live_<key>` (canonical), `x-api-key: b4m_live_<key>` ' +
      '(legacy), or `Authorization: ApiKey b4m_live_<key>`. A JWT access token is also accepted in the ' +
      '`Authorization: Bearer` header.',
    '',
    '## Scopes',
    'API keys carry `resource:action` scopes. The documented scopes are:',
    ...scopes.map(s => `- \`${s}\``),
    '',
    'Per-operation required scopes are published via the `x-required-scopes` extension. Semantics are OR: ' +
      "a key needs ANY ONE of an operation's listed scopes, not all of them. Operations with no " +
      '`x-required-scopes` enforce no scope (e.g. the JWT-only tools endpoint).',
    '',
    '## Rate limits',
    `Each API key has a per-minute and a per-day request ceiling, by default ` +
      `${API_KEY_RATE_LIMIT_DEFAULTS.requestsPerMinute} requests/minute and ` +
      `${API_KEY_RATE_LIMIT_DEFAULTS.requestsPerDay} requests/day (a key can be minted with its own ceilings). ` +
      'Responses from rate-limited operations carry the current state of both windows (the streaming completions endpoint sends them only on an API-key `429`):',
    ...API_KEY_RATE_LIMIT_HEADER_NAMES.map(header => `- \`${header}\``),
    '',
    'Reset values are Unix epoch seconds. Exceeding a ceiling returns `429` with a `Retry-After` header; wait ' +
      'that long before retrying. This includes `POST /api/ai/v1/completions`, which rate-limits before it ' +
      'opens its event stream. ' +
      "Accounts that haven't paid can have a lower per-day ceiling; when that ceiling refuses a request, the `429` " +
      '(`errorCode: "api_key_daily_limit_exceeded"`) can also carry `upgradeUrl`, where the account owner can buy ' +
      'credits or subscribe. ' +
      '`GET /api/v1/me`, `GET /api/v1/credits`, `GET /api/v1/models`, `GET /api/v1/image-models`, ' +
      '`GET /api/v1/video-models`, ' +
      '`GET /api/v1/music-models`, the `GET` list endpoints for `/api/v1/sessions`, `/api/v1/video-generations`, ' +
      '`/api/v1/music-generations` and `/api/v1/image-jobs`, and the poll endpoints listed under ' +
      'Async jobs are exempt from the per-day ceiling: a poll consumes no daily slot, and only the per-minute ' +
      'limit applies. A request refused at the route scope gate (`403`) or for a bad key (`401`) never reaches ' +
      'the limiter and carries no rate-limit headers.',
    '',
    '## Credits',
    'Generation endpoints spend credits from the balance shown at `credits.balance` on `GET /api/v1/me` (the ' +
      "caller's personal ledger). A key without `me:read` reads the same number from `GET /api/v1/credits`, " +
      'which accepts `ai:chat`, `ai:generate` and `ai:decide` too. A synchronous call that cannot be paid for fails with ' +
      '`422` and ' +
      '`errorCode: "insufficient_credits"`. On a queued job the same code arrives on the polled result instead ' +
      '(see Async jobs), so check both places.',
    '',
    'Who pays: an endpoint with an `organization_id` field bills the account you name there. Unless the endpoint ' +
      `says otherwise, a request that names none bills ${UNNAMED_ACCOUNT_PAYER}. Selecting another account in the ` +
      'web app therefore changes who pays for those requests. For a payer that never changes, name one on each ' +
      'request or use an organization-billed API key, which always bills its own organization. ' +
      'Completions, completion runs, agent runs and text to speech do not follow the web app: without a named ' +
      'account they bill your personal credits.',
    '',
    '## Errors',
    'Error bodies use one envelope, the `ErrorResponse` schema: `{ "error": string, "request_id"?: string }`, ' +
      'plus an `errorCode` on failures a client is expected to branch on (`insufficient_credits`, ' +
      '`spend_cap_exceeded`, `provider_not_configured`, ...). Branch on the HTTP status and `errorCode`, never on the `error` ' +
      'prose. A few operations declare a bespoke error shape for a specific status (e.g. the `500` of the ' +
      'tools endpoint and the `413` of text-to-speech); each operation lists the statuses it can return and ' +
      'the body for each.',
    '',
    'The shared statuses: a malformed JSON body is `400`, a body that fails schema validation is `422`, a ' +
      'missing or invalid credential is `401`, a valid key without the required scope is `403`, an unknown ' +
      'resource is `404` and an exceeded rate limit is `429`. A `401` carrying `errorCode: "provider_rejected"` ' +
      'means the upstream provider refused the provider key the request used - the platform key by default, ' +
      'or your own stored provider key when you configured one - so your API key itself was accepted.',
    '',
    '## Async jobs',
    'Work that is not provably fast is queued and polled rather than held open:',
    '- **Chat** (`POST /api/chat`) and the deprecated quest-based image routes (`POST /api/v1/image-generations`, ' +
      '`POST /api/v1/image-edits`) return a quest. Poll `GET /api/v1/quests/{id}` until `status` is `done` or `stopped`; ' +
      'chat text arrives in `reply`, generated images in `images`, edited images in `files[].url`. Check for ' +
      'failure before reading results: a job that ends `done` with `type: "error"` failed (the reason is in ' +
      '`reply`), and a job that ends `stopped` also failed even when `type` is not `"error"` (its `reply` ' +
      'carries an explanation, not an answer). The outcome schema of each of these quest handoffs is linked ' +
      'from its response via the `x-poll-result` extension. Chat also accepts `wait: true` to block until ' +
      'the reply is ready.',
    '- **Agent runs** (`POST /api/v1/agent-executions`) return `202`. Poll ' +
      '`GET /api/v1/agent-executions/{id}` until `status` is `completed`, `failed` or `aborted`. ' +
      'Stop one with `POST /api/v1/agent-executions/{id}/cancel`.',
    '- **Image generation and editing** (`POST /api/v1/image-jobs`) returns `202` with one job per image. ' +
      'Poll `GET /api/v1/image-jobs/{id}` until `state` is `succeeded`, `failed`, `blocked` or `cancelled`.',
    '- **Video generation** (`POST /api/v1/video-generations`) returns `202`. Poll ' +
      '`GET /api/v1/video-generations/{id}` until `state` is `succeeded`, `failed`, `blocked` or `cancelled`.',
    '- **Music generation** (`POST /api/v1/music-generations`) returns `202`. Poll ' +
      '`GET /api/v1/music-generations/{id}` until `state` is `succeeded`, `failed`, `blocked` or `cancelled`.',
    '- **Scene composition** (`POST /api/v1/scene-compositions`) returns `202`. Poll ' +
      '`GET /api/v1/scene-compositions/{id}` until `state` is `succeeded`, `failed`, `blocked` or `cancelled`.',
    '- **Briefs** (`POST /api/v1/briefs`) return `202`. Poll ' +
      '`GET /api/v1/briefs/{id}` until `status` is `ready` or `failed`.',
    '- **Follow-up briefs** (`POST /api/v1/briefs/follow-ups`) return `202` too and are polled the same way, ' +
      'at `GET /api/v1/briefs/{id}`.',
    '- **Brief replies** (`POST /api/v1/briefs/{id}/decisions/{decisionId}/reply`) return `202` with the ' +
      '`executionId` of the agent run your reply started. Poll `GET /api/v1/agent-executions/{id}` with it.',
    '- **Research runs** (`POST /api/v1/data-lakes/{id}/research/runs`) return `202`. Poll ' +
      '`GET /api/v1/data-lakes/{id}/research/runs/{run_id}` until `status` is `completed` or `failed`.',
    '- **Delegations** (`POST /api/v1/delegations`) return `202`. Poll ' +
      '`GET /api/v1/delegations/{id}` until `status` is `handled`, `needs_decision` or `failed`.',
    '- **Function calls** (`POST /api/v1/functions/{id}/invoke` with `mode: "async"`) return `202` with a ' +
      '`call_id`. Poll `GET /api/v1/functions/calls/{call_id}` until `status` is `finished`, then check ' +
      '`outcome` before reading `output`. Results are kept 24 hours. ' +
      '`POST /api/v1/functions/calls/{call_id}/cancel` cancels a call still `queued` or `running`.',
    '- **Publish actions held for confirmation**: with an API key that has an exposure ceiling, a publish that ' +
      'would open a page wider than the ceiling, and every unpublish, returns `202` with `status: ' +
      '"needs_confirmation"` instead of running. This applies to `PATCH /api/v1/published-pages/{public_id}`, ' +
      '`DELETE /api/v1/published-pages/{public_id}`, `POST /api/v1/published-pages/uploads/{draft_id}/finalize`, ' +
      '`POST /api/v1/published-pages/{public_id}/share-links`, `POST /api/v1/published-pages/{public_id}/restore`, ' +
      '`POST /api/v1/published-pages/{public_id}/comments`, ' +
      '`PATCH /api/v1/published-pages/{public_id}/comments/{comment_id}` (a new comment text), ' +
      '`POST /api/v1/artifacts/{id}/publish`, ' +
      '`DELETE /api/v1/artifacts/{id}/publish` and `POST /api/v1/artifacts/{id}/republish`. A notebook delete ' +
      '(`DELETE /api/sessions/{id}`) and a function delete (`DELETE /api/v1/functions/{id}`) from such a key are ' +
      'always held the same way, and so is its file add to a data lake other people can read ' +
      '(`POST /api/v1/data-lakes/{id}/files/{file_id}`). The key owner ' +
      'approves it at `confirm_url`; poll `GET /api/v1/mcp-confirmations/{id}` with `confirmation_id` until ' +
      '`status` is `approved`, `failed`, `declined`, `expired` or `withdrawn`.',
    '- **File uploads** (`POST /api/v1/files`) return a presigned `upload_url`; after the `PUT`, poll ' +
      '`GET /api/v1/files/{id}` until `moderation_status` is `clean` before passing the id elsewhere.',
    '- **Audio** endpoints are synchronous and return the result directly. A text-to-speech ' +
      '(`POST /api/ai/tts`) or sound-effect (`POST /api/ai/sound-effects`) clip that outlasts the request ' +
      'answers `202` with its job resource instead; it cannot be polled yet, and unless `preview` was set the ' +
      'clip is saved to the file browser when it finishes.',
    '- **Transcriptions** (`POST /api/v1/transcriptions`) are synchronous too: after the upload, one call ' +
      'returns the text. Long audio can outlast the request timeout and fail with a `504`; see that ' +
      'endpoint for the limit.',
    '',
    'Poll with a backoff of a few seconds: each poll counts against the per-minute limit.',
    '',
    '## Versioning',
    'New endpoints live under `/api/v1`. Published endpoints are forward-only: a live URL is never renamed or ' +
      'removed, and a breaking change ships as a new path while the old one keeps working. Nothing published is ' +
      'removed silently - a deprecated field or endpoint is marked `deprecated` in this spec with a sunset date ' +
      'in its description, and keeps working until that date.',
    '',
    '## CORS',
    'The spec (`/api/v1/openapi.json`) is served publicly with permissive CORS. The API endpoints ' +
      'themselves are called server-to-server with a secret key and are not intended for browser CORS use.',
    '',
    '## Correlation',
    'Every response carries an `X-Request-ID` header (echoed as `request_id`/`requestId` in bodies and ' +
      'events) for log correlation.',
  ].join('\n');
}

/**
 * Render a JS value as a pretty Python literal (dict/list/str/True/False/None).
 * Built by walking the value rather than regex-rewriting serialized JSON, so a
 * string value that happens to contain `true`/`false`/`null` is never mangled.
 */
export function toPythonLiteral(value: unknown, indent = 1): string {
  const pad = '    '.repeat(indent + 1);
  const closePad = '    '.repeat(indent);
  if (value === null) return 'None';
  if (typeof value === 'boolean') return value ? 'True' : 'False';
  if (typeof value === 'number') return String(value);
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    const items = value.map(v => `${pad}${toPythonLiteral(v, indent + 1)}`).join(',\n');
    return `[\n${items}\n${closePad}]`;
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) return '{}';
    const items = entries.map(([k, v]) => `${pad}${JSON.stringify(k)}: ${toPythonLiteral(v, indent + 1)}`).join(',\n');
    return `{\n${items}\n${closePad}}`;
  }
  return 'None';
}

/**
 * curl / JS / Python samples, attached to each operation as `x-codeSamples`.
 * `streaming` toggles the SSE-only affordances (curl `-N`, Python `stream=True`)
 * so the non-streaming tools endpoint does not tell users to stream JSON.
 * The curl body is piped through a quoted heredoc (`--data-binary @-`) so a
 * single quote inside the JSON body can never break out of the shell string.
 * The delimiter is deliberately unusual so it cannot collide with a body line
 * (a bare `JSON` line in a future dynamic body would end the heredoc early).
 */
const CURL_HEREDOC_DELIMITER = 'B4M_REQUEST_BODY';

function codeSamples(
  path: string,
  body: unknown,
  streaming: boolean,
  authToken: string,
  method: string,
  hasBody: boolean
) {
  // A raw OpenAPI path template (`/api/sessions/{id}`) is not a runnable URL - swap each
  // `{param}` for a `<param>` placeholder, matching this file's existing `<key>`/`<fabFileId>`
  // convention for "substitute your own value here", so a copy-pasted sample doesn't 404.
  const url = `${prodUrl()}${path.replace(/\{(\w+)\}/g, '<$1>')}`;
  const pretty = JSON.stringify(body, null, 2);
  const curlFlags = streaming ? '-sN' : '-s';
  const pyStream = streaming ? '\n    stream=True,' : '';
  const d = CURL_HEREDOC_DELIMITER;
  // `requests` exposes one function per verb (requests.get/post/put/patch/delete/...),
  // matching the lowercase HTTP method name exactly.
  const pyMethod = method.toLowerCase();
  return [
    {
      lang: 'curl',
      label: 'curl',
      source:
        `curl ${curlFlags} -X ${method.toUpperCase()} "${url}" \\\n` +
        `  -H "Authorization: Bearer ${authToken}"` +
        (hasBody ? ` \\\n  -H "Content-Type: application/json" \\\n  --data-binary @- <<'${d}'\n${pretty}\n${d}` : ''),
    },
    {
      lang: 'JavaScript',
      label: 'fetch',
      source:
        `const res = await fetch("${url}", {\n` +
        `  method: "${method.toUpperCase()}",\n` +
        `  headers: {\n    "Authorization": "Bearer ${authToken}",` +
        (hasBody ? `\n    "Content-Type": "application/json",` : '') +
        `\n  },\n` +
        (hasBody ? `  body: JSON.stringify(${pretty}),\n` : '') +
        `});`,
    },
    {
      lang: 'Python',
      label: 'requests',
      source:
        `import requests\n\n` +
        `res = requests.${pyMethod}(\n    "${url}",\n` +
        `    headers={"Authorization": "Bearer ${authToken}"},` +
        (hasBody ? `\n    json=${toPythonLiteral(body)},` : '') +
        `${pyStream}\n)`,
    },
  ];
}

// Legacy hand-registered code samples. Now EMPTY: every operation is a contract
// that carries its own `codeSample`. Kept as an extension point (see REQUIRED_SCOPES).
const CODE_SAMPLES: Record<string, { streaming: boolean; authToken: string; body: unknown }> = {};

type CodeSampleSpec = { streaming: boolean; authToken: string; body: unknown };

/**
 * Per-operationId metadata for the post-generation pass, merging legacy
 * (hand-registered) scopes/samples with contract-derived ones so a contract-based
 * operation publishes x-required-scopes + x-codeSamples with no second declaration.
 *
 * Derived from the contracts actually REGISTERED, not from `CONTRACTS`:
 * `registerContracts` takes an explicit array, so the two can differ and the
 * document must describe what the registry holds. Computed per call for the same
 * reason - the registry is module-global and callers register into it.
 */
function operationMetadata() {
  const contracts = registeredContracts();
  const withCodeSample = contracts.filter(c => c.codeSample);
  return {
    scopes: {
      ...(REQUIRED_SCOPES as Record<string, readonly string[]>),
      ...Object.fromEntries(contracts.filter(c => c.scopes?.length).map(c => [c.operationId, c.scopes as string[]])),
    } as Record<string, readonly string[] | undefined>,
    codeSamples: {
      ...CODE_SAMPLES,
      ...Object.fromEntries(
        withCodeSample.map(c => [
          c.operationId,
          { streaming: c.codeSample!.streaming ?? false, authToken: c.codeSample!.authToken, body: c.codeSample!.body },
        ])
      ),
    } as Record<string, CodeSampleSpec | undefined>,
    rateLimitHeaderOps: new Set(contracts.filter(c => c.emitsRateLimitHeaders).map(c => c.operationId)),
    // Statuses each contract declares ITSELF, as opposed to the 401/403 that
    // registerContract injects - the distinction rate-limit headers turn on below.
    declaredStatuses: new Map(contracts.map(c => [c.operationId, new Set(Object.keys(c.responses))])),
    // Statuses whose contract declares a pollResult. The shape is a component
    // registerContract already registered; this pass is what points the response at
    // it, since the generator models no "the outcome arrives elsewhere" relation.
    pollResultStatuses: new Map(
      contracts.map(c => [
        c.operationId,
        new Set(
          Object.entries(c.responses)
            .filter(([, spec]) => spec.pollResult)
            .map(([status]) => status)
        ),
      ])
    ),
  };
}

const REQUEST_ID_HEADER_SPEC = {
  'X-Request-ID': {
    description: 'Correlation id for this request; safe to log and quote in support requests.',
    schema: { type: 'string' as const },
  },
};

/**
 * The rate-limit headers `apiKeyRateLimit` actually sets - two windows, six
 * headers, derived from API_KEY_RATE_LIMIT_HEADERS (apiKeyRateLimitHeaders.ts).
 * These names are load-bearing: a client reading the unwindowed
 * `X-RateLimit-Limit` gets `undefined`.
 */
const INTEGER_HEADER = { type: 'integer' as const };
const RATE_LIMIT_HEADER_SPEC = Object.fromEntries(
  API_KEY_RATE_LIMIT_HEADER_NAMES.map(
    header => [header, { description: API_KEY_RATE_LIMIT_HEADERS[header], schema: INTEGER_HEADER }] as const
  )
);

/**
 * The failures `registerContract` INJECTS carry no rate-limit headers:
 * `apiKeyAuth` throws on an invalid key (401) or an under-scoped one (403), and
 * the method guard 405s ahead of the whole auth chain (baseApi `allowedMethods`,
 * defineLambdaRoute). `apiKeyRateLimit` is mounted AFTER all of them, so it never runs.
 *
 * That reasoning covers only the injected pair. A contract declaring its own 401
 * or 403 means something else entirely - `/api/ai/tts` 401s `provider_not_configured`
 * from its handler, long after the middleware set all six headers - so the
 * exclusion keys off "the contract did not declare this status", not off the
 * status alone. 429 is never excluded: the middleware sets the headers before
 * throwing TooManyRequests.
 */
const INJECTED_PRE_LIMIT_STATUSES = new Set(['401', '403', '405']);

function isInjectedPreLimitFailure(status: string, declaredStatuses: ReadonlySet<string> | undefined): boolean {
  return INJECTED_PRE_LIMIT_STATUSES.has(status) && !declaredStatuses?.has(status);
}

const HTTP_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'trace']);

/**
 * Build the OpenAPI 3.1 document. `version` is the API version (tie to package
 * semver at the call site). Post-processes the generated doc to attach vendor
 * extensions and response headers that the generator does not model directly.
 */
// Return type is widened to a plain record: the document is only ever serialized
// to JSON, and the precise generator type (openapi3-ts/oas31) is not portably
// nameable in this package's emitted .d.ts (composite build).
export function buildOpenApiDocument(version: string): Record<string, unknown> {
  const generator = new OpenApiGeneratorV31(registry.definitions);
  const doc = generator.generateDocument({
    openapi: '3.1.0',
    info: {
      title: 'Bike4Mind API',
      version,
      description: infoDescription(),
      contact: { name: 'Bike4Mind', url: prodUrl() },
      license: { name: 'Proprietary' },
    },
    servers: servers(),
  });

  doc.tags = [
    { name: 'AI', description: 'Chat, completions, embeddings, and server-side tool execution.' },
    { name: 'Sessions', description: 'Sessions (called "notebooks" in the product UI) and their attached knowledge.' },
    { name: 'Release notes', description: 'Customer-facing notes on what changed in each release. Public.' },
    {
      name: 'Audio',
      description:
        'Speech, music, and sound-effect generation. For music, use `POST /api/v1/music-generations`; ' +
        '`/api/ai/music` is deprecated.',
    },
    {
      name: 'Music',
      description: 'Song generation, queued with `202` and polled at `GET /api/v1/music-generations/{id}`.',
    },
    {
      name: 'Scenes',
      description:
        'A video and a music track composed into one shareable clip, queued with `202` and polled at ' +
        '`GET /api/v1/scene-compositions/{id}`.',
    },
    {
      name: 'Images',
      description:
        'Image generation and editing, queued with `202` and polled at `GET /api/v1/image-jobs/{id}`. ' +
        '`/api/v1/image-generations` and `/api/v1/image-edits` are deprecated.',
    },
    {
      name: 'Transcriptions',
      description: 'Speech-to-text: upload an audio file, then transcribe it.',
    },
    {
      name: 'Artifacts',
      description: 'Diagrams, charts, code and documents kept in sessions, with their version history.',
    },
    {
      name: 'Published pages',
      description:
        'Bundles published as web pages: upload and finalize, manage visibility, share links, comments and downloads.',
    },
    { name: 'Files', description: 'Upload files and fetch any file by id, with short-lived signed download URLs.' },
    {
      name: 'Videos',
      description: 'Video generation, queued with `202` and polled at `GET /api/v1/video-generations/{id}`.',
    },
    {
      name: 'Voice',
      description: 'Real-time voice conversations: list voices, open a call, and reconcile its credits when it ends.',
    },
    { name: 'Models', description: 'The models the caller can use, and the parameters each one accepts.' },
    { name: 'Account', description: "The caller's own identity, plan tier, credit balance, and entitlements." },
    {
      name: 'Remote access',
      description:
        "The caller's machines, relay tickets for reaching them, and removed devices. First-party app sessions only.",
    },
    {
      name: 'Data Lakes',
      description:
        'Curated document collections: list and inspect the lakes you can reach, manage which files belong ' +
        "to one, check each file's ingestion status, and run semantic search over a single lake.",
    },
    {
      name: 'Data Lake Research',
      description:
        "Saved research configs, on-demand and scheduled runs, the proposal review queue they fill, and the lake's configuration history. Reading and changing these needs manage rights on the lake.",
    },
    {
      name: 'Projects',
      description:
        'Workspaces that group sessions and files: list and read the projects you can reach, and create new ones.',
    },
    {
      name: 'Agents',
      description:
        'Custom agents with their own system prompt, model settings and tool access: list, read and manage them.',
    },
    {
      name: 'Skills',
      description:
        "Create, update and read your own skills from a SKILL.md, and the Skill Market: your organization's approved listings, served as a Claude Code plugin marketplace.",
    },
    {
      name: 'Functions',
      description:
        'Your live functions: Python artifacts saved as functions and promoted after their tests passed on the server. List and read them, and call one to get its output with a stamp of what it ran on.',
    },
    {
      name: 'Slack',
      description:
        'Post status messages and thread replies to Slack channels through the Bike4Mind bot, without holding a Slack token.',
    },
    {
      name: 'Tools',
      description:
        'Built-in tools for your own agent loop: web search, reading a web page, and the current weather, each returned as text a model can read.',
    },
  ];

  // Attach per-operation vendor extensions + headers by operationId. Restrict to
  // HTTP verbs: a Path Item can also carry summary/description/parameters/servers.
  const meta = operationMetadata();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- OpenAPI doc is loosely typed for vendor extensions
  const paths = (doc.paths ?? {}) as Record<string, any>;
  for (const pathKey of Object.keys(paths)) {
    for (const method of Object.keys(paths[pathKey])) {
      if (!HTTP_METHODS.has(method.toLowerCase())) continue;
      const op = paths[pathKey][method];
      const opId = op?.operationId as string | undefined;
      if (!opId) continue;

      const scopes = meta.scopes[opId];
      if (scopes) op['x-required-scopes'] = scopes;
      const sample = meta.codeSamples[opId];
      // Send a body only when the operation declares one. That keeps GET/HEAD samples runnable
      // (`fetch` throws on a GET/HEAD body) and stops a body-less DELETE or POST from sending `{}`.
      if (sample) {
        op['x-codeSamples'] = codeSamples(
          pathKey,
          sample.body,
          sample.streaming,
          sample.authToken,
          method,
          op.requestBody !== undefined
        );
      }

      const emitsRateLimitHeaders = meta.rateLimitHeaderOps.has(opId);
      const declaredStatuses = meta.declaredStatuses.get(opId);
      const pollResultStatuses = meta.pollResultStatuses.get(opId);
      for (const status of Object.keys(op.responses ?? {})) {
        const response = op.responses[status];
        response.headers = { ...REQUEST_ID_HEADER_SPEC, ...(response.headers ?? {}) };
        // An extension rather than a second media type under `content`: this body
        // belongs to the poll operation, and claiming this status can return it
        // would make a generated client parse an ACK as the outcome. The prose
        // lives on the component it points at.
        if (pollResultStatuses?.has(status)) {
          response['x-poll-result'] = { schema: { $ref: `#/components/schemas/${opId}${status}PollResult` } };
        }
        if (emitsRateLimitHeaders && !isInjectedPreLimitFailure(status, declaredStatuses)) {
          response.headers = { ...response.headers, ...RATE_LIMIT_HEADER_SPEC };
        }
      }
    }
  }

  // Widen to a plain record (see the signature note); the concrete OpenAPIObject
  // has no index signature, so an explicit cast is required.
  return doc as unknown as Record<string, unknown>;
}
