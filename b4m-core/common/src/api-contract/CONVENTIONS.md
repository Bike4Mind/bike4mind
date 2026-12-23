# Public API conventions

The rules a **public** endpoint must follow. The [README](./README.md) covers _how_ to
build a contract; this file covers _what the contract must say_ so the published surface
is consistent across endpoints rather than per-endpoint improvisation.

**Public** means API-key-callable: it appears in `CONTRACTS`, is registered into the
OpenAPI spec, and someone outside the SPA can call it. Internal SPA-backend routes under
`pages/api/*` are out of scope and stay plain handlers, but a new one must declare
`auth: 'jwtOnly'` (the api-key chain is not installed in that mode). Otherwise it is
treated as potentially API-key-callable and must be a contract under `/api/v1`. A route
that is deliberately unauthenticated (`auth: false`) has no jwtOnly form, so it needs a
last-resort entry in `scripts/contract-gate-api-key-allowlist.txt` with a `# reason`.

Anything marked **[gated]** is asserted structurally by
`assertContractConventions.ts`, which runs at spec-generation time - a violation fails
the build, not review. Everything else is a review rule, and the gaps are listed under
[What is not gated yet](#what-is-not-gated-yet) rather than left implicit.

## Exemptions

**The set is empty.** No contract carries a `conventionExemptions` block today, and
`assertContractConventions.test.ts` pins that, so re-introducing one is a deliberate, visible
act rather than a precedent to follow. The mechanism stays documented because the next
rule added to an already-published surface will need it.

When a gate is added to an already-published surface, an endpoint that cannot conform
without breaking live callers declares `conventionExemptions` on the contract, carrying
the reason:

```ts
conventionExemptions: {
  'status-table': { 402: 'Insufficient credits is 402 here and 422 everywhere else.' },
  'scope-required': 'Gating it now would 403 keys that work today.',
}
```

**`status-table` is keyed by the individual status**, not granted contract-wide, so
excusing `402` does not also wave through an unrelated `418` on the same endpoint. The
other two rules are contract-wide because that is genuinely their scope.

There is no `error-envelope` exemption: `bespokeErrorShape` already excuses that rule
per-response, which is strictly finer-grained than a contract-wide flag would be.

There is exactly one legitimate reason to add an entry: **conforming would break a live
caller.** In practice that means a status code or a newly required scope, the two things
that cannot be aliased the way a URL or a wire field can. "It is easier this way" is not a
reason, and a new endpoint has no live callers to protect, so it never qualifies. An empty
reason is not an exemption - the gate ignores it and still fails.

Every entry is debt with an owner. The list should only ever shrink. Grep
`conventionExemptions` for the current set - today it is empty: `/api/ai/tts` held the
only two (`402` for credits, and no required scope) and both have since been retired.

---

## 1. Error model

### One envelope

Every JSON error body on a public endpoint is `ApiErrorSchema`
(`src/schemas/chat.ts`), published as the shared `ErrorResponse` component:

```jsonc
{
  "error": "Human-readable message.", // required
  "request_id": "abc-123", // optional, mirrors X-Request-ID
}
```

**[gated]** Every `>= 400` JSON response a contract declares must **carry** that envelope:
a required `error` string, with `request_id` optional if present.

**Extending it is the point.** Endpoint-specific detail belongs in a _typed member_
alongside `error` - `InsufficientCreditsErrorSchema` adds `errorCode`,
`ttsErrorResponseSchema` adds `provider` - never as an untyped bag of ad-hoc top-level
keys. The gate checks the envelope structurally rather than by identity with
`ApiErrorSchema`, precisely so the extensions we ask for keep passing.

A response with no JSON body at all (raw audio bytes, where `schema` is omitted) has no
envelope to carry, and is not checked.

An endpoint that genuinely cannot conform declares `bespokeErrorShape: '<reason>'` on that
response - a greppable escape hatch with a written reason, not a way to skip the rule
quietly. The only current use is `executeTool`'s 500, where a tool that ran but failed
returns the full `ToolExecutionResponse` (`success: false`).

**Bespoke error schemas extend the envelope.** `errorHandler` serves every _thrown_ error
body regardless of which schema the contract declared for that status, so a bespoke error
schema (`InsufficientCreditsErrorSchema`, `ttsErrorResponseSchema`) that re-declared
`error` from scratch would omit a field the wire carries. Those derive from
`ApiErrorSchema` via `.extend()` instead, so a change to the envelope is a single edit.

_History:_ `errorHandler` used to add `name` - the thrower's error class - to every body.
That leaked an internal class name onto a public wire, so it was documented as deprecated
and removed on its 2026-12-01 sunset. Do not reintroduce it; branch on the HTTP status and
`errorCode`.

**The predicate is per body, not per status.** Write a bespoke error schema from scratch
only when _no_ body for that status is thrown; a status reachable both ways keeps the
envelope, because the field errorHandler adds (`request_id`) is then genuinely optional
rather than absent. Directly written bodies are ordinary, not exceptional: `/api/ai/tts`
writes a body for every error status it declares - and, through its upstream-4xx
passthrough, for several it does not - while only three of them (`401`, `422`, `429`) can
also be reached by a throw. `ttsResponseTooLargeSchema` is the current example of a status
no throw can reach, and says so; `ttsErrorResponseSchema` documents the mixed case.

**[gated]** Now that the runtime and the spec agree, the middleware is pinned to the
envelope: `errorHandler.test.ts` asserts every key `errorHandler` adds is one
`ApiErrorSchema` declares - across all three of its branches, including the `HTTPError`
one that spreads `additionalInfo` (the endpoint's own typed members are excluded by key,
since those are its contract's concern). So a new undocumented field fails CI. `ApiErrorSchema`
is the plain twin of `ErrorResponse` (the OpenAPI layer is generate-time only, so
`apps/client` cannot import the component); `openapi/errorEnvelopeParity.test.ts` keeps the
two copies from drifting.

### Status codes for shared conditions

A condition maps to **one** status everywhere. Pick from this table rather than
re-deciding per endpoint:

| Condition                                                                                                                                                                                                                             | Status | `errorCode`                                                                                                                                                                                                                           |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Malformed JSON body                                                                                                                                                                                                                   | `400`  | -                                                                                                                                                                                                                                     |
| Request body failed schema validation                                                                                                                                                                                                 | `422`  | -                                                                                                                                                                                                                                     |
| Missing or invalid credential                                                                                                                                                                                                         | `401`  | -                                                                                                                                                                                                                                     |
| Valid key, missing scope                                                                                                                                                                                                              | `403`  | - (the body carries `required_scopes`, and `also_required_scopes` when set)                                                                                                                                                           |
| Valid credential, but an admin suspended the owner's account                                                                                                                                                                          | `403`  | `account_suspended` (the body carries `suspension`: `reason_category`, and `terms_url` / `appeal_url` when the deployment has a website; never the signals behind the decision; not retryable)                                        |
| A real secret of an expired MCP key                                                                                                                                                                                                   | `401`  | `api_key_expired` (the body carries `renewal.renew_url` when the deployment has an app URL; remediation is minting a replacement key)                                                                                                 |
| Method the contract does not declare                                                                                                                                                                                                  | `405`  | - (`Allow` header; answered before auth, auto-documented on every operation)                                                                                                                                                          |
| Provider rejected _our_ credentials                                                                                                                                                                                                   | `401`  | `provider_rejected`                                                                                                                                                                                                                   |
| Provider failed to generate (upstream error)                                                                                                                                                                                          | `502`  | -                                                                                                                                                                                                                                     |
| Model id unknown or not available to the caller                                                                                                                                                                                       | `400`  | `unknown_model`                                                                                                                                                                                                                       |
| Assistant prefill sent for a model that does not support it                                                                                                                                                                           | `400`  | `assistant_prefill_unsupported`                                                                                                                                                                                                       |
| Tool search server tool, `tool_reference` or tool search block sent for a model that cannot serve it on this route                                                                                                                    | `400`  | `tool_search_unsupported`                                                                                                                                                                                                             |
| Every tool is `defer_loading: true` and no tool search server tool is sent (native tool search models only)                                                                                                                           | `400`  | `all_tools_deferred`                                                                                                                                                                                                                  |
| A deferred tool also carries `cache_control` (native tool search models only)                                                                                                                                                         | `400`  | `deferred_tool_cache_control`                                                                                                                                                                                                         |
| A `tool_reference` (native tool search models only) or a `tool_addition` / `tool_removal` block (native tool changes models only) names a tool absent from the request's `tools`, or a `tool_reference` carries no string `tool_name` | `400`  | `unknown_tool_reference`                                                                                                                                                                                                              |
| A `tool_addition` / `tool_removal` system message is sent for a model that cannot serve it on this route                                                                                                                              | `400`  | `tool_changes_unsupported`                                                                                                                                                                                                            |
| A `tool_addition` / `tool_removal` message is malformed (not strictly typed `tool_reference` blocks only) or misplaced                                                                                                                | `400`  | `invalid_tool_change`                                                                                                                                                                                                                 |
| `end_user_id` sent on a credential other than an API key holding `ai:end-user-id` (a well-formed value)                                                                                                                               | `400`  | `end_user_id_not_allowed`                                                                                                                                                                                                             |
| `end_user_id` that is not 1-64 characters of letters, digits, `_`, `:` and `-` (checked before the credential)                                                                                                                        | `400`  | `invalid_end_user_id`                                                                                                                                                                                                                 |
| The model's provider is not configured on this deployment, or the self-hosted model server that lists it (Ollama, local image) is unreachable                                                                                         | `503`  | `provider_not_configured`                                                                                                                                                                                                             |
| Every voice call slot on the deployment (or the free-account share) is in use, so a voice call cannot start (`Retry-After`)                                                                                                           | `503`  | `voice_capacity_reached`                                                                                                                                                                                                              |
| The voice provider failed to open a call, or its agent cannot take calls (`Retry-After`)                                                                                                                                              | `503`  | `voice_provider_unavailable`                                                                                                                                                                                                          |
| The caller already has as many voice calls open as one account may                                                                                                                                                                    | `403`  | `voice_user_limit`                                                                                                                                                                                                                    |
| Voice is paused for free accounts until the voice plan's minutes reset (paid accounts are not affected)                                                                                                                               | `403`  | `voice_free_paused`                                                                                                                                                                                                                   |
| Free account has used its voice minutes for the UTC day, so a voice call cannot start (`Retry-After` is the next UTC midnight; paid accounts are not affected)                                                                        | `429`  | `voice_free_daily_limit`                                                                                                                                                                                                              |
| Insufficient credits                                                                                                                                                                                                                  | `422`  | `insufficient_credits`                                                                                                                                                                                                                |
| Spend cap exceeded                                                                                                                                                                                                                    | `422`  | `spend_cap_exceeded`                                                                                                                                                                                                                  |
| An admin paused spending for the account, organization or API key                                                                                                                                                                     | `403`  | `spend_frozen` (the body carries `frozenScope`: `user`, `organization` or `api_key`, and `frozenAt`; never the reason; not retryable)                                                                                                 |
| A reasoning model spent the caller's own `max_tokens` thinking and produced no answer (a server-chosen budget is a plain `502`)                                                                                                       | `422`  | `output_budget_exhausted`                                                                                                                                                                                                             |
| Free-tier daily credit allowance, overall or for one feature, used up (`Retry-After` is the next UTC midnight)                                                                                                                        | `429`  | `daily_free_limit_reached`                                                                                                                                                                                                            |
| Per-user active API key cap reached                                                                                                                                                                                                   | `400`  | `api_key_user_cap`                                                                                                                                                                                                                    |
| Per-tier agent cap reached                                                                                                                                                                                                            | `400`  | `agent_limit_reached`                                                                                                                                                                                                                 |
| Standing assistant instruction cap reached                                                                                                                                                                                            | `400`  | `instruction_limit_reached`                                                                                                                                                                                                           |
| User storage quota exceeded                                                                                                                                                                                                           | `400`  | `storage_limit_exceeded`                                                                                                                                                                                                              |
| Organization per-file storage ceiling exceeded                                                                                                                                                                                        | `400`  | `org_storage_limit_exceeded`                                                                                                                                                                                                          |
| Per-file size cap exceeded                                                                                                                                                                                                            | `400`  | `file_too_large`                                                                                                                                                                                                                      |
| Key requests-per-minute allowance used up (`Retry-After`; body carries `limit`, `windowSeconds`)                                                                                                                                      | `429`  | `api_key_rate_limit_exceeded`                                                                                                                                                                                                         |
| Key requests-per-day allowance used up (`Retry-After`; body carries `limit`, `windowSeconds`)                                                                                                                                         | `429`  | `api_key_daily_limit_exceeded`                                                                                                                                                                                                        |
| Rate limit exceeded                                                                                                                                                                                                                   | `429`  | -                                                                                                                                                                                                                                     |
| Account tokens-per-minute allowance used up (`Retry-After`)                                                                                                                                                                           | `429`  | `token_rate_limit_exceeded`                                                                                                                                                                                                           |
| Account already has its allowed number of completions in flight                                                                                                                                                                       | `429`  | `concurrency_limit_exceeded`                                                                                                                                                                                                          |
| Database unreachable while authenticating the credential                                                                                                                                                                              | `503`  | - (`Retry-After`; the credential was not judged, so retry rather than re-prompt for a key)                                                                                                                                            |
| A blocking request ran past its server-side deadline (the work is ended, not left running)                                                                                                                                            | `504`  | `request_timeout`                                                                                                                                                                                                                     |
| Generated payload exceeds the platform ceiling, raw-bytes response                                                                                                                                                                    | `303`  | - (`Location` is a signed URL for the payload)                                                                                                                                                                                        |
| Generated payload exceeds the platform ceiling and could not be offloaded                                                                                                                                                             | `413`  | -                                                                                                                                                                                                                                     |
| Referenced resource does not exist                                                                                                                                                                                                    | `404`  | -                                                                                                                                                                                                                                     |
| A completion's `run`, or the run whose usage is read, does not exist or was minted by another user or billing owner (indistinguishable on purpose)                                                                                    | `404`  | `run_not_found` (mint one with `POST /api/v1/completion-runs`)                                                                                                                                                                        |
| A completion's `run` was minted with a budget that cannot spare even a short answer (its settled charges plus in-flight claims leave too little)                                                                                      | `422`  | `run_budget_exhausted` (retry once the run's in-flight requests settle and release their unused claims, or raise the run budget with `POST /api/v1/completion-runs/{runId}/budget`; buying credits does not raise it)                 |
| A run budget change that does not raise it: the new budget is not above the current one, or the run was minted without a budget                                                                                                       | `409`  | `run_budget_not_raised`                                                                                                                                                                                                               |
| Malformed path/query resource id                                                                                                                                                                                                      | `404`  | -                                                                                                                                                                                                                                     |
| Concurrent write lost to another request on the same resource                                                                                                                                                                         | `409`  | - (the loser undoes any side effect, such as refunding a credit reserve; callers retry)                                                                                                                                               |
| Free-tier account calls a model that needs a paid plan (admin-set free-tier allowlist and per-feature rules), or calls with an API key a feature whose rule makes key calls paid-only                                                 | `403`  | `model_requires_subscription` (upgrade, or choose a free-tier model from `GET /api/v1/models`; `reason: "api_key_requires_subscription"` means the feature takes no API key calls from free accounts, so another model does not help) |
| Org-billed API key names a billing organization other than its own                                                                                                                                                                    | `403`  | `billing_organization_mismatch`                                                                                                                                                                                                       |
| The caller's organization policy does not allow the requested model                                                                                                                                                                   | `403`  | `org_model_not_allowed` (choose a model from `GET /api/v1/models`, which lists only allowed ones)                                                                                                                                     |
| The request names a built-in tool the caller's organization policy does not allow                                                                                                                                                     | `403`  | `org_tool_not_allowed` (drop the tool from the request)                                                                                                                                                                               |
| An organization sharing policy refuses a public page or share link (publish routes)                                                                                                                                                   | `403`  | `public_sharing_blocked` or `external_sharing_blocked`                                                                                                                                                                                |
| A skill or Skill Market write would reach people beyond the API key's exposure ceiling, or a key with a ceiling withdraws a listing (skill routes)                                                                                    | `403`  | `exposure_ceiling_exceeded` (the body carries `exposure_ceiling`, and `audience` when the write has one; nothing is held for confirmation)                                                                                            |
| Org-billed API key's organization is gone, or its holder has left it                                                                                                                                                                  | `400`  | - (re-mint the key); the publish routes classify a gone organization as `billing_organization_unavailable`                                                                                                                            |
| Cancel of a job the provider is already rendering and billing                                                                                                                                                                         | `409`  | `not_cancellable` (do not retry; the job runs to its end and is charged if it produces output)                                                                                                                                        |
| Declared client build (`X-Client-Name` + `X-Client-Version`) is below the minimum served for that client                                                                                                                              | `426`  | `upgrade_required` (the body carries `client_name` and `minimum_version`; answered by every transport, auto-documented on every operation, see [section 9](#9-client-versions))                                                       |

The four tool search rows are `400`, not the `422` used for schema failures: the body is well-formed and passes the schema, and whether it is acceptable depends on the requested model (`tool_search_unsupported`, like `unknown_model`) or on how the request's tools relate to each other, which is request semantics rather than body shape.

**[gated]** A contract may only declare statuses from the allowed set (`200`, `201`,
`202`, `204`, `303`, `400`, `401`, `403`, `404`, `409`, `413`, `422`, `429`, `500`, `502`,
`503`, `504`). `426` is not in it on purpose: the client-version gate answers it for every
operation, so `registerContract` injects it the way it injects `405`, and no contract declares it.

A **malformed** resource id is a `404`, not a `400`: a string that is not an ObjectId names a
resource that cannot exist, and telling a caller apart-from-404 that their id was the wrong
_shape_ leaks nothing they need. It is the same answer they already got, since an id-shaped cast
failure used to be remapped to `404` by the error handler.

This row describes the target, not the whole deployed surface. Roughly 27 files guard a malformed
id with a `400` today and have **not** been converged - most inherit it from one of the three
shared access helpers (`server/utils/orgAccess.ts`, `sessionAccess.ts` and a since-removed
plan access helper), the rest are their own guards, concentrated in
`business-links/*`, `sre/*`, `users/[id]/slack-settings.ts`, `fabfiles/[id]/*`,
`[type]/[id]/index.ts` and `data-lakes/[id]/files/[fabFileId]/purge.ts`. Enumerate the current
set rather than trusting this paragraph to stay current:

```
grep -rn --include='*.ts' -A3 'isValidObjectId\|isObjectIdOrHexString\|ObjectId.isValid' \
  apps/client/pages/api apps/client/server | grep -iE 'status\(400\)|BadRequestError'
```

One split is worth knowing about because a client meets it directly: `/api/[type]/[id]` answers
`400` for a malformed id while its child `/api/[type]/[id]/invites` answers `404`. That predates
this row - the child's `404` came from the error handler's cast remap before it was made explicit

- so converging the pair is a behaviour change to schedule, not a regression to chase.

The gate checks only that a status is **in the set**, not that a given _condition_ maps
to the status this table says. That half is review-only - see
[What is not gated yet](#what-is-not-gated-yet). `/api/ai/tts` diverges today: it returns
`401` with `provider_not_configured` for "no usable key is configured"
(`pages/api/ai/tts.ts`), where this table says `503`.

The table maps a condition to the status a **synchronous** response uses. An async
endpoint has already answered `200` by the time the work fails, so the same condition
arrives on the polled job resource carrying the same `errorCode` instead - see
[section 4](#4-long-running-work).

The two provider classifiers are easy to invert, so to be explicit:
`provider_not_configured` means **we** have no usable key for that provider;
`provider_rejected` means the provider **refused** the key we sent.

Oversized generated output is not an error. Every generated-audio endpoint (TTS, music, sound
effects) uploads it to storage and answers a raw-bytes request (`encoding: "binary"`, the
default) with a `303` to a signed URL - HTTP clients follow it and receive the audio - and an
`encoding: "base64"` request with a `200` whose `delivery: "url"` variant carries that URL in
place of the inline payload. A `303` has no body, so its contract response declares
`noBody: true`. One implementation serves all of them: the wire model is
`src/generatedAudio.ts`, the published responses `contracts/audioResponses.ts`
(`generatedAudioResponses`), and the server half `server/utils/generatedAudioDelivery.ts`. A
new audio endpoint declares the shared responses and writes through `deliverGeneratedAudio`;
it does not grow its own size guard.

The `413` is what is left when that offload itself fails, and it carries no classifier: a
classifier would restate the status and nothing more, so `API_ERROR_CODES` deliberately has
no entry for it.

**On 402 vs 422 for credits.** `402 Payment Required` is the more literal reading. We
standardise on `422` anyway, because the `insufficient_credits` / `spend_cap_exceeded`
classifier vocabulary already rides on `422` across chat, `/api/ai/music` and
`/api/ai/sound-effects` (`src/insufficientCredits.ts`), and RFC 9110 still reserves
`402`. Every credit-metered endpoint now agrees, so one caller-side handler covers "out
of credits" across the whole surface.

`402` stays out of the allowed set so an endpoint choosing it fails the build.
`/api/ai/tts` was the last holdout and has been moved onto `422` +
`errorCode: "insufficient_credits"`.

### One error-code vocabulary

Where an error carries a machine-readable classifier it is the field `errorCode`, and its
value comes from **one** enumerated union: `API_ERROR_CODES` (`src/apiErrorCodes.ts`).

Per-surface tuples may _narrow_ it - `QUEST_ERROR_CODES` for quest errors,
`COMPLETION_SSE_ERROR_CODES` for the completions SSE frame, `TTS_ERROR_CODES` for the audio routes - but each declares
`satisfies readonly ApiErrorCode[]`, so a code that is not in the shared union fails the
build. A narrowing is fine; a second union that merely shares the field name is what this
rule forbids, and is what the TTS provider codes were before they were folded in.

Adding a classifier means adding it to `API_ERROR_CODES`, not inventing a local one.

### Streaming surfaces classify in-band

A streaming endpoint validates, authenticates, rate-limits and prices a request before it
commits its `200`, so every failure it can detect up front is an ordinary JSON error with a
real status, declared like any other (`registerContract` injects the `401`, the scope `403`
and the validation status for streaming operations too). Only a failure after the stream has
opened - the provider failing, or credits running out mid-generation - is reported as an
in-band `error` event, and that event is the part of the error surface the status table and
the envelope gate above never see.

**[gated]** A contract with `streaming: true` must publish, in its `200` event schema, a
`type: "error"` variant carrying a required `message` string and an **optional**
classifier (`code` or `errorCode`) whose values come from `API_ERROR_CODES` or a
narrowing of it. The gate probes the schema with `safeParse`: it must accept
`insufficient_credits`, accept `undefined` (an unclassified crash has no billing code to
report), and reject a code outside the shared vocabulary. A bare `z.string()` therefore
fails - which is the point, because an untyped classifier is what left callers
regex-matching the prose `message` to detect mid-generation credit exhaustion.

The field is `code` rather than `errorCode` on the SSE frames: they shipped that way and
are published wire shapes, so what had to be shared was the vocabulary, not the key.

`/api/ai/v1/completions` classifies its frame with `COMPLETION_SSE_ERROR_CODES`: the billing
codes plus `provider_rejected` (the provider refused our credentials), `content_blocked` (the
model's safety classifier declined the request), `output_budget_exhausted` (a reasoning model spent the
caller's whole `max_tokens` thinking; unchanged retries fail the same way) and `provider_error` (any other provider failure). The frame message is sanitized; a raw upstream body never
reaches the client.

The pairing a caller needs is worth stating in the contract `description`: `/api/chat`,
`/api/embed/chat` and `/api/ai/v1/completions` all refuse pre-stream with a classified
`422`, and report only a mid-generation exhaustion in-band.

### Why RFC 9457 is not the answer here

The obvious alternative is `application/problem+json` (RFC 9457): standard, and
generators understand it. We are keeping the bespoke envelope because `error` +
`request_id` is already the published shape across every documented operation and every
generated client, and switching media type plus field names (`error` -> `detail`,
`errorCode` -> `type`) breaks every existing caller for no behavioural gain. The
consistency win this issue is after comes from having _one_ envelope, which the gate now
enforces - not from which envelope it is. Revisit only at a major version.

---

## 2. Naming

- **Wire fields are `snake_case`.** This is what the published surface already leans on
  (`request_id`, `max_tokens`, `poll_url`, `message_received`) and what the
  OpenAI-compatible completions endpoint requires.
- **`operationId` is camelCase** **[gated]** and stable (review-only - a rename is
  indistinguishable from a new endpoint to the gate). It becomes the SDK method name, so
  treat it as public contract.
- Existing camelCase wire fields (`maxTokens`, `maxOutputTokens`, `executionTimeMs`,
  `fabFileId`, `errorCode`) are **deprecated aliases**, not errors. They keep working.

**Alias policy.** A field is never renamed in place. The new spelling is added, both are
accepted, the old one is marked deprecated in the schema with a stated sunset, and it
keeps being accepted until that date passes. Responses continue to emit _both_ spellings
for the whole window. Removing an alias is a major-version change.

---

## 3. Versioning

- **One root: `/api/v1`.** New public endpoints live under `/api/v1/*`. **[gated]**
- Forward-only: a live URL is never renamed or removed. A new shape gets a new path; the
  old path stays and keeps working.
- The other roots in the tree (`/api/ai/v1`, `/api/voice/v2`, `/api/overwatch/v1`) are
  frozen, as is unversioned `/api/*`. They keep serving; nothing new is added to them.
  `scripts/check-contract-gate.sh` enforces this for every handler outside `pages/api/v1`
  (these roots included): it must declare `auth: 'jwtOnly'` or be listed in
  `scripts/contract-gate-api-key-allowlist.txt`.
- **A Lambda exposed through a Function URL needs a contract too.** An `sst.aws.Function` in
  `infra/` with `url:` serves requests with none of the Next.js middleware chain, so the
  handler must be built on `defineLambdaRoute(contract, ...)`: the gate accepts a call in the
  handler file or in a module up to three imports away, reached by a relative or `@workers/*`
  import (the transport is `apps/workers/src/cli/defineLambdaRoute.ts`; a thin entry that
  imports the routed module is fine, see `CliToolHandler`). `scripts/check-contract-gate.sh`
  fails otherwise. Handlers under `premium-generated/` are skipped, since they are re-exported
  from an overlay. The other escape is `scripts/contract-gate-function-url-allowlist.txt`,
  which is frozen debt: entries are only ever removed (the gate prints an already-ported entry
  as INFO but does not fail), and every entry needs a trailing `# reason`.
- `LEGACY_PUBLIC_PATHS` in `assertContractConventions.ts` is the baseline: the seven paths
  already shipped in `apps/client/public/openapi.json` when this rule landed. **The list is
  frozen - entries are only ever removed.** Adding to it is the thing this convention
  exists to prevent.
- Precedent for the one exception: `/api/v1/video-generations` was changed in place (new
  request and response shape) because the upstream provider, Sora, shut down, so no sunset
  window was possible. Its create body is strict so a stale field such as `callbackUrl`
  fails with a 422 rather than being dropped. A future in-place change needs a comparable
  reason; "the new shape is nicer" is not one.
- Second precedent: `files[].url` on `GET /api/v1/quests/{id}` (and the generation-callback
  body) went from a permanent public URL to a presigned one that expires in about an hour.
  The shape is unchanged; only the lifetime is. Keeping the permanent URL would have kept
  generated media readable by anyone holding the link, so no sunset window was offered. It
  shipped as a breaking (`!`) release so SDK consumers that store the URL get a signal.

---

## 4. Long-running work

Lambda caps a response at ~6MB and the proxy integration base64-wraps the body, so any
endpoint returning generated bytes inline eventually hits a ceiling it cannot control
(`server/utils/generatedAudioDelivery.ts` detects it, and the audio endpoints answer with a
signed storage URL instead, see section 1). That is a platform constraint, so it gets one platform answer
rather than three per-endpoint ones.

**The pattern:** anything whose output is not _provably_ bounded returns `202` plus a job
resource the caller polls. A synchronous byte-returning endpoint is allowed only where
the payload has a hard, documented upper bound.

Today there are three shapes for this - chat quest-polling (with an inline `wait: true`
escape), image-generation quest-polling, and fully synchronous audio. Converging them is
follow-up work; new endpoints use `202` + job resource.

**A handoff response must also document how the work can FAIL.** Once the ACK is sent,
no status code is left to carry the outcome: a failed turn polls back as a normal `200`
job resource whose classifier is the only machine-readable signal, and for chat the
failure text lands in `reply` - the same field a real answer uses. So the classifier is
not optional documentation; a contract that publishes only the handoff invites a caller
to consume a credit-exhaustion message as a model reply.

Declare the job resource's outcome fields via `ResponseSpec.pollResult`. It publishes as a
`<operationId><status>PollResult` component that the response points at with an
`x-poll-result` extension rather than as a body of that status, since the body belongs to
the poll operation. Use the same `errorCode` vocabulary as the synchronous `422`s above,
but only for codes that actually reach the job resource - a check made before the job
exists (a spend cap, say) surfaces as a synchronous status on its own route instead, never
on the poll. `POST /api/chat` is the reference.

`agentExecutions.contract.ts` is the exception: its poll target is itself a contract, so it
needs no `pollResult` indirection, and its `error` field stays free prose (the stored
reason carries infrastructure identifiers, not a documented vocabulary) rather than a
classifier.

---

## 5. Scopes

**[gated]** Every `apiKeyOrJwt` contract declares at least one scope. Scope semantics are
OR: a key needs any one of the listed scopes.

**[gated]** A `jwtOnly` or `public` contract declares **no** scopes - they are not
enforced for those auth modes, and declaring them would publish an
`x-required-scopes` that nothing checks.

Scope-less must be a decision, not an omission. All three audio-generation routes -
`/api/ai/tts`, `/api/ai/music` and `/api/ai/sound-effects` - now require `ai:generate`.
TTS shipped without one and carried a `scope-required` exemption for it; that gap was an
accident of what the route shipped with, not a design, and it has been closed.

---

## 6. Response headers

Every response carries `X-Request-ID`. Responses from an endpoint served by `baseApi`
additionally carry the six rate-limit headers set by
`server/middlewares/apiKeyRateLimit.ts` -
`X-RateLimit-{Limit,Remaining,Reset}-{Minute,Day}` - on API-key-authenticated requests.
Reset values are Unix epoch **seconds**.

Every `baseApi` response to a request whose API key validated, the scope `403` included, carries
`X-Api-Key-Scopes`: the calling key's own scopes, comma-separated (empty for a legacy key
with none). It is the one way a key without `api-keys:manage` reads its own scopes, and it
says nothing about other keys, the user, or the organization.

**A contract declares whether it emits them**, via `emitsRateLimitHeaders: true`. This is
declared, not inferred, because reaching that middleware is a transport fact the contract
cannot derive: the Lambda adapter sets no rate-limit headers, and the Fargate SSE route
computes them and then discards them (`sseRoute.ts`). Set the flag if and only if the
handler mounts `baseApi`.

One exception to "every response of a flagged endpoint": the `401`/`403` that
`registerContract` auto-injects for an authenticated route. Those mean `apiKeyAuth`
rejected the credential, and `apiKeyRateLimit` is mounted after it, so it never ran. A
`401`/`403` a **contract declares itself** is a different failure - thrown from the
handler, after the middleware set all six - and does carry them. So the exclusion keys off
who declared the status, not off the status number.

There is no unwindowed `X-RateLimit-Limit`/`-Remaining`/`-Reset`. A client reading those
names gets `undefined`.

The free-tier daily credit cap sets its own three headers, `X-Daily-Credits-{Limit,Remaining,Reset}`
(`freeTierDailyCreditHeaders.ts`). They appear only on a Free-tier caller's turn, whatever the auth
mode, and on its `daily_free_limit_reached` 429. They are credits, not requests, and reset at UTC
midnight rather than on a rolling window.

---

## 7. Deprecation

Nothing published is ever silently removed while anyone is left to warn. Deprecating
anything - a field, an alias, a whole endpoint - means: mark it deprecated in the
contract, state a sunset date in the description, keep serving it until that date, and
announce it before the date rather than after.

For a whole endpoint, that is one field on its contract:
`deprecated: { since, sunset, successor? }` (dates `YYYY-MM-DD`, checked by
`defineEndpoint`). It flags the operation `deprecated: true` in the spec, leads its
description with the sunset and successor, and makes the Next adapter send RFC 9745
`Deprecation`, RFC 8594 `Sunset` and `Link: rel="successor-version"` on every response
the handler produces. `POST /api/ai/music` is the reference.

Undocumented legacy routes still count as published if they are reachable, so they go
through the same window unless nobody is left to warn. Check who calls one first: the
admin **API Key Scope Preflight** tab lists every API key that hit a path prefix over the
90-day usage log, and session traffic is not recorded per route, so also confirm no
first-party code calls it. Only a route with no first-party callers and no recent
API-key traffic may be removed without a sunset window. The legacy TTS aliases
`/api/ai/text-to-speech` and `/api/elabs/text-to-speech` were removed on that basis in
favour of `/api/ai/tts`: no first-party callers, and no API-key traffic in the five
weeks before removal.

---

## 8. Pagination

A list endpoint is **cursor-paginated**, never offset-paginated: an offset re-counts a set that
moved under it and skips or repeats rows, and a cursor does not.

- **Request:** use `PaginationQuerySchema` (`schemas/pagination.ts`) as the contract's
  `queryParams`, or `.extend()` it with filters: `limit` (1-100, default 25) and an optional
  opaque `cursor`.
- **Response:** build the `200` schema with `paginatedResponseSchema(itemSchema)`: the page under
  `data` and `next_cursor`, which is **always present** and `null` on the last page. A caller
  loops until it reads `null`; it never has to test for an absent key.
- **Cursors are opaque.** A caller passes back exactly the `next_cursor` it was given. The server
  helper (`apps/client/server/utils/cursorPagination.ts`) encodes a format version, the scope the
  cursor was issued for and the last id served, and answers `422` for a cursor that is malformed or
  was minted by a different endpoint. Order is by `id`, so a page boundary is stable while rows are
  added or removed around it.
- **Filters are not part of the cursor.** A caller that changes a filter starts again without one.

**[gated]** A `GET` contract whose `200` body has an array `data` field must publish
`next_cursor` as a present, nullable string and accept optional `limit` and `cursor` query params.
A non-`GET` endpoint that happens to return `data` is not a list and is not gated.

A `GET` that genuinely returns a `data` array but is not a list (nothing to page through) carries
a `pagination` conventionExemption stating why, the same escape hatch `status-table` and
`scope-required` use.

This exemption is not live-caller debt, so the exemption policy at the top of this file does not govern it. It records that the list inference misfired on a GET whose `data` array has nothing to page through. Prefer renaming the field over exempting it.

## 9. Client versions

A long-lived client - an SDK pinned in someone's lockfile, a first-party client shipped as a
binary - cannot be redeployed with the server. A change that a stale build does not understand
breaks it silently, and nothing on our side can reach it to fix it. So such a client declares
which build it is, and the server can tell an outdated build to upgrade instead.

**The handshake.** A client sends both request headers on every call:

- `X-Client-Name`: a stable, lowercase name for the client (`[a-z0-9][a-z0-9._-]*`, at most 64
  characters), e.g. `b4m-sdk-ts`.
- `X-Client-Version`: its SemVer 2.0.0 version, e.g. `2.1.0` or `2.2.0-rc.1`.

Both are optional, and **a request that omits either, or sends a malformed value, is never
blocked**: older and third-party clients keep working exactly as before. The transports parse
the pair once (`parseClientIdentity`, `clientVersion.ts`) into a validated `ClientIdentity`, or
nothing.

**The kill switch.** The `minimumClientVersions` admin setting maps a client name to the oldest
version still served, e.g. `{"b4m-sdk-ts": "2.1.0"}`. A request from a listed client whose
declared version has lower SemVer precedence than that minimum gets `426` with the shared
envelope plus `errorCode: "upgrade_required"`, `client_name` and `minimum_version`
(`UpgradeRequiredResponse` in the spec). Exactly the minimum passes; a pre-release of it
(`2.1.0-rc.1`) does not. A client absent from the map is never gated, and changes apply within
15 seconds. The gate fails open: if the setting cannot be read, nothing is blocked.

Every transport runs the same gate (`packages/server-utils/src/middlewares/clientVersionGate.ts`)
ahead of rate limiting and validation: `nextRouteForContract`'s prelude, `defineLambdaRoute`, and
the completions route. That is what makes the injected `426` true on every operation, so a new
transport must call it too. It is a compatibility signal, not an access control: a caller can
always omit the headers.

`426` is borrowed from RFC 9110, which defines it for a protocol change and asks for an
`Upgrade` header. No protocol changes here, so none is sent; the body says what to upgrade to.

**The policy it backs.** Within a version path (`/api/v1`) changes stay additive: new optional
request fields, new response fields, new endpoints (section 3). A client has to tolerate
unknown response fields and enum values it was not built with. `426` is the last resort for
the change that cannot be additive - a security fix a client must pick up, a removal past its
sunset (section 7) - not a substitute for a deprecation window. Raise a minimum only once the
release it names is published, and announce it first, the same as a sunset.

---

## What is not gated yet

Honest list of the rules above that a reviewer still has to catch by hand, so nobody
mistakes "CI passed" for "conventions met":

| Rule                                                             | Why it is not gated                                                                                                                                                                                                                                                                                                                                            |
| ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cursor pagination is enforced in the handler                     | The gate checks that `limit` is bounded 1-100 and `cursor` rejects an empty string. It cannot check that the handler pages with `paginateById` rather than slicing by hand, or that cursors stay opaque. That lives in handler control flow.                                                                                                                   |
| A bespoke error schema is used only where no body is thrown      | Whether a body is thrown or `res.status(...).json(...)`-ed lives in handler control flow, not the contract, exactly like the status-condition rule below. So nothing catches a bespoke schema on a status a throw can reach, which then omits whatever errorHandler adds to that body.                                                                         |
| A condition maps to the status this guide gives it               | The gate checks only that a status is in the allowed _set_. Nothing checks that "no provider key configured" is the `503` the table says - and `/api/ai/tts` returns `401` for it today. Not structurally derivable: the condition lives in handler control flow, not the contract.                                                                            |
| `emitsRateLimitHeaders` matches the handler's middleware chain   | Half of this **is** now gated - the flag is rejected on any auth mode but `apiKeyOrJwt`, since `baseApi` mounts `apiKeyRateLimit` only on the api-key chain. What remains ungated is whether an `apiKeyOrJwt` handler actually mounts `baseApi`. Closing it needs the adapters to assert at runtime in non-prod, the way they already assert response schemas. |
| Wire fields are `snake_case`                                     | Requires walking Zod shapes, and today's schemas deliberately accept camelCase aliases, so the check would fail on arrival. Needs the alias metadata to exist first.                                                                                                                                                                                           |
| `202` + job resource for unbounded work                          | Not structurally detectable - it is a design review question.                                                                                                                                                                                                                                                                                                  |
| An async endpoint documents its poll result's failure classifier | `pollResult` is optional on `ResponseSpec`, and whether a given operation's work can fail after the ACK lives in the processing pipeline, not the contract.                                                                                                                                                                                                    |
