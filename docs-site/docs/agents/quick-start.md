---
title: Quick Start Guide
description: Create a Bike4Mind agent and bring it into a chat with an @mention or the Agents menu.
sidebar_position: 1
last_reviewed: 2026-12-16
---

# Quick Start Guide

This guide walks you through creating your first agent and using it in a chat.

## Prerequisites

- Agents not turned off by an administrator. The `EnableAgents` admin setting is on by default.
- The **Agents** toggle switched on in the **Beta Features** section of **Profile > Settings > General**. Until you switch it yourself, the toggle follows the `EnableAgentsDefault` admin setting, which is off by default. If an administrator has turned agents off, the toggle shows "Disabled by administrator".

## Step 1: Create your first agent

### Open the agents page

1. Select **Agents** in the sidebar.
2. Select **New Agent**. If you have no agents yet, select **Create your first agent** instead. On a narrow screen, **New Agent** shows only a **+** icon.

### Fill in the basics

A new agent form opens in **Simple Mode**, which shows only the essential fields: name, description, trigger words and system prompt. Select **Full Custom** to show every section, including **Capabilities**, **Agency & Purpose** and **Core Personality**; select **Simple Mode** to hide them again.

- **Agent Name**: required.
- **Description**: optional. An agent saved without one gets "No description provided".

### Add trigger words

Under **Trigger Words**, type a word and select **Add** (or press Enter). At least one trigger word is required.

- A trigger word starts with `@`. If you leave it out, it is added for you.
- After the `@`, use 1 to 31 letters, numbers, underscores or hyphens. A trigger word cannot start or end with a hyphen.
- An agent accepts up to 20 trigger words. Trigger words are saved in lowercase, so `@Research` and `@research` count as the same word; adding one that is already in the list shows "This trigger word has already been added".

For example: `@research`, `@research-lead`.

### Add a personality (optional)

In **Full Custom**, fill in **Major Motivation**, **Minor Motivation**, **Quirk** and **Flaw** under **Core Personality**, or select **Auto Fill**. **Auto Fill** generates a random personality, a response style and special behaviors. It replaces whatever is in the **Core Personality** and **Agency & Purpose** fields, **Response Style** and **Special Behaviors**. It also fills in the name, description, system prompt and trigger words, but only where those are still empty: values you typed there are kept.

### Set capabilities (optional)

In **Full Custom**, under **Capabilities**, pick a **Response Style**: Formal, Casual, Technical, Friendly, Playful, Concise or Detailed. Add any **Special Behaviors** as free text.

### Save

Select **Create Agent**. The button stays disabled until the agent has a name and at least one trigger word; hover over it to see what is missing.

## Step 2: Use your agent in a chat

### With an @mention

1. Type one of the agent's trigger words in your message, for example: `@research Can you help me understand photosynthesis?`
2. The reply is written in your agent's persona, and the agent stays attached to the chat.

Which agents a mention brings in depends on the chat:

- In a chat that already exists, the mention is matched by trigger word or agent name against the agents the **Agents** menu lists (see below), which can include agents shared with you. Matching agents are attached before your message is sent, alongside any agents already attached.
- In the first message of a new chat, the mention summons only agents you own, matched by trigger word. It has no effect if you switched on agents in the **Agents** menu before sending.

### With the Agents menu

1. Open the **Agents** menu in the chat input toolbar.
2. Switch on each agent you want in the chat. Switch an agent off to detach it.

The menu lists the 10 most recently updated agents that you own or that are shared with you. In a new chat, the agents you switch on are attached when you send the first message.

### Several agents at once

When two or more agents are attached to the chat, including agents a mention brings in, they answer together in one collaborative response. For example:

```text
@research @writing Can you help me write a research paper about AI ethics?
```

### See which agents answered

A reply that an agent shaped shows a bar above it: "Agent Response:" for one agent or "Collaborative Response:" for several. Each agent has a chip with its name; hover over a chip to see the agent's description.

## Troubleshooting

### The agent does not answer to its @mention

- Check that the mention matches one of the agent's trigger words.
- In the first message of a new chat, a mention reaches only agents you own, and it is ignored if you switched on agents in the **Agents** menu before sending.
- In an existing chat, check that the agent appears in the **Agents** menu, which lists only the 10 most recently updated agents.

### You cannot create another agent

The number of agents you can own depends on your account tier. When you reach it, creating an agent fails with "Agent limit reached for your tier", followed by the maximum.

### Agents is missing from the sidebar

Agents is an experimental feature. Turn on the **Agents** toggle in **Profile > Settings > General**. If it shows "Disabled by administrator", ask your administrator.

## Next steps

- [AI Agents Documentation](./index.md) - an overview of what agents are and how they join a chat.
- [Function Calling Tools Manual](./tools/function-calling.md)
- [Agents API](../api/agents.md) - create an agent and run it through the public API.
