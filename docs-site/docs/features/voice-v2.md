---
title: Voice v2 - Conversational AI
description: Model-agnostic conversational voice powered by ElevenLabs Conversational AI with any B4M reasoning model
sidebar_position: 30
tags: [voice, elevenlabs, conversational-ai]
---

# Voice v2 - Conversational AI

Voice v2 adds a conversational voice call to any notebook session. ElevenLabs handles the audio and the call, and the B4M reasoning model you have selected supplies the responses through a Custom LLM proxy.

Admins create voice agents inside B4M (which provisions the matching ElevenLabs Conversational AI agent automatically) and designate one as the **org-wide default**. Every voice conversation routes through that default agent. Users do not pick an agent. They can optionally layer their own **voice and system-prompt overrides** on top of it.

## How it works

```text
Browser  -- ElevenLabs SDK (signed URL) -->  ElevenLabs Conversational AI agent
                                                  |   (org default voice agent)
                                                  |  (Custom LLM call, per turn)
                                                  v
                                   /api/voice/v2/llm-proxy/chat/completions
                                                  |
                                                  |  (OpenAI-compatible SSE)
                                                  v
                                      Selected B4M reasoning model
```

1. **Admin** creates a voice agent in **Admin > AI > Voice**. B4M calls the ElevenLabs `convai/agents/create` API with the chosen voice, system prompt, and the Custom LLM URL pre-wired. The resulting ElevenLabs agent ID is stored on a B4M `Agent` document (`type: 'voice'`, `provider: 'elevenlabs'`, `isPublic: true`). One voice agent is flagged as the org default (`isDefaultVoiceAgent`).
2. There is no per-user agent selection: every call uses the org default voice agent.
3. **User** starts a call from the notebook toolbar. `POST /api/voice/v2/sessions` resolves the org default voice agent via `agentRepository.findDefaultVoiceAgent()`, reads its `elevenLabsAgentId`, and mints an ElevenLabs signed URL. It returns any per-user `voiceOverrideId` / `voiceSystemPromptOverride` to the browser, which applies them as ElevenLabs overrides (`tts.voiceId`, `agent.prompt.prompt`) when the call starts.
4. `POST /api/voice/v2/sessions` also mints a **signed, session-bound JWT** (the session token) carrying `userId`, `organizationId`, `sessionId`, and `reasoningModelId`, plus other claims. The browser forwards it to ElevenLabs as `customLlmExtraBody.b4m_session`.
5. For each conversational turn, ElevenLabs POSTs an OpenAI-shaped Chat Completions request to `/api/voice/v2/llm-proxy/chat/completions`, echoing the session token under `elevenlabs_extra_body.b4m_session`. The proxy **verifies the token** (signature, audience, expiry) and trusts only its claims as the caller's identity. A missing, invalid, or expired token is rejected with `401`.
6. The proxy runs the latest user utterance through B4M's chat completion pipeline on the notebook session, with the selected reasoning model and a fixed set of built-in tools (web search, knowledge base search and retrieval, current date and time, weather, Wolfram Alpha, math), plus video generation when it is available. It streams the reply back as OpenAI SSE chunks, and ElevenLabs speaks it in the agent's voice. A model's `<think>` reasoning is stripped server-side so it is never spoken. Each turn opens with a short spoken filler phrase (for example "One moment...") while the pipeline runs.
7. Each turn is saved to the notebook session as a quest (prompt plus reply), so the conversation continues in chat after the call ends.

### Ending the call

The agent can hang up on its own when the conversation concludes. You can also end the call yourself at any time with the red button in the toolbar.

- Every B4M-managed voice agent is registered with the ElevenLabs **`end_call`** and **`language_detection`** system tools via `conversation_config.agent.prompt.built_in_tools` (`createElevenLabsAgent` / `updateElevenLabsAgent`), so ElevenLabs includes them in the `tools` of each proxy request and executes the tool call the proxy echoes back.
- The proxy forwards the system tools ElevenLabs offers in `body.tools` to the reasoning model as function tools. Their executors do not run a side effect, they only capture the call. After the turn, the proxy emits the captured calls back as native OpenAI `tool_calls` (`finish_reason: "tool_calls"`).
- Existing agents gain these tools the next time you save an edit that changes the name, voice, system prompt, first message, language or turn-taking settings in the Voice admin tab.

## Admin setup

Voice v2 requires two admin settings plus at least one voice agent created from the Voice admin tab.

### 1. ElevenLabs workspace

