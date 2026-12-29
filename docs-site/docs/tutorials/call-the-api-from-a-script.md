---
title: Call the API from a script
description: Create a Bike4Mind API key, check it with curl, list your models, and stream a chat completion from a Node.js script
sidebar_position: 1
last_reviewed: 2026-12-15
tags:
  - tutorial
  - api
---

# Call the API from a script

In this tutorial you call the Bike4Mind API with an API key: first with `curl`, then from a short Node.js script.

**What you'll build:** `ask.mjs`, a script that sends a question to a model of your choice and prints the answer as it streams in, plus the credits the request cost. It takes about 15 minutes.

## Prerequisites

- A Bike4Mind account at [app.bike4mind.com](https://app.bike4mind.com). See the [Quickstart](../getting-started/index.md).
- `curl` and [jq](https://jqlang.org/).
- Node.js 24 or later, for steps 4 and 5.

Creating and using API keys can require a paid subscription or purchased credits. If your account is not eligible, the **Create API Key** button is disabled and the page says why. A completion spends credits from your balance.

## 1. Create an API key

1. In the web app, select your profile card (your avatar and name) at the bottom of the sidebar to open the account menu, then select **More > API Keys**. The **Connections** page opens on its **API Keys** tab.
2. Select **Create API Key**. The **Create New API Key** window opens.
3. Enter a **Name**, for example `tutorial`.
4. The key starts with the **Read-only** preset. That covers step 2 and step 3, but not completions. Under **AI**, also select **Chat**.
5. Select **Create API Key**.
6. Copy the key from **Your API Key** with **Copy**. This is the only time the app shows it.

Keep the key out of your code and out of version control. Put it in an environment variable in your terminal:

```bash
export B4M_API_KEY="<your-api-key>"
```

## 2. Check the key

`GET /api/v1/me` returns your account. It needs the **Account: Read** scope, which the **Read-only** preset includes:

```bash
curl -sS -H "Authorization: Bearer $B4M_API_KEY" "https://app.bike4mind.com/api/v1/me" | jq '{name, tier, credits}'
```

The response has `id`, `name`, `tier`, `subscription`, `credits` and `entitlements`. `credits.balance` is your current balance.

A wrong or revoked key returns `401` with an error body:

```json
{ "error": "Invalid API key", "request_id": "..." }
```

## 3. Pick a model

`GET /api/v1/models` lists the models your key can use, in pages of up to 100:

```bash
curl -sS -H "Authorization: Bearer $B4M_API_KEY" "https://app.bike4mind.com/api/v1/models?limit=100" \
  | jq -r '.data[] | select(.type == "text") | "\(.id)\t\(.name)"'
```

Each line shows a model `id` and its display name. The list depends on your account, so yours may differ from someone else's. Pick any `id` from your list. The examples below use `claude-haiku-5-5`; if it is not in your list, use an `id` that is (the script in step 4 reads it from `B4M_MODEL`). If the response has a non-null `next_cursor`, there are more models: pass it back as `&cursor=<value>` to get the next page.

## 4. Write the script

`POST /api/ai/v1/completions` takes a `model` and a list of `messages`. A successful reply is always a stream of server-sent events: lines that start with `data: ` and carry one JSON event each, ending with `data: [DONE]`.

- `content` events carry the next piece of the answer in `text`. Join them in order.
- `error` events report a failure after the stream started. Use `code` (when present) to tell errors apart.
- The `settled` event carries `creditsCharged`, the credits the request cost.

Errors found before the model runs, such as a bad key, a missing scope or too few credits, come back as JSON with a real HTTP status instead.

Save this as `ask.mjs`:

```js
const baseUrl = process.env.B4M_BASE_URL ?? 'https://app.bike4mind.com';
const apiKey = process.env.B4M_API_KEY;
const model = process.env.B4M_MODEL ?? 'claude-haiku-5-5';
const prompt = process.argv.slice(2).join(' ') || 'Explain what an API key is in two sentences.';

if (!apiKey) {
  console.error('Set B4M_API_KEY first.');
  process.exit(1);
}

const response = await fetch(`${baseUrl}/api/ai/v1/completions`, {
  method: 'POST',
  headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ model, messages: [{ role: 'user', content: prompt }] }),
});

// Errors found before the model runs come back as JSON with a real HTTP status.
if (!response.ok) {
  console.error(`HTTP ${response.status}: ${await response.text()}`);
  process.exit(1);
}

// A successful reply is a stream of "data: <json>" lines, ending with "data: [DONE]".
const decoder = new TextDecoder();
let buffer = '';
let creditsCharged;
for await (const chunk of response.body) {
  buffer += decoder.decode(chunk, { stream: true });
  const lines = buffer.split('\n');
  buffer = lines.pop();
  for (const line of lines) {
    if (!line.startsWith('data: ') || line === 'data: [DONE]') continue;
    const event = JSON.parse(line.slice('data: '.length));
    if (event.type === 'content') {
      process.stdout.write(event.text);
    } else if (event.type === 'error') {
      console.error(`\nStream error (${event.code ?? 'no code'}): ${event.message}`);
      process.exit(1);
    } else if (event.type === 'settled') {
      creditsCharged = event.creditsCharged;
    }
  }
}

process.stdout.write('\n');
if (creditsCharged !== undefined) console.error(`Credits charged: ${creditsCharged}`);
```

The script does not set `max_tokens`. Left out, the server sizes the output limit for the model, which is the recommended choice for reasoning models.

## 5. Run it

```bash
node ask.mjs "Give me three names for a bike shop."
```

The answer prints as it arrives, followed by `Credits charged: <n>`. To use another model, set `B4M_MODEL` to an `id` from step 3:

```bash
B4M_MODEL=<model-id> node ask.mjs "Give me three names for a bike shop."
```

If the request fails, the script prints the status and error body and exits with `1`. Common cases:

- `401`: the key is wrong or revoked.
- `403` with `required_scopes`: the key lacks a scope. Create a key with **AI > Chat** selected.
- `403` with `errorCode` `model_requires_subscription`: your plan does not include that model, or does not include API key calls. Pick another model, unless the body has `reason: "api_key_requires_subscription"`: then API key calls need a paid plan whatever the model. With `reason: "api_key_model_requires_subscription"`, the model is not available to free accounts through the API: pick another model, buy any credits or upgrade.
- `400` with `errorCode` `unknown_model`: the `model` value is not an `id` from step 3.
- `422` with `errorCode` `insufficient_credits`: your balance is too low.

## Next steps

- [AI Completions API](../api/completions/index.md) - streaming events, tool calling and extended thinking in detail.
- [Review a git diff with the CLI](./review-a-diff-with-the-cli.md) - run prompts from the terminal without writing a client.
- [API reference](https://app.bike4mind.com/api/v1/docs) - every public endpoint, generated from the API contracts.
