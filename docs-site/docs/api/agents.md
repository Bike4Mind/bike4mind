---
title: Agents
description: Create an agent with an API key, run it on a task, and learn what the agent assistants save, who can see an agent and where its credits go.
sidebar_position: 5
last_reviewed: 2026-12-16
---

# Agents

An agent is a saved system prompt with an optional model, tool lists and settings. You create one through `/api/v1/agents`, then run it on a task through `/api/v1/agent-executions`. For every field and status code, see **Agents** and, for runs, **AI** in the [API reference](https://app.bike4mind.com/api/v1/docs).

## Prerequisites

You need a JWT or an API key. These are the scopes the steps on this page use:

| Scope | What it allows here |
| --- | --- |
| `agents:read` | List and read agents |
| `agents:write` | Everything on agents, including reading them |
| `ai:generate` | Create a plain session and run an agent in it |
| `ai:chat` | Run an agent and read its runs (`ai:generate` also works). Creating the session then needs `notebooks:write` or `ai:generate` |

## 1. Create an agent

Only `name` is required:

```bash
curl https://app.bike4mind.com/api/v1/agents \
  -H "Authorization: Bearer $B4M_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "Research assistant",
    "description": "Summarizes sources and cites them.",
    "system_prompt": "You are a careful research assistant. Always cite your sources.",
    "trigger_words": ["@research"]
  }'
```

The response is `201` with the agent. Keep its `id`. Field names are snake_case, and an unknown field, such as `systemPrompt`, answers `422` instead of being ignored.

Your plan limits how many agents you can own. Past the limit, the request answers `400` with `errorCode: "agent_limit_reached"`.

## 2. Create a session

A run happens in a session, which the app calls a notebook:

```bash
curl https://app.bike4mind.com/api/v1/sessions \
  -H "Authorization: Bearer $B4M_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"name": "Agent run"}'
```

Keep the `id` from the response.

## 3. Start a run

```bash
curl https://app.bike4mind.com/api/v1/agent-executions \
  -H "Authorization: Bearer $B4M_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "session_id": "<session-id>",
    "agent_id": "<agent-id>",
    "message": "Compare REST and WebSockets for a chat app."
  }'
```

The run is asynchronous: you get `202` with the run's `id`, and nothing is streamed back.

Nobody is there to answer an approval prompt during an API run. Name the tools the agent may use in `tools`: that list limits the run to those tools and approves them in advance. A run that calls a tool needing approval that you did not name fails, and `error` names the tool.

## 4. Read the answer

Poll until `status` is `completed`, `failed` or `aborted`:

```bash
curl https://app.bike4mind.com/api/v1/agent-executions/<run-id> \
  -H "Authorization: Bearer $B4M_API_KEY"
```

`steps` grows while the run works. `answer` holds the result of a completed run, and `error` says why a failed one stopped. Polling does not count against the key's daily request limit; the per-minute limit still applies. The answer is also written to the session as a chat message.

There is a cap on how many runs you can have in progress at once, shared with runs you start in the app. Past it, a new run answers `409`. Wait for one to finish, or stop one with `POST /api/v1/agent-executions/<run-id>/cancel`.

## Who can see and change an agent

- Listing and reading cover the agents you own and the agents shared with you. `is_owner` tells them apart.
- `system_prompt` is `null` on an agent you do not own.
- Only the owner can update or delete an agent. For anyone else those calls answer `404`, the same as an id that does not exist.

An update is a `PATCH`: fields you leave out do not change. Send `null` for `preferred_model`, `temperature` or `max_tokens` to go back to the default.

## Let a model write part of the agent

Four endpoints run a model to fill in one part of an agent you own. They need `agents:write`, and differ in whether they save the result:

| Endpoint under `/api/v1/agents/{id}` | Saves the result? |
| --- | --- |
| `generate-avatar` | Yes, as the agent's portrait |
| `generate-system-prompt` | Yes, replacing the current system prompt |
| `generate-description` | No. Send it back in an update to keep it |
| `enhance-field` | No. It returns the rewritten text |

`POST /api/v1/agents/from-context` creates a whole agent from the messages and files of one of your notebooks.

## Credits an agent holds

`POST /api/v1/agents/{id}/transfer-credits` moves credits from your balance to an agent you own, for agents that spend their own credits. Deleting the agent returns the credits it still holds to you.

## Next steps

- [API reference](https://app.bike4mind.com/api/v1/docs) - every field, limit and status code for these endpoints.
- [TypeScript SDK](./sdk.md) - the same calls with typed arguments.
- [AI Completions API](./completions/index.md) - a single streamed completion, when you do not need an agent.
