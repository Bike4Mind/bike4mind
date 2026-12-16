---
title: Performance Telemetry
description: How Bike4Mind collects and protects pseudonymized performance telemetry
sidebar_position: 22
last_reviewed: 2026-12-16
tags: [telemetry, privacy, gdpr, settings]
---

# Performance Telemetry

Bike4Mind collects pseudonymized performance telemetry to monitor service reliability and detect anomalies. This page explains what we collect, how we protect your privacy, and how to control your preferences.

## What We Collect

Telemetry captures operational metadata from AI completions, not your prompts or responses.

| Data | Examples |
|------|----------|
| **Model metrics** | Which AI model was used, response time, token counts |
| **Performance** | Latency, cache hit rates, cost per request |
| **Anomalies** | Context overflow, tool failures, slow responses |
| **Tool usage** | Which tools were invoked, success/failure counts |

## What We Never Collect

- Your prompts or messages
- AI responses or generated content
- Your name, email, or any direct identifiers in the telemetry data itself
- Uploaded files or their contents

At **Enhanced**, telemetry includes redacted tool error text (see below). A tool's error message can repeat part of what was sent to the tool, so a short piece of a request can end up in it.

## Privacy Protection

The telemetry data itself contains no user ID. It carries a **pseudonymous** hash (HMAC-SHA256) of your user ID, your organization ID and the date, keyed with a salt that changes daily. The telemetry is stored inside the record of the message it describes, and that record also holds your user ID, your organization, your prompt and the reply. This means:

- A different hash is generated each day for the same user, so the hash alone does not link one day's records to another's
- There is no separate table that maps hashes to users, but the message record links the telemetry to you until the telemetry is deleted
- Export and deletion find your records by recomputing your hashes for the retention window

## Your Consent Choices

You can choose your telemetry level at any time in the **Help Improve Bike4Mind** card under **Profile > Settings > General > Beta Features**. The **Beta Features** section appears only when your administrator has enabled at least one of Mementos, Artifacts, Agents, Private Model Hub, Research Engine or Rapid Reply.

### None
- No telemetry is collected
- The telemetry we can identify from the last 90 days is deleted, and the settings card tells you whether the deletion was confirmed
- You can re-enable at any time

### Basic (default)
- Operational metrics: model selection, response times, token counts, tool success/failure rates, cache use, costs, truncation and anomaly flags
- Excludes fields that could fingerprint your behavior: system prompt details, feature contributions, request metadata, capture errors and tool error text

### Enhanced
- Everything in Basic, plus detailed diagnostics: per-layer system prompt details (name, source, token count and whether it was included), what each feature contributed (tokens, time, success), request metadata (query complexity and counts of history messages, attached files and mementos, plus the names of enabled features), capture errors, and tool error text. Tool error text is redacted first (file paths, email addresses, key-like strings, IP addresses, URL paths and queries, IDs, phone numbers) and cut to 200 characters
- Not the default: you choose it yourself
- Helps us diagnose complex issues faster

## Turning Telemetry Off

1. In the **Help Improve Bike4Mind** card under **Profile > Settings > General > Beta Features**, click **None**.
2. In the **Stop Telemetry Collection** dialog, click **Stop & Delete**. This cannot be undone.
3. Collection stops and the card reads "Collection is stopped."
4. Bike4Mind deletes the telemetry it can identify from the last 90 days, then checks that none of it is left.
5. When the check passes, the card shows "Deleted the telemetry we could identify from the last 90 days."

If the deletion cannot be confirmed, the card says so and shows a **Retry deletion** button. Collection stays stopped while you retry. You can also click **None** and **Stop & Delete** again to run the deletion and the check again. If a retry still cannot confirm the deletion, contact support.

The confirmation appears right after the deletion runs. It is not shown again after you reload the page.

## Your Own Context Breakdown

Each message in a notebook has a **Context** entry in its message menu. It opens a breakdown of that one turn: token counts by category (system prompts, lake content when it was recorded, tool definitions, attached files, conversation history, memory, URL content, your message and free space in the context window), each system-prompt layer with whether it was delivered and why not, the tools offered with their calls, failures and time, what retrieval did, and the cache read/write split.

- **Your own turns only.** People you share a notebook with cannot open it, and neither can Bike4Mind administrators - their inspector reads only the pseudonymized telemetry described above.
- **Counts and names, not message content.**
- **Available at Basic and Enhanced.** At None the entry is hidden and the request behind it is refused.
- **Independent of the administrator's sharing setting.** If your administrator has not enabled telemetry sharing, nothing is sent to us, but your level still decides whether you can open this view.
- **Computed on demand, never stored.** It is derived from the message in your notebook rather than from your telemetry record, so it lasts exactly as long as that message does and disappears when you delete it. Telemetry records are still deleted at 90 days.

## Data Retention

Telemetry records are **automatically deleted after 90 days**. The cleanup runs daily.

When you change your telemetry level, export your telemetry or opt out, the change is written to an audit log with your user ID, your IP address shortened (the last part of an IPv4 address is set to 0; an IPv6 address keeps only its first 48 bits) and your browser's user agent. Audit log entries are deleted after 365 days.

## Your Rights

- **Opt out at any time** - Switch to "None" to stop collection and delete the telemetry we can identify from the last 90 days. The settings card confirms the deletion, or offers a retry if it cannot; if a retry still cannot confirm it, contact support
- **Export your data** - At Basic or Enhanced, click **Export telemetry data** next to the telemetry level buttons to download a JSON file of the telemetry records we can identify as yours. The card shows "No telemetry data yet" if there are none. This does not include your notebooks or files; use **Export All** on the Notebooks and Knowledge Files cards in General settings for those
- **Right to erasure** - Runs when you opt out
