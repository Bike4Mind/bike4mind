---
title: Mementos - Intelligent Memory System
description: How Bike4Mind remembers important information from your conversations
sidebar_position: 4
tags: [mementos, memory, ai, conversations]
---

# Mementos - Intelligent Memory System

*(Beta feature - enable in [Profile > Settings > Beta Features](./profile-settings.md#beta-features))*

> **Availability:** An administrator controls whether Mementos is available. If your administrator has not enabled it, the **Mementos** toggle does not appear in **Beta Features** (administrators still see it, marked "Disabled by administrator").

Mementos is Bike4Mind's memory system. It saves personal information from your conversations and brings the relevant parts back into later conversations.

## How to Enable and Access

1. Open the profile menu at the bottom of the sidebar and select **Profile**
2. Go to the **Settings** tab
3. In **Beta Features**, toggle **Mementos** on

Once enabled, a **Mementos** sub-tab appears in **Settings**, next to **General**, where you can view, edit, and delete individual mementos.

A separate **Mementos V2 (ledger)** toggle in **Beta Features** switches that sub-tab to a different memory view. This page describes the classic Mementos view.

## What are Mementos?

Mementos are short memory notes about you, extracted from your messages. Each one has a summary, tags, a weight, and a tier.

## How Mementos Work

### Automatic Memory Creation

After a chat turn, an AI model reviews your message for personal information. It saves:

- Personal preferences, such as "I prefer dark mode"
- Life circumstances, such as where you live or what you do
- Goals and aspirations
- Relationships
- Personal experiences
- Important context about your work, hobbies, or interests

Its instructions tell it to skip general questions, technical help, casual conversation, and code requests, and to return at most 10 mementos per message.

Each memento is rated for importance from 1 to 10, and that rating becomes its weight (100 to 1000). If a new memento is very similar to one you already have in the Hot tier, the existing memento is updated instead of a duplicate being created.

The review runs on the model you chatted with. Temporary chats are never reviewed.

### Recall

Before the AI answers, Bike4Mind compares your message to your Hot mementos by meaning. It adds up to 10 of the closest matches to the AI's context, and only matches above a minimum similarity count. When mementos were used, the reply shows a memory indicator that you can click to see which ones.

### Memory Tiers

Every memento is in one of three tiers:

- **Hot** - where new mementos start. Only Hot mementos are recalled into conversations, and the **Mementos** sub-tab lists only Hot mementos.
- **Warm** - mementos moved out of Hot. They are not recalled.
- **Cold** - mementos moved out of Warm. They are not recalled.

The Hot tier has a size budget of 32,000 characters. The **Mementos** sub-tab shows a **HOT Memory** bar with your usage, and hovering it shows the Hot, Warm and Cold sizes. The bar counts the length of each memento's summary, full content and tags, and takes its limit from an administrator setting. Grooming counts only the summary and tags against 32,000 characters. The memory limit below also counts the new memento's full content.

When the Hot tier reaches 90% of its budget, Bike4Mind moves the lowest-weight, oldest Hot mementos to Warm until Hot is at 80%. It also moves about 15% of the Warm tier, lowest weight first, to Cold. Creating a memento in the sub-tab, importing memories, or changing a memento's tier runs this check. If a memento you create or an import would still not fit in the budget after grooming, it is refused with a "Memory limit exceeded" error.

## Managing Mementos

In the **Mementos** sub-tab you can:

- **Search** - type in the **Search mementos...** box to match summary, type, tier, tags and content
- **Create** - fill in the new row at the top of the table (type, tier, weight, summary, tags) and save it. A notebook must be open to create a memento.
- **Edit** - change a memento's weight (0 to 1000), summary, tier, or tags in the table, then use the save icon
- **Delete** - delete one memento, or use **Delete All** to remove all of them
- **Export CSV** - download your mementos as a CSV file
- **Import Memories** - paste memories from OpenAI, one per line. Each line becomes a separate memento tagged "imported" and "openai".

### Privacy

- Mementos belong to your account, and the API returns only your own
- **Delete All** permanently removes all of your mementos

## Related Features

- [Notebooks](./notebooks.md) - Where memories are created
- [Profile & Settings](./profile-settings.md) - Manage your mementos
- [Knowledge Management](./knowledge-management.md) - Your document knowledge base
