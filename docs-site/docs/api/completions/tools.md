---
title: Tools & Function Calling
description: Define tools on a completion request, run the calls the model makes in your own code, and send the results back, including thinking blocks and tool search.
sidebar_position: 5
last_reviewed: 2026-12-16
---

# Tools & Function Calling

Give the model functions to call. You run them in your own code and send the results back in the next request.

The request fields are listed in the [generated API reference](https://app.bike4mind.com/api/v1/docs) under `createCompletion`. This page covers how the loop behaves.

## How the loop works

1. You send `tools` with the request.
2. The model answers with a `tool_use` event that names the calls it wants.
3. You run the calls yourself. The API never runs a `tools` entry for you.
4. You send a new request that repeats the conversation, adds the assistant turn and adds a `tool_result` for each call.
5. You repeat until a response comes back with no tool calls.

Every request carries the whole `messages` history and the same `tools`. The Anthropic adapter drops every `tool_use` and `tool_result` block from a request that sends no `tools`, so keep sending them on the follow-up requests.

## Define a tool

Send `tools` at the top level of the request body, or as `options.tools`. If both are present, the top-level value wins. Each entry wraps the definition in `toolSchema`:

```json
{
  "toolSchema": {
    "name": "get_weather",
    "description": "Get the current weather for a city.",
    "parameters": {
      "type": "object",
      "properties": {
        "location": { "type": "string", "description": "City name" }
      },
      "required": ["location"]
    }
  }
}
```

- `name`, `description` and `parameters` are required. `parameters` is a JSON Schema object whose `type` must be `"object"`.
- `strict` (boolean) and `defer_loading` (boolean, see [Tool search](#tool-search)) are optional.
- `cache_control` is accepted and not forwarded to the provider.

`GET /api/v1/models` reports `supports_tools` for each model.

## Step 1: Send the request

```bash
curl -N -X POST https://app.bike4mind.com/api/ai/v1/completions \
  -H "Authorization: Bearer $B4M_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "claude-sonnet-5",
    "messages": [{ "role": "user", "content": "What is the weather in San Francisco?" }],
    "tools": [
      {
        "toolSchema": {
          "name": "get_weather",
          "description": "Get the current weather for a city.",
          "parameters": {
            "type": "object",
            "properties": { "location": { "type": "string" } },
            "required": ["location"]
          }
        }
      }
    ]
  }'
```

## Step 2: Read the tool_use event

Text the model writes before a call arrives as ordinary `content` events. The calls arrive on a `tool_use` event:

```json
{
  "type": "tool_use",
  "text": "",
  "tools": [
    {
      "name": "get_weather",
      "arguments": "{\"location\":\"San Francisco\"}",
      "id": "toolu_01ABC123"
    }
  ],
  "usage": { "inputTokens": 120, "outputTokens": 65 }
}
```

- `arguments` is a JSON string. Parse it.
- `id` pairs the call with its `tool_result`.
- A single event can carry several calls in `tools`.
- `tools` is the full list so far. Some providers repeat it on a later `tool_use` event, so use the last one.
- On a Claude model through the direct Anthropic API, the event can also carry a `thinking` array. See [Extended Thinking](./extended-thinking.md#continue-a-tool-turn).
- On a Gemini model a call can carry `thought_signature`. Send it back unchanged as `thought_signature` on the matching `tool_use` block. Without it, Gemini 3 and later never see that call or its result. The API removes the field before a request reaches any other provider.

## Step 3: Run the tool

Run the call in your code and keep its output. `arguments` is model output, so validate it before you act on it.

## Step 4: Send Tool Result Back

Send the conversation again with two messages added: an `assistant` message that repeats the turn, and a `user` message with one `tool_result` block per call.

```json
[
  { "role": "user", "content": "What is the weather in San Francisco?" },
  {
    "role": "assistant",
    "content": [
      { "type": "text", "text": "Checking." },
      {
        "type": "tool_use",
        "id": "toolu_01ABC123",
        "name": "get_weather",
        "input": { "location": "San Francisco" }
      }
    ]
  },
  {
    "role": "user",
    "content": [
      {
        "type": "tool_result",
        "tool_use_id": "toolu_01ABC123",
        "content": "{\"temperature_c\":21,\"condition\":\"Sunny\"}"
      }
    ]
  }
]
```

- `input` is the parsed `arguments`.
- `tool_result.content` is a string or an array of blocks.
- Answer every `tool_use` with a `tool_result` that has the same id. On the Anthropic adapter, an unmatched block is repaired or stripped rather than sent as is.
- If the `tool_use` event carried `thinking` blocks, put them first in the assistant content, unchanged.

## Step 5: Read the final answer

When the model needs no more tools, the stream carries only `content` events, then the `settled` event and `data: [DONE]`. See [Streaming](./streaming.md).

## Complete loop

This Node.js 20 script runs the whole loop with one stand-in tool. It reads each stream, rebuilds the assistant turn, answers every call and stops after five rounds.

```javascript
const BASE = process.env.B4M_BASE_URL ?? 'https://app.bike4mind.com';
const API_KEY = process.env.B4M_API_KEY;

const tools = [
  {
    toolSchema: {
      name: 'get_weather',
      description: 'Get the current weather for a city.',
      parameters: {
        type: 'object',
        properties: { location: { type: 'string', description: 'City name' } },
        required: ['location'],
      },
    },
  },
];

// Stand-in for your own code.
const localTools = {
  get_weather: ({ location }) => ({ location, temperature_c: 21, condition: 'Sunny' }),
};

// Reads one completion stream and returns the assistant turn it described.
async function readTurn(body) {
  const response = await fetch(`${BASE}/api/ai/v1/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${await response.text()}`);

  const turn = { text: '', toolCalls: [], thinking: [] };
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true });
    const frames = buffer.split('\n\n');
    buffer = frames.pop() ?? '';
    for (const frame of frames) {
      if (!frame.startsWith('data: ')) continue; // ': keep-alive' comments
      const data = frame.slice('data: '.length);
      if (data === '[DONE]') return turn;
      const event = JSON.parse(data);
      if (event.type === 'error') throw new Error(`${event.code ?? 'error'}: ${event.message}`);
      if (event.type === 'content' || event.type === 'tool_use') turn.text += event.text;
      if (event.type === 'tool_use') {
        turn.toolCalls = event.tools ?? [];
        if (event.thinking) turn.thinking = event.thinking;
      }
    }
  }
  throw new Error('Stream ended without [DONE]');
}

const messages = [{ role: 'user', content: 'What is the weather in San Francisco?' }];

for (let round = 0; round < 5; round += 1) {
  const turn = await readTurn({ model: 'claude-sonnet-5', messages, tools });
  if (turn.toolCalls.length === 0) {
    console.log(turn.text);
    break;
  }

  messages.push({
    role: 'assistant',
    content: [
      // Signed thinking blocks go back verbatim; bare strings are not blocks.
      ...turn.thinking.filter(block => typeof block === 'object' && block !== null && 'type' in block),
      ...(turn.text ? [{ type: 'text', text: turn.text }] : []),
      ...turn.toolCalls.map(call => ({
        type: 'tool_use',
        id: call.id,
        name: call.name,
        input: JSON.parse(call.arguments ?? '{}'),
        ...(call.thought_signature ? { thought_signature: call.thought_signature } : {}),
      })),
    ],
  });
  messages.push({
    role: 'user',
    content: turn.toolCalls.map(call => ({
      type: 'tool_result',
      tool_use_id: call.id,
      content: JSON.stringify(localTools[call.name](JSON.parse(call.arguments ?? '{}'))),
    })),
  });
  if (round === 4) throw new Error('Tool loop did not finish in 5 rounds');
}
```

## Tool search

On a model whose `GET /api/v1/models` row has `supports_tool_search: true`, you can keep a large tool catalog out of the model's context until it needs a tool. Set `defer_loading: true` inside `toolSchema` on the tools to hold back, and add a `serverTool` entry for Anthropic's tool search:

```json
{
  "tools": [
    {
      "toolSchema": {
        "name": "get_weather",
        "description": "Get the current weather for a city.",
        "parameters": { "type": "object", "properties": { "location": { "type": "string" } } }
      }
    },
    {
      "toolSchema": {
        "name": "get_stock_price",
        "description": "Get the latest price for a ticker.",
        "parameters": { "type": "object", "properties": { "ticker": { "type": "string" } } },
        "defer_loading": true
      }
    },
    { "serverTool": { "type": "tool_search_tool_regex_20251119", "name": "tool_search_tool_regex" } }
  ]
}
```

- The other search tool is `{ "type": "tool_search_tool_bm25_20251119", "name": "tool_search_tool_bm25" }`.
- At least one tool, or a `serverTool` entry, must stay non-deferred.
- The server runs the search. The stream carries `provider_block` events (`{ "type": "provider_block", "provider": "anthropic", "block": { ... } }`). Echo each `block` back unchanged, in order, in the assistant message of the next request. Never answer one with a `tool_result`.
- When the search loop reaches its iteration limit, the stream ends with `stopReason: "pause_turn"`. Send the conversation again with that assistant turn's provider blocks echoed.
- On any other model, `defer_loading` is ignored and a `serverTool`, `tool_reference` or echoed search block is refused with a `400`.
- A `tool_addition` or `tool_removal` system message can load or unload a declared tool mid-conversation on a model with `supports_tool_changes: true` served by the direct Anthropic API.

The `400` error codes for these requests, such as `tool_search_unsupported`, `all_tools_deferred` and `unknown_tool_reference`, are listed in the reference.

## Next steps

- [Extended Thinking](./extended-thinking.md) - Use reasoning with tool calls
- [Streaming](./streaming.md) - Event types and the settled event
- [Error Handling](./errors.md) - Status codes and stream error codes
- [Code Examples](./examples/javascript.md) - More complete implementations
