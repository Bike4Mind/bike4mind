---
title: Features Overview
description: Overview of Bike4Mind's features and capabilities
sidebar_position: 1
last_reviewed: 2026-12-30
tags: [overview, features, getting-started]
---

# Bike4Mind Features Overview

Bike4Mind is an AI-powered knowledge management platform that combines language models with knowledge organization and collaboration features. Below are its features by category.

## AI & Language Models

### Multi-Model Support

- **Text Models**: GPT, Claude, Gemini, Grok, DeepSeek, Kimi and Llama models. See [AI Models](./ai-models.md).
- **Image Models**: for example GPT Image, FLUX, Gemini image (Nano Banana) and Grok Imagine models
- **Local models**: Ollama

### Chat Controls

- **Streaming Responses**: Responses stream into the chat as they are generated
- **Temperature Control**: Range 0 to 2, for models that accept a temperature
- **Research Mode**: Compare responses from up to 4 different AI models or configurations simultaneously (enable it under **Beta Features**, see [Profile & Settings](./profile-settings.md))

### AI Tools & Functions

Some of the tools you can turn on:

- **Web Search**: Search the web for current information
- **Image Generation**: Create images from text descriptions
- **Mermaid Chart**: Generate flowcharts and diagrams
- **Math Evaluation**: Evaluate mathematical expressions
- **Weather Info**: Look up weather data
- **Dice Roll**: Random number generation
- **Current Date/Time**: Look up the current date and time

## Knowledge Management

- **URL Import**: Create knowledge from a web URL
- **Google Drive Integration**: Link your Google Drive account under **Integrations** to import files

## Memory System (Mementos)

- **Memory Tiers**: Mementos are stored in Hot, Warm or Cold tiers
- **Manual Management**: Create, edit, search and delete mementos in the **Mementos** sub-tab of **Settings** (shown once you enable Mementos)

## Notebooks (Sessions)

- **Branching Conversations**: Fork a conversation from a message
- **Export**: Export your notebooks as JSON, Excel, Word or Markdown with **Export All** in **Settings**

## Organizations & Teams

- **Roles**: Owner, Co-owner, Manager, Billing manager and Member, plus custom roles your team defines
- **Shared Credits**: Spend can be billed to the team's credit pool
- **Usage by Member**: The team usage dashboard shows spend by member

## Developer Features

- **API Keys**: Create personal API keys with selectable permissions, an expiration and per-key rate limits (requests per minute and per day). Teams also have an API keys section on the team page
- **MCP Servers**: Add MCP servers under **Integrations**

## Credits & Billing

- **Buy Credits**: Purchase credits from your profile
- **Subscription Plans**: Upgrade or manage a subscription from your profile
- **Usage Tab**: Credit balance, daily burn rate, estimated days remaining, and spend by key, model, feature and source

## Security & Privacy

- **Two-Factor Authentication**: Authenticator app, passkeys and trusted devices
- **Sign-in Providers**: Google, GitHub and Okta, plus Apple when the server has Apple credentials configured
- **Session Management**: See and sign out your signed-in devices
- **Data Export**: Request a download of your whole account

See [Profile & Settings](./profile-settings.md) for each of these.

## User Experience

- **Dark/Light Mode**: Choose your preferred theme from the account menu
- **Language Support**: Pick a language in **Settings**
- **Keyboard Shortcuts**: See [Keyboard Shortcuts](./keyboard-shortcuts.md)

## Bike4Mind Desktop

Chat with AI, run coding agents, and generate images and video from your desktop. Use cloud models, models on your computer, or inference servers you manage.

- **Download**: [Bike4Mind Desktop](https://github.com/Bike4Mind/desktop-releases/releases/latest) for macOS (Apple silicon), Windows (x64 or ARM64), and Linux (x64)
- **Chat and Code**: general chat, or coding agents grounded in a project folder, optionally in their own Git worktree
- **Local models**: chat with Ollama models on your computer, with or without signing in, or connect inference servers you manage
- **Approvals**: choose how much an agent can do on its own, with standing permission rules

See the [Desktop guide](../desktop/index.md).

## Voice

- **Voice sessions**: See [Voice v2](./voice-v2.md). Choose your preferred voice under **Voice Preferences** in **Settings**.

---

## Learn More

Explore detailed documentation for each feature:

- [AI Models](./ai-models.md) - Supported models and configuration
- [Notebooks](./notebooks.md) - Chat sessions and conversations
- [Mementos](./mementos.md) - Intelligent memory system
- [Knowledge Management](./knowledge-management.md) - Document processing
- [Projects](./projects.md) - Organize your work
- [Agents](./agents.md) - Custom AI assistants
- [Profile & Settings](./profile-settings.md) - Account management
- [Bike4Mind Desktop](../desktop/index.md) - The desktop app for macOS, Windows, and Linux
- [Organizations & Teams](./organizations-teams.md) - Team collaboration
