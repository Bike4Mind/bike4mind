---
title: Bike4Mind Desktop
description: What Bike4Mind Desktop is, its places, and how it differs from the web app and the CLI
sidebar_position: 1
last_reviewed: 2026-12-16
tags: [desktop, overview]
---

# Bike4Mind Desktop

Chat with AI, run coding agents, and generate images and video from your desktop. Use cloud models, models on your computer, or inference servers you manage.

**[Download Bike4Mind Desktop](https://github.com/Bike4Mind/desktop-releases/releases/latest)** for macOS (Apple silicon), Windows (x64 or ARM64), or Linux (x64). See [Install Desktop](./install.md) for the steps on each platform.

## Places

The rail on the left switches between six places. Press Cmd (macOS) or Ctrl (Windows and Linux) with the place's number to jump to it.

| Place | Shortcut | What it holds |
| --- | --- | --- |
| Chat | Cmd/Ctrl+1 | Your conversations. |
| Code | Cmd/Ctrl+2 | Sessions grounded in a project folder. See [Chat and Code](./chat-and-code.md). |
| Studio | Cmd/Ctrl+3 | Create, Productions and Library, for generating media. Your conversation stays open underneath. |
| Artifacts | Cmd/Ctrl+4 | A searchable list or grid of your account's artifacts, with status and access filters. |
| Agents | Cmd/Ctrl+5 | A board of every session waiting on you, whatever place it lives in. |
| Files | Cmd/Ctrl+6 | Your account's files, the same ones as Files Manager on the web: search, upload, download, rename and delete. Generated media (the former Library) is under Generated media in its sidebar. |

Chat and Code are where conversations live: each one filters the sidebar, and **New** starts a conversation of that kind.

## Settings

Open **Settings** from the account menu. Its pages include **General**, **Notifications and sounds**, **Agents and code**, **Models**, **Connections**, **Permissions**, **Data and privacy**, and **Advanced**. Open **About and updates** with the download icon above the account controls. If the sidebar is hidden, use **About and updates** in Settings.

The account menu also holds **Customize**, **Models** (the model catalog), **Billing**, **Profile**, **Send Feedback**, and **Open Bike4Mind web**.

## How Desktop differs from the web app and the CLI

- **The web app** at [app.bike4mind.com](https://app.bike4mind.com) runs in your browser. Desktop signs in to the same account (or to a server you choose) and uses its hosted models, and **Open Bike4Mind web** in the account menu takes you there.
- **Desktop** also runs tools on your computer: it reads and edits files in folders you share, runs shell commands, and works in Git repositories, behind the approvals you choose. See [Approvals and the sandbox](./approvals-and-sandbox.md).
- **Desktop works without an account** for local models: choose **Use local models** on the sign-in screen to chat without signing in. See [Local models](./local-models.md).
- **The [CLI](../cli/index.md)** runs in your terminal. It reads the model servers you add in Desktop, so the two share that list.

## In this section

- [Install Desktop](./install.md)
- [Sign in](./sign-in.md)
- [Chat and Code](./chat-and-code.md)
- [Approvals and the sandbox](./approvals-and-sandbox.md)
- [Local models](./local-models.md)
- [Model servers](./model-servers.md)
- [Loops](./loops.md)
- [Billing](./billing.md)
