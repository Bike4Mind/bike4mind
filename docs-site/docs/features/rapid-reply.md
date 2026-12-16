---
title: Rapid Reply
description: Get instant acknowledgments while your full AI response is being prepared
sidebar_position: 20
last_reviewed: 2026-12-16
tags: [chat, performance, experimental]
---

# Rapid Reply

*(Experimental Feature - listed in [Profile > Settings > Beta Features](./profile-settings.md#beta-features))*

Rapid Reply shows a short acknowledgment while the full AI response is still being generated.

> **Availability:** An administrator controls whether Rapid Reply is available. If the toggle shows "Disabled by administrator", contact your administrator.

---

## How It Works

In a standard notebook, Rapid Reply is requested for a message in these cases:

- The app classifies the message as complex. That happens when the message is sent with Deep Research, image generation, charts or the chess engine, when Research Mode is enabled, or when it matches at least three of these signals: an @ sign or an agent attached to the notebook, more than 150 characters, session files, attached files, one of the words compare, analyze, evaluate, critique or summarize, one of the words why, because or reason, or a date. Before the signals are counted, a message that mentions Jira, GitHub, Confluence, a board, sprint, backlog or epic, or contains an issue key such as ABC-123, is classified contextual instead. Otherwise, when no agent is involved, a message that matches a simple pattern is classified as simple without counting signals.
- The notebook has files attached.

It is not requested for programmatic launches that direct specific tools or carry hidden system context.

When Rapid Reply is requested:

1. A **fast model** chosen for your selected model generates a short acknowledgment based on your prompt. The reply is capped at 50 tokens, and the default instruction asks for one sentence at most.
2. The acknowledgment appears in the chat above the response
3. Your **full response** from the selected model streams in below it. When the full response completes, the acknowledgment is removed

The fast model comes from a mapping that your administrator manages in **Admin > AI > Rapid reply**. If no enabled mapping exists for your selected model, no acknowledgment is generated. Some specialized sessions handle Rapid Reply differently: they request an acknowledgment for every message and use a default fast model when no mapping exists.

## Where to Find It

1. Open the account menu at the bottom of the sidebar (your avatar and name) and select **Profile**
2. Go to the **Settings** tab
3. On the **General** sub-tab, find the **Beta Features** section

The **Rapid Reply** toggle is listed there. The section only appears when your administrator has enabled at least one of these features: Mementos, Artifacts, Agents, Private Model Hub, Research Engine or Rapid Reply. Whether acknowledgments are generated in a standard notebook is decided by the administrator setting `Enable Rapid Reply` (the **Rapid reply** switch in **Admin > AI > Rapid reply**), which is on by default, and not by your toggle.

## Troubleshooting

**No acknowledgment appears, but the full answer arrives normally.** A failure to generate the acknowledgment does not fail your request. It is skipped silently when the fast model configured for your primary model cannot be reached, for example because that model has been retired or disabled and no substitute in its fallback chain is reachable with the configured API keys. Your conversation is unaffected; you just lose the acknowledgment. Ask your administrator to check the Rapid reply admin tab, where an affected model mapping is flagged "Model unavailable".

**The acknowledgment reads differently than usual.** When the configured fast model is retired, the platform substitutes a reachable model from the fallback chain, so a different model can write it.

---

## Related Features

- [Notebooks](./notebooks.md) - Where Rapid Reply appears
- [AI Models](./ai-models.md) - Models that power responses
- [Profile & Settings](./profile-settings.md) - Where the toggle is listed
