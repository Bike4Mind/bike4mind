---
title: Extended Thinking
description: Ask a Claude model to reason before it answers, size the reasoning, and handle the thinking blocks that come back on tool turns.
sidebar_position: 6
last_reviewed: 2026-12-16
---

# Extended Thinking

Ask a model that can think to reason before it answers, and keep the thinking blocks it returns when you continue a tool turn.

The request fields are listed in the [generated API reference](https://app.bike4mind.com/api/v1/docs) under `createCompletion`. This page covers how they behave.

## Check the model

`GET /api/v1/models` describes each model:

| Field | Meaning |
| --- | --- |
| `supports_thinking` | The model can think. On any other model the thinking fields are ignored. |
| `reasoning_efforts` | The `reasoningEffort` levels the model acts on, lowest first. Empty when it ignores the option. |
| `reasons_within_output_budget` | Reasoning tokens are spent inside `max_tokens` on every turn. |

## Turn thinking on

Send these in `options`:

```json
{
  "options": {
    "thinking": { "enabled": true },
    "reasoningEffort": "high"
  }
}
```

- `thinking.enabled` asks a model that can think to think on this turn.
- `thinking.budget_tokens` is an integer from 1024 to 32000 (default 16000). It sizes thinking on older Claude models that think with a budget. Adaptive models take `reasoningEffort` instead.
- `reasoningEffort` is one of `none`, `minimal`, `low`, `medium`, `high` or `xhigh`. On Claude, `minimal` maps to `low`, and `none` turns thinking off where the model allows it. Otherwise it runs at the lowest effort.
- The OpenAI (reasoning models only), Kimi (K3 only), DeepSeek and Claude adapters act on `reasoningEffort`. Gemini, xAI and Ollama ignore it.
- A request that sends neither field can still think: some adaptive Claude models think unasked, and the server runs them at `medium` effort.

```bash
curl -N -X POST https://app.bike4mind.com/api/ai/v1/completions \
  -H "Authorization: Bearer $B4M_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "claude-sonnet-5",
    "messages": [
      { "role": "user", "content": "A farmer has 17 sheep, and all but 9 die. How many are left?" }
    ],
    "options": { "thinking": { "enabled": true }, "reasoningEffort": "high" }
  }'
```

## Leave room for reasoning

Reasoning tokens count as output tokens and, on models with `reasons_within_output_budget`, they are spent inside `max_tokens`.

- Omit `max_tokens` to let the server size the ceiling for the model. This is the recommended setting for reasoning models.
- A small `max_tokens` can be used up by reasoning alone. Depending on the provider, the stream then ends with an `error` event with `code: "output_budget_exhausted"`, or ends normally with little or no text and `stopReason: "max_tokens"`. Raise `max_tokens` or omit it, and do not retry it unchanged.
- A final event with `stopReason: "max_tokens"` means the reply was cut off, even though `[DONE]` follows.
- `usage.reasoningTokens`, when present, is a subset of `outputTokens`. It is not billed on top.

## What comes back

On Claude, OpenAI and Gemini models, `content` events carry only the answer. At the `raw` level described below, some other models, such as DeepSeek, Kimi and xAI, stream reasoning inside `<think>...</think>` in `text`. Strip it before you show or store the answer.

Thinking blocks arrive in a different place. On a Claude model through the direct Anthropic API, the `tool_use` event of a tool turn carries them in an optional `thinking` array:

```json
{
  "type": "tool_use",
  "text": "",
  "tools": [{ "name": "get_weather", "arguments": "{\"location\":\"Paris\"}", "id": "toolu_01ABC123" }],
  "thinking": [
    { "type": "thinking", "thinking": "I need the weather first.", "signature": "<signature>" }
  ],
  "usage": { "inputTokens": 120, "outputTokens": 65 }
}
```

Blocks of type `redacted_thinking` carry opaque `data` instead of text. Some other providers put a plain string in the array instead of a block.

How much reasoning an account sees depends on its thinking visibility level, which an administrator sets for free and paid accounts (the defaults are `summary` and `raw`):

- `raw` shows reasoning as the provider sent it.
- `summary` shows it only from models whose provider returns a summary instead of the raw trace (Claude 4 and later). For models that would stream a raw trace, the API does not request reasoning. OpenAI and Gemini models can still reason, but return no reasoning text.
- `none` hides all reasoning text.

On Claude 4 and later, a tool turn still returns its thinking blocks at every level, because they must be echoed back.

## Continue a tool turn

When a `tool_use` event carries thinking blocks, put the blocks first in the assistant message of your next request, unchanged, with their signatures. Do not rebuild them from text. Keep only entries that are objects with a `type`, and leave out bare strings: spliced into `content`, a string becomes text the model appears to have said aloud.

```json
{
  "role": "assistant",
  "content": [
    { "type": "thinking", "thinking": "I need the weather first.", "signature": "<signature>" },
    { "type": "tool_use", "id": "toolu_01ABC123", "name": "get_weather", "input": { "location": "Paris" } }
  ]
}
```

The [tools guide](./tools.md#step-4-send-tool-result-back) shows the whole loop.

## Structured output and thinking

With a `json_schema` `response_format` on the direct Anthropic API, models with adaptive thinking serve the schema through native structured outputs, so thinking can run within `max_tokens`. Older Claude models that think with a budget use a forced tool, which cannot run alongside thinking, and ignore the thinking request. A schema that native structured outputs cannot express, or a request whose documents ask for citations, also keeps the forced tool. The `reasoningEffort` description in the reference has the details.

## Long thinking gaps

While the model thinks, no tokens may stream for a while. The server sends an SSE comment line, `: keep-alive`, every 10 seconds. It has no `data:` prefix, so skip it when you parse the stream.

## Next steps

- [Tools & Function Calling](./tools.md) - The tool loop in full
- [Streaming](./streaming.md) - Event types and the settled event
- [Error Handling](./errors.md) - Stream error codes