1. Create or sign in to an ElevenLabs workspace at https://elevenlabs.io.
2. Create a workspace **API key**. B4M uses it to mint signed URLs, create, read, update and delete Conversational AI agents, and list voices.
3. No agent creation is needed in the ElevenLabs dashboard. B4M provisions agents for you when an admin clicks **New voice agent** below.

### 2. B4M admin settings

Under **Admin > Settings > General**, open the **AI Configuration** tab and find the **Voice Session Service** section:

| Setting                                                                            | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ---------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Enable Voice v2 (Model-Agnostic)** (`voiceV2Enabled`)                            | Gate for the feature, off by default. When off, `POST /api/voice/v2/sessions` returns 403 and the toolbar button is hidden.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| **ElevenLabs Server API Key (Voice v2)** (`elevenLabsServerApiKey`)                | Server-side key used to mint signed URLs, provision agents, and list workspace voices. It is also the org-wide fallback key for ElevenLabs text-to-speech, sound effects and music when a user has no personal key. Marked sensitive.                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| **ElevenLabs Music Concurrency Limit** (`elevenLabsMusicConcurrencyLimit`)         | How many music generations from the music API may run at once on the server key, across all users (default 2). Match it to your ElevenLabs plan: extra requests wait briefly for a free slot, then get a `429` with `Retry-After` and a credit refund.                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| **ElevenLabs Sound-Effects Concurrency Limit** (`elevenLabsSoundConcurrencyLimit`) | How many sound-effect generations from the sound-effects API and chat may run at once on the server key, across all users (default 5). Requests on a personal ElevenLabs key are not counted against either limit.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| **Free voice limits** (`freeTierFeatureAccess`, `voiceConversation` rule)          | `dailyLimit`: minutes of ElevenLabs voice calls (realtime and Voice v2) a free account can use per UTC day (10 when unset, 0 turns the limit off). A call in progress is never cut off, and the limit applies only while `enforceCredits` is on. `maxConcurrent`: how many calls all free accounts together may hold open (when unset, the voice call concurrency limit minus 2; 0 allows none; ignored while the concurrency limit is 0). Paid accounts, admins and developer-tagged users are exempt from both. This rule has no admin editor; set it through the settings API. `freeTierDailyVoiceMinutes` and `voicePaidReservedCalls`, which these replace, still apply where a field is unset. |

### 3. Create voice agents and set the default

Navigate to **Admin > AI > Voice**.

1. Click **New voice agent**.
2. Fill the form:
   - **Name** - the agent's name (for example "British Concierge").
   - **Description** - optional.
   - **First message** - the spoken greeting the agent opens with.
   - **Voice** - pick from the workspace voices dropdown (sourced from ElevenLabs). Each voice has a preview button.
   - **System prompt** - the assistant's instructions.
   - **Turn eagerness** - how readily the agent responds when the user pauses.
   - **Turn timeout (seconds)** - seconds of silence before the agent re-engages (1 to 30).
3. Click **Create voice agent**. B4M calls `convai/agents/create` with the voice, prompt and the Custom LLM URL (`https://<host>/api/voice/v2/llm-proxy`), enables the `custom_llm_extra_body` override permission, and creates a B4M `Agent` document linked to the new ElevenLabs agent.
4. **The first voice agent you create becomes the default automatically.** To change the default, turn on the **Default** switch in another agent's row. At most one default exists at a time, so setting a new one clears the flag on the previous. **Voice sessions fail with a 400 until a default is set**, because every conversation routes through the default agent.

Each row has an actions menu with **Download ElevenLabs config**, **Edit voice agent** and **Delete voice agent**. Deleting removes the B4M agent and, best effort, the ElevenLabs agent. If you delete the default agent and other voice agents remain, one of them becomes the default. Voice agent endpoints require the `settings:manage` admin permission (listing requires `support:read`).

### 4. Verify

1. In **Admin > AI > Voice**, check that the agent you created is listed and its **Default** switch is on.
2. Open a notebook session. The voice button (equalizer icon) appears in the toolbar when the message box is empty. Click it.
3. The status pill should reach **Listening** within a few seconds, and switch between **Listening** and **Speaking** as you talk. The voice should match the org default agent.
4. Speak. The conversation should appear in the notebook as the call proceeds.
5. If a call fails, check the server logs for `[voice-v2/llm-proxy]` entries.

## User-facing usage

