---
title: Private Model Hub
description: Use the models hosted on your organization's Ollama server from the model selector
sidebar_position: 14
last_reviewed: 2026-12-16
tags: [models, ollama, private, beta]
---

# Private Model Hub

*(Beta feature - the **Private Model Hub** toggle is under **Profile > Settings > General > Beta Features**, described in [Profile & Settings](./profile-settings.md#beta-features))*

The Private Model Hub gives you access to models hosted on your organization's Ollama server.

> **Availability:** An administrator turns this feature on. If you do not see the **Private Model Hub** toggle, ask your organization admin to enable it. Administrators see the toggle even when it is off, disabled with the note "Disabled by administrator".

---

## What It Does

Models installed on the Ollama server your administrator configured appear in your model selector alongside standard provider models (OpenAI, Anthropic, Google, etc.). Which models you see depends on what is installed on that server. A model whose Ollama tag ends in `cloud` (for example `gemma4:cloud`) runs on Ollama's cloud service rather than on your server.

## Where the Toggle Is

1. Click your **avatar** in the sidebar footer, then choose **Profile**
2. Go to the **Settings** tab
3. In **General**, scroll to **Beta Features**
4. Find the **Private Model Hub** toggle

The models themselves come from the Ollama server your administrator configured: they appear once an administrator turns on Ollama and sets its backend address.

## Selecting Private Models

Open the model selector in any notebook and look for the models from your Ollama server in the list. Select one and start chatting. For how administrators connect the server, see [AI Models](./ai-models.md#ollama-integration).

---

## Related Features

- [AI Models](./ai-models.md) - Full guide to all supported models
- [Notebooks](./notebooks.md) - Where you select and use models
- [Profile & Settings](./profile-settings.md) - Where the Beta Features section lives
