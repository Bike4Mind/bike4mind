---
title: Sign in to Desktop
description: Sign in to Bike4Mind Desktop, connect to a self-hosted server, or use local models without an account
sidebar_position: 3
last_reviewed: 2026-12-16
tags: [desktop, sign-in, self-hosted]
---

# Sign in to Desktop

Desktop signs in to a Bike4Mind server through your browser. By default that server is [app.bike4mind.com](https://app.bike4mind.com). You can also connect to a self-hosted server, or skip signing in and use local models.

## Sign in with your browser

1. Select **Sign in with browser**.
2. Your browser opens a Bike4Mind page, and Desktop shows a code under **Your code**. Approve this device in the browser.
3. If the browser does not open, visit the address Desktop shows and enter the code.

Desktop stores your sign-in encrypted with your operating system's keychain. If no OS keychain is available, Desktop says so on the sign-in screen: your sign-in cannot be saved securely, you stay signed in until you quit, and you sign in again next time. It also says credentials are never written to disk in plain text.

### Accept policies or finish two-factor setup

If your account must accept updated policies, Desktop shows **Review and accept**. Accept in the browser, then select **I have accepted, continue**.

If your account must finish two-factor setup, Desktop shows **Finish two-factor setup**. Complete it in the browser, then select **Done, continue**.

## Connect to a self-hosted server

To use a [self-hosted Bike4Mind](../self-host/index.md) instead of app.bike4mind.com:

- On the sign-in screen, select **Change server**, or
- Open **Settings > Advanced > Bike4Mind server**.

Choose **Remote URL** and enter the server's address, for example `https://b4m.example.com`. Hosted conversations use this server. Local models are not affected.

Desktop keeps a separate sign-in for each server. Switching back to a server you signed in to before restores that sign-in.

## Use local models without signing in

On the signed-out screen, select **Use local models** to chat with models running in [Ollama](https://ollama.com/download) on your computer. You do not need a Bike4Mind account. If Ollama is not running, Desktop says "Ollama is not running on this computer" and offers **Start Ollama** when Desktop can start it. When Desktop cannot find Ollama, the **Models** screen offers **Install Ollama**, which opens the download page.

See [Local models](./local-models.md) to find, download, and tune models. Sign in later from the account menu.
