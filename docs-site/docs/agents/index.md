---
title: AI Agents Documentation
description: What Bike4Mind agents are, how you turn them on, and how they join a chat.
last_reviewed: 2026-12-16
---

# AI Agents Documentation

This section covers Bike4Mind agents: personas you create once and bring into a chat with an @mention or the **Agents** menu.

## What an agent is

An agent is a saved persona that shapes how the assistant answers. When you create one, you set:

- **Agent Name** and **Description**.
- **Trigger Words**: the @handles that summon the agent in chat. At least one is required.
- **Core Personality**: **Major Motivation**, **Minor Motivation**, **Quirk** and **Flaw**, plus further personality fields.
- **Capabilities**: a **Response Style** and a list of **Special Behaviors**.
- A system prompt and model settings, such as a preferred model, temperature and maximum tokens.

When an agent joins a chat, its persona is added to the request as a system prompt. When two or more agents take part, they answer together in one collaborative response.

## Turning agents on

Agents are an experimental feature. You see the **Agents** item in the sidebar, and can open the agent pages, only when both of these hold:

- An administrator has turned on the `EnableAgents` setting.
- The **Agents** toggle in the **Beta Features** section of **Profile > Settings > General** is on. Until you set it yourself, it follows the administrator's `EnableAgentsDefault` setting.

When an administrator has turned agents off, the toggle shows "Disabled by administrator". If you open an agent page while the feature is off for you, the page says "Agents is an experimental feature" and offers an **Open Settings** button.

## How an agent joins a chat

- **@mention**: type one of the agent's trigger words in your message. A mention summons only agents you own, and only when no agent is attached to the chat yet. A matched agent stays attached to the chat. In a shared chat, an agent the chat owner attached also answers for collaborators. An attached agent that neither you nor the chat owner can still open (for example after its share was removed) no longer answers.
- **Agents menu**: switch an agent on in the **Agents** menu in the chat input toolbar. This menu lists the 10 most recently updated agents that you own or that are shared with you. In a new chat, the agents you switch on are attached when you send the first message.

A reply that an agent shaped shows a bar above it: "Agent Response:" for one agent or "Collaborative Response:" for several, followed by a chip for each agent.

## Limits

The number of agents you can own depends on your account level: 2 for a demo user, 10 for a paid user, 20 for a VIP user and 50 for a manager. Administrators have no limit. When you reach it, creating another agent fails with "Agent limit reached for your tier", followed by the maximum.

An agent accepts up to 20 trigger words. Each one starts with `@` followed by 1 to 31 letters, numbers, underscores or hyphens, and cannot start or end with a hyphen. Trigger words are stored in lowercase, and a duplicate that differs only in case is dropped.

## Next steps

- [Quick Start Guide](./quick-start.md) - create your first agent and use it in a chat.
- [Function Calling Tools Manual](./tools/function-calling.md)
- [Agents API](../api/agents.md) - create an agent and run it through the public API.