- The voice button appears in the notebook toolbar whenever `voiceV2Enabled` is true, the message box is empty, and you are not recording. If the admin setting **Enable Realtime Voice Calls** (`voiceRealtimeEnabled`) is on, the voice button starts a realtime call instead and the Voice v2 button is not shown.
- Hover the idle button to see its cost hint. While a call is active the button turns red, and a status pill shows **Connecting**, **Reconnecting**, **Listening** or **Speaking**. Click the red button to end the call. Errors appear as a toast.
- **Customizing your voice/prompt:** the **Customize** dialog has a **Voice override** (pick a different ElevenLabs voice) and a **System prompt override**. These are saved on your user (`voiceOverrideId`, `voiceSystemPromptOverride`) and applied on top of the default agent at call start. Leave blank to use the agent's own voice and prompt.
- Voice v2 uses the **reasoning model selected in the notebook when you start the call**. Switching models takes effect on your next call. If no model is supplied, the API defaults to Claude Sonnet 4.6.
- Each call is anchored to a notebook session. If you start a call without an open notebook, a new notebook named "Voice", a bullet character and the model id is created and opened.

## Cost & credits

- Replies are charged to the account selected when the call starts. Call time is always charged to your personal credits.
- Each session reserves a pessimistic credit hold up to **5 minutes** of voice time (`MAX_SESSION_SECONDS` in `packages/server-utils/src/voice/voiceSessionLimits.ts`).
- Reservation is skipped when `enforceCredits` is disabled.
- On call end the browser calls `POST /api/voice/v2/sessions/:id/end`, which **reconciles the hold down to the call's connected time and refunds the unused portion** (`creditsForElapsed`). A call that never connected costs nothing. The endpoint is owner-scoped and idempotent. It fires from both the user-initiated end and a natural disconnect.
- A **free account** can use a set number of voice minutes per UTC day (`dailyLimit` of the `voiceConversation` rule). Finished calls and the time running calls have used so far both count. Realtime voice calls count the time ElevenLabs recorded, so a call that never connected uses nothing. At the limit a new call is refused with `429` before anything is reserved. Calls already open keep running, and one can be reconnected to within five minutes of its start, so a day can end slightly over the limit. A free account starts one call at a time: a second start while the first is still being set up gets `409`, and can be retried.
- A user may hold at most **2 concurrent voice sessions** (`MAX_CONCURRENT_VOICE_SESSIONS`).

## Public API

`voices`, `sessions`, and `sessions/{id}/end` are published API endpoints, callable with an API key holding the `ai:generate` scope: `GET /api/v1/voice/voices`, `POST /api/v1/voice/sessions`, and `POST /api/v1/voice/sessions/{id}/end` (operationIds `listVoices`, `createVoiceSession`, `endVoiceSession`; see `/api/v1/docs`). The `/api/voice/v2/*` paths used throughout this page are legacy aliases of the same handlers and keep working. `/api/voice/v2/agents` also requires `ai:generate` for API keys but is not published. The LLM proxy is not an API-key endpoint.

## Troubleshooting

| Symptom                                                                                           | Likely cause                                                                                                                                                                                                                                                                                                            |
| ------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Toolbar button missing                                                                            | `voiceV2Enabled` is false, `voiceRealtimeEnabled` is on, the message box has text, you are recording, or Temporary chat is on with no live call.                                                                                                                                                                        |
| `POST /api/voice/v2/sessions` returns 403                                                         | Feature disabled, the API key lacks `ai:generate`, or the user already has 2 concurrent voice sessions open.                                                                                                                                                                                                            |
| `POST /api/voice/v2/sessions` returns 429 `voice_free_daily_limit`                                | A free account has used its voice minutes for the UTC day. They reset at 00:00 UTC (`Retry-After`). Raise `dailyLimit` of the `voiceConversation` rule in `freeTierFeatureAccess`, or set it to 0 to turn the limit off.                                                                                                |
| `POST /api/voice/v2/sessions` returns 429 `daily_free_limit_reached`                              | A free account has used its daily chat credit allowance (the `chat` rule in `freeTierFeatureAccess`). The turns of a call are chat turns, so a new call needs some of it left; a call in progress is not cut off. It resets at 00:00 UTC (`Retry-After`).                                                               |
| `POST /api/voice/v2/sessions` returns 422 `insufficient_credits`                                  | User is out of credits (or cannot cover the up-front reservation) with `enforceCredits` on.                                                                                                                                                                                                                             |
| `POST /api/voice/v2/sessions` returns 400 "No default voice agent configured"                     | No voice agent is flagged as the org default. Admin > AI > Voice > turn on **Default** for an agent.                                                                                                                                                                                                                    |
| `POST /api/voice/v2/sessions` or `GET /api/voice/v2/voices` returns 503 `provider_not_configured` | `elevenLabsServerApiKey` admin setting is empty.                                                                                                                                                                                                                                                                        |
| `POST /api/admin/voice-agents` returns 502 "Failed to create ElevenLabs agent"                    | API key invalid/expired, ElevenLabs API down, or the request shape is rejected by ElevenLabs. The `detail` string echoes the upstream status and body.                                                                                                                                                                  |
| Proxy returns `401` "Missing b4m_session token" or "Invalid or expired b4m_session token"         | The request carries no valid session token: it is missing, invalid or expired. B4M-created agents have the `custom_llm_extra_body` override permission enabled at create time. A token expires `MAX_SESSION_SECONDS` plus 120 seconds after the call's hold started.                                                    |
| Proxy returns `402` "Voice session has ended"                                                     | The call's credit hold is no longer open (ended, settled, or past its window), so ElevenLabs ends the call.                                                                                                                                                                                                             |
| `GET /api/voice/v2/voices` returns 502 "Failed to fetch ElevenLabs voices"                        | API key is invalid/expired, or the ElevenLabs API is unreachable. Check `elevenLabsServerApiKey` and the server logs for the upstream status code (the response body does not carry it).                                                                                                                                |
| Call stuck at "Connecting"                                                                        | Usually a Content-Security-Policy issue (`connect-src` needs `https://*.elevenlabs.io`, `wss://*.elevenlabs.io`, `https://*.livekit.cloud` and `wss://*.livekit.cloud`) or a `Permissions-Policy` blocking the microphone (it must include `microphone=(self)`). Both are already configured in `apps/client/proxy.ts`. |
| Toast "Microphone access denied"                                                                  | User denied microphone permission. Re-grant via the browser's lock icon next to the URL.                                                                                                                                                                                                                                |

