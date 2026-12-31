---
title: Migrate from /api/chat to /api/v1/turns
description: Move from the deprecated POST /api/chat endpoint to POST /api/v1/turns before its 2027-06-30 sunset
sidebar_position: 12
tags: [api, migration, chat]
last_reviewed: 2026-12-16
---

# Migrate from /api/chat to /api/v1/turns

`POST /api/chat` is deprecated, with a sunset date of 2027-06-30: from that day it may stop being served. `POST /api/v1/turns` replaces it: you add a message to a session, or start a new one with `new_session`, and read the reply as a Server-Sent Events (SSE) stream. This page maps the old request and response onto the new ones.

## What you will see on /api/chat

Every response the `POST /api/chat` handler sends, including its errors, now carries these headers. Authentication, scope and method errors (401, 403, 405) and an API key's own rate limit (429) are sent before that step, so they do not carry them:

```text
Deprecation: @1796947200
Sunset: Wed, 30 Jun 2027 00:00:00 GMT
Link: </api/v1/turns>; rel="successor-version"
```

The endpoint keeps being served until the sunset date. The [generated API reference](https://app.bike4mind.com/api/v1/docs) marks it as deprecated.

## The two calls side by side

Old, asynchronous, with a quest id to poll:

```bash
curl -X POST "$B4M_BASE_URL/api/chat" \
  -H "Authorization: Bearer $B4M_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"sessionId": "<session-id>", "message": "Hello", "model": "claude-sonnet-5"}'

curl "$B4M_BASE_URL/api/v1/quests/<quest-id>" \
  -H "Authorization: Bearer $B4M_API_KEY"
```

New, create the session once, then stream each turn:

```bash
curl -X POST "$B4M_BASE_URL/api/v1/sessions" \
  -H "Authorization: Bearer $B4M_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"name": "My session"}'

curl -N -X POST "$B4M_BASE_URL/api/v1/turns" \
  -H "Authorization: Bearer $B4M_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"session_id": "<session-id>", "message": "Hello", "model": "claude-sonnet-5"}'
```

The key needs `ai:chat` or `ai:generate` for turns, and `notebooks:write` or `ai:generate` to create the session separately. To skip that step, send `new_session` instead of `session_id` and turns creates the session for you. List the model ids you can use with `GET /api/v1/models`.

## Request field mapping

Turns request fields are snake_case.

| `/api/chat` | `/api/v1/turns` | Notes |
|-------------|-----------------|-------|
| `sessionId` | `session_id` | The session must already exist. Send exactly one of `session_id` or `new_session`; sending both or neither returns 422. |
| `newConversation`, or omitting `sessionId` with an API key | `new_session` | `true` starts a new session for this turn. The `turn` event carries its `session_id`. A turn that is refused before it starts leaves no empty session behind. |
| `message` | `message` | Unchanged. |
| `model` | `model` | Now required. Look it up with `GET /api/v1/models`. |
| `fileIds` | `message_file_ids` | Files attached to this message. |
| `historyCount` | `history_count` | Defaults to 10. The value reserved for "unlimited" in the web app is rejected with 422. |
| `max_tokens`, `maxTokens`, `maxOutputTokens` | `max_tokens` | One field instead of three aliases. |
| `toolMode` | `tool_mode` | `fast` runs with no tools; `smart` offers the tools suited to the message. If you omit it, the web app defaults apply. |
| `skip_auto_offers` | `skip_auto_offers` | Unchanged. |
| `promptMode` | `prompt_mode` | `raw`, `grounded` or `surface`. |
| `organizationId` | `organization_id` | `null` bills personal credits. If you omit it, turns bills the account you last selected in the web app (see [Who pays for usage](../features/organizations-teams.md#who-pays-for-usage)); `/api/chat` bills you personally. An organization-billed key always bills its organization. |
| `temperature` | `temperature` | Unchanged. |
| `public_lakes` | `public_lakes` | Unchanged. |

Turns also accepts fields `/api/chat` does not have: `top_p`, `thinking` (`{ "enabled", "budget_tokens" }`), `fab_file_ids` and `project_id` (an API key needs `projects:read` and `files:read` to send it).

## Fields with no equivalent

| `/api/chat` | What to do |
|-------------|------------|
| `wait` | Read the SSE stream until the `settled` event. |
| `stream` | Not needed. Turns always stream. |
| Asynchronous polling | Read the stream. If you disconnect, the turn still finishes and is saved to the session; fetch it with `GET /api/v1/quests/{id}`, using the `quest_id` from the `turn` event. |
| `tools`, `enableTools`, `systemPrompt`, `includeSystemPrompt`, `enableMementos`, `enableAgents`, `includePromptDetails` | Not available on turns. If you depend on one of these, keep using `/api/chat` until you can drop it. |

## Behavior differences

- Turns adds the platform's base identity system prompt unless the session has its own authored prompt. `/api/chat` does not, so replies can differ in tone and self-description for the same message.
- Turns needs write access to the session. An unknown session and one you cannot write to both return `404`.
- Running out of credits does not fail the request. The stream opens with status `200` and the `settled` event reports `failed: true` with `error_code: "insufficient_credits"`.
- If your account has a concurrent-request limit, a turn holds its slot until it settles, even if you close the connection early.

## Reading the stream

Each event is a `data:` line holding JSON, and the stream ends with `data: [DONE]`.

```text
data: {"type":"meta","requestId":"..."}
data: {"type":"turn","quest_id":"quest_123","session_id":"<session-id>"}
data: {"type":"delta","quest_id":"quest_123","slot":0,"text":"Hello"}
data: {"type":"settled","quest_id":"quest_123","status":"done","failed":false,"credits_used":12}
data: [DONE]
```

- `delta` appends `text` to reply slot `slot`. `replace` rewrites the slot whole, for example after a retry.
- Thinking models put their reasoning in an earlier slot than the answer.
- `settled` arrives once, after the last slot event. `status` is `done` or `stopped`.
- `error` is sent only when the server could not follow the turn to its end.

## Response mapping

| `/api/chat` | `/api/v1/turns` |
|-------------|-----------------|
| ACK `id` (the quest id) | `turn.quest_id` |
| `sessionId` | `turn.session_id` |
| `response` and `responses` | The `delta` and `replace` slots, accumulated per `slot` |
| `type: "error"` | `settled.failed: true` |
| `errorCode` | `settled.error_code` |
| `status: "stopped"` | `settled.status: "stopped"` |

A refusal without a classified cause, such as a model your plan does not allow, settles as `done` with `failed: true` and an explanation in the slots.
