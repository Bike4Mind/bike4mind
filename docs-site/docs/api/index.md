---
title: API documentation
description: Find the right Bike4Mind API doc, whether a guide, the generated endpoint reference, the TypeScript SDK or an MCP server, and send your first request.
sidebar_position: 1
last_reviewed: 2026-12-16
---

# API documentation

Call Bike4Mind from your own code over HTTPS. The pages here are guides. The endpoint reference is generated from the API's own contracts and lives at [app.bike4mind.com/api/v1/docs](https://app.bike4mind.com/api/v1/docs).

## Which doc do I read?

| You want to | Read |
| --- | --- |
| Learn how a feature works, its limits and a worked example | The guides on this site, listed [below](#guides) |
| Look up an endpoint's fields, status codes or scopes | The [generated API reference](https://app.bike4mind.com/api/v1/docs), explained in [API reference](./reference.md) |
| Call the API from TypeScript or JavaScript with typed requests | [TypeScript SDK](./sdk.md) |
| Give an MCP client, such as Claude Code, access to Bike4Mind | [Bike4Mind MCP Server](./mcp-server.md) |
| Serve your own live functions as MCP tools | [Functions over MCP](./functions-mcp.md) |

## Send a first request

Create an API key as described in [Call the API from a script](../tutorials/call-the-api-from-a-script.md#1-create-an-api-key), then check it:

```bash
curl https://app.bike4mind.com/api/v1/me \
  -H "Authorization: Bearer $B4M_API_KEY"
```

`GET /api/v1/me` needs the `me:read` scope and returns your account, plan and credit balance. On a self-hosted instance, use your own domain in place of `app.bike4mind.com`.

## Guides

- [AI Completions API](./completions/index.md) - stream chat completions, with tools and extended thinking
- [Embeddings](./embeddings.md) - discover models and create text vectors
- [Agents](./agents.md) - create an agent and run it
- [Functions](./functions.md) - write, test, share and call live functions
- [Automate lake research](./automate-lake-research.md) - drive data lake research from code
- [Migrate from /api/chat to /api/v1/turns](./migrate-chat-to-turns.md) - `POST /api/chat` is deprecated; move to streamed session turns before 2027-06-30
- [SDKs & Examples](./examples.md) - JavaScript and Python samples over plain HTTPS
- [Authentication & Authorization](./auth.md) - API keys, JWTs and scopes
- [Error Handling](./errors.md) - read an error, decide whether to retry, and catch async failures

To build an app that signs users in with Bike4Mind, see [Building on B4M](../developers/building-on-b4m.md).