## Security notes

- The `b4m_session` payload is a **signed JWT** (signed with `JWT_SECRET`) minted by `/sessions` and verified by the proxy via `apps/client/server/voice/voiceSessionToken.ts`. The proxy trusts only the verified claims, never raw body fields. The token is scoped by an audience claim and expires `MAX_SESSION_SECONDS` plus 120 seconds after the call's hold started.
- The proxy is `auth: false` because ElevenLabs calls it directly and cannot present a B4M JWT in the `Authorization` header. The signed session token is the authentication.
- Voice v2 does **not** use the per-user ElevenLabs API key configured in profile settings. That key is used for ElevenLabs text-to-speech, sound effects and music, and takes precedence over the server key for those.
- Voice agent admin endpoints (`/api/admin/voice-agents`) require the `settings:manage` admin permission, except listing, which requires `support:read`.

## Related code

- Server: `apps/client/pages/api/v1/voice/sessions/index.ts`, `apps/client/pages/api/v1/voice/sessions/[id]/end.ts` (credit reconciliation), `apps/client/pages/api/v1/voice/voices.ts` (the `voice/v2` files of the same names re-export these), `apps/client/pages/api/voice/v2/llm-proxy/chat/completions.ts`, `apps/client/pages/api/voice/v2/agents.ts`
- Contracts: `b4m-core/common/src/api-contract/contracts/voice.contract.ts`, schemas in `b4m-core/common/src/schemas/voiceApi.ts`
- Session auth & limits: `apps/client/server/voice/voiceSessionToken.ts` (sign/verify JWT), `packages/server-utils/src/voice/voiceSessionLimits.ts` (`MAX_SESSION_SECONDS`, `creditsForElapsed`)
- Admin endpoints: `apps/client/pages/api/admin/voice-agents/index.ts`, `apps/client/pages/api/admin/voice-agents/[id].ts`
- Transport: `b4m-core/voice/src/transports/elevenlabsConversational.ts`
- ElevenLabs REST helpers: `b4m-core/voice/src/elevenLabsAgentsApi.ts`, `b4m-core/voice/src/voicesCache.ts`
- Proxy helpers: `b4m-core/voice/src/llmProxy/translator.ts`, `b4m-core/voice/src/llmProxy/turnHelpers.ts`
- UI (user): `apps/client/app/components/Session/ConversationalVoice/`, `apps/client/app/components/AgentList/AgentsGrid.tsx` (Voice badge), `apps/client/app/components/AgentList/AgentQuickActions.tsx` (edit opens customize for voice agents), `apps/client/app/components/AgentList/VoiceCustomizeModal.tsx` (per-user voice/prompt overrides)
- UI (admin): `apps/client/app/components/admin/VoiceSettingsTab.tsx`
- Schema: `b4m-core/common/src/types/entities/AgentTypes.ts` (search `AgentKind`), `packages/database/src/models/ai/AgentModel.ts` (search `isDefaultVoiceAgent`)
- Admin settings: `b4m-core/common/src/schemas/settings.ts` (search `voiceV2Enabled`)
