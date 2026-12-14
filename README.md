<div align="center">

# Bike4Mind

**Your bicycle for the mind in the age of AI.**

An open-core AI knowledge platform - a multi-model workspace where notebooks, autonomous agents, and a RAG knowledge engine work together to augment any cognitive task.

[![Chat on Bike4Mind](https://img.shields.io/badge/chat-Bike4Mind-6d28d9)](https://app.bike4mind.com) &nbsp;
[![License: BUSL-1.1](https://img.shields.io/badge/license-BUSL--1.1-blue)](./LICENSE) &nbsp;
[![Discussions](https://img.shields.io/badge/community-Discussions-24292f)](https://github.com/bike4mind/bike4mind/discussions) &nbsp;
[![GitHub stars](https://img.shields.io/github/stars/bike4mind/bike4mind?style=flat&label=stars&color=6d28d9)](https://github.com/bike4mind/bike4mind)

**[Documentation](https://docs.bike4mind.com)** | **[Web app](https://app.bike4mind.com)** | **[Discussions](https://github.com/bike4mind/bike4mind/discussions)**

</div>

---

## What you can do

- **Use any model.** Swap between Anthropic, OpenAI, Google Gemini, xAI, and local models via Ollama, plus image models.
- **Work in notebooks.** Chat, documents, and context in one workspace.
- **Run agents.** Autonomous ReAct-style agents for complex workflows.
- **Plan multi-step tasks.** Quest Master breaks work into steps, including human-in-the-loop steps.
- **Reason over your documents.** The Knowledge Engine does RAG with smart chunking, vector search, collections, and tagging.
- **Keep what agents make.** Artifacts are reusable snippets, documents, and visualizations.

## Ways to use it

| | |
| --- | --- |
| **Web app** | Sign in at [app.bike4mind.com](https://app.bike4mind.com). Nothing to install. |
| **Desktop** | Chat with AI, run coding agents, and generate images and video from your desktop. Use cloud models, models on your computer, or inference servers you manage. [Desktop guide](https://docs.bike4mind.com/desktop) |
| **CLI** | An AI agent in your terminal: `npm install -g @bike4mind/cli`. [CLI docs](https://docs.bike4mind.com/cli) |
| **API** | Call Bike4Mind from your own code with an API key. [API docs](https://docs.bike4mind.com/api), or see [building an app on Bike4Mind](https://docs.bike4mind.com/developers/building-on-b4m). |
| **Self-host** | Run the open core with Docker Compose. [Self-host docs](https://docs.bike4mind.com/self-host) or [SELF_HOST.md](./SELF_HOST.md). |

Everything else lives in the [documentation](https://docs.bike4mind.com).

## Open core

The engine is public and self-hostable; the multi-tenant hosted service is our business. This repo (BUSL-1.1) holds the agent engine, LLM adapters, CLI, data models, and the self-host path, published as `@bike4mind/*` packages. Operating the hosted service stays commercial and closed. See [the open/closed boundary](./CONTRIBUTING.md#the-openclosed-boundary).

## Contributing

Fork, branch, PR. Setup commands, project layout, and the PR flow are in [CONTRIBUTING.md](./CONTRIBUTING.md). Everyone signs a lightweight CLA on their first PR (you keep your copyright). Please follow the [Code of Conduct](./CODE_OF_CONDUCT.md). Questions go in [Discussions](https://github.com/bike4mind/bike4mind/discussions).

## Security

Report vulnerabilities privately; see [SECURITY.md](./SECURITY.md). Do not open public issues for security problems.

## License

[Business Source License 1.1](./LICENSE) with a broad Additional Use Grant: you may read, modify, redistribute, and make production use of the code, including self-hosting for your own organization and building products on it. You may not offer it to third parties as a competing hosted or managed service. Each released version converts to Apache-2.0 two years after its public release. For alternative licensing, contact **licensing@bike4mind.com**.

(c) 2026 Bike4Mind, Inc.
