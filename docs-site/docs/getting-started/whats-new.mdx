---
title: What's new
description: Where to read the release notes for the Bike4Mind web app, Desktop and CLI, and how to fetch them from a script
sidebar_position: 2
last_reviewed: 2026-12-15
tags:
  - getting-started
  - release-notes
---

# What's new

This page shows you where each part of Bike4Mind publishes its release notes. The notes live in the product, so they are always current; this page does not copy them.

## Web app

Select the **What's New** button (newspaper icon) at the top of the sidebar. It opens a slider with the latest release notes and announcements. The slider can also open by itself when it has something you have not seen yet.

Each release note has a headline, a short summary and a list of changes, each marked as new, improved or fixed. A note appears only after its release is deployed.

## Web app release notes from a script

The same notes are available from a public endpoint. It needs no API key:

```bash
curl -s "https://app.bike4mind.com/api/v1/whats-new?limit=5"
```

The response is a JSON object with `data` (the notes, newest first) and `next_cursor`. Each note has `id`, `release_tag`, `headline`, `summary`, `published_at` (ISO 8601) and `items`; each item has `category` (`new`, `improved` or `fixed`), `text` and `importance` (1 is the most important, 3 the least).

- `limit` is 1 to 100 and defaults to 25. A value outside that range returns `422`.
- To read older notes, pass the `next_cursor` you received back as `cursor`. When `next_cursor` is `null`, there are no more notes.
- Responses are cached for up to about 15 minutes, so a new note can take that long to appear.
- Requests are rate limited per IP address.

For example, to print the date and headline of the five newest notes with [jq](https://jqlang.org/):

```bash
curl -s "https://app.bike4mind.com/api/v1/whats-new?limit=5" | jq -r '.data[] | "\(.published_at)  \(.headline)"'
```

The full schema is in the [API reference](https://app.bike4mind.com/api/v1/docs) under **Release notes**.

## Desktop

Every Desktop release, with its notes, is on the [Desktop releases page](https://github.com/Bike4Mind/desktop-releases/releases). In the app, **Settings > About and updates** shows your version and what changed. See [Install Bike4Mind Desktop](../desktop/install.md#updates) for how updates work.

## CLI

Run `b4m --version` to see the version you have, and `b4m update` to check for and install a newer one. See the [CLI overview](../cli/index.md).

## Next steps

- [Quickstart](./index.md) - start your first chat in the web app.
- [Tutorials](../tutorials/index.md) - build something small end to end.
