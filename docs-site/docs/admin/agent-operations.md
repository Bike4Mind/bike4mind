---
title: Agent Operations
description: Manage system prompt generation settings and meta-prompt templates for AI agents
sidebar_position: 20
last_reviewed: 2026-12-16
tags: [admin, agents, operations]
---

# Agent Operations

The Agent Operations page, listed as **Agents** in the **AI** section of the admin sidebar, controls how agents get their system prompts: an LLM receives the active "meta-prompt" as its instructions plus the agent's metadata, and writes the agent's system prompt. On this page you manage the meta-prompt versions, the generation model, the rate limit and the on/off switch.

Only full admins can open this page. It is not available to delegated admins, although the admin API routes behind it accept a delegated admin with the `settings:manage` permission (listing versions accepts `support:read`).

## System status overview

The status strip under the page header shows:

| Metric | Description |
|--------|-------------|
| Service | **Enabled** or **Disabled**, from the **Enable system prompt generation** setting |
| Active meta-prompt | "Version N", where N is the settings' current version number, or "None". Creating a version moves this number to the new version even before you activate it, so check the **Status** column for the version actually in use |
| Total generations | Count of system prompts generated so far |
| Rate limit | Minimum seconds between generations for the same agent |
| Model | The model used to generate system prompts |

## Page actions

The page header has two actions next to the help button:

| Action | Description |
|--------|-------------|
| **Create version** | Opens the **Create meta-prompt version** dialog |
| **Repair database** | Runs the repair described in [Database repair](#database-repair) |

The generation model, rate limit and on/off switch are edited in the [Generation settings](#generation-settings) section further down the page.

## Meta-prompt versions

The **Meta-prompt versions** table lists every version, newest first:

| Column | Description |
|--------|-------------|
| Version | Version number, shown as v1, v2, v3 |
| Description | The description entered for the version. A version created with a blank description is saved with "Version N" as its description |
| Status | **Active** for the version in use, **Inactive** for the others |
| Created | When the version was created |

The first version you create is activated automatically. Later versions are created inactive. To make an inactive version the one in use, open the **...** menu on its row and choose **Activate version**. The active row has no menu. Only one version is active at a time, and every system prompt generated after you activate a version uses it.

Versions cannot be edited or deleted. To change the meta-prompt, create a new version and activate it; older versions stay in the table so you can activate one again.

### Creating a new version

The **Create meta-prompt version** dialog has:

- **Description** - a short description of this version (optional).
- **Meta-prompt content** - the meta-prompt text, in a monospace text area (required).
- **Use default template** - fills the content with the built-in PromptCrafter meta-prompt and fills the description.

The default template instructs the LLM to:

1. Establish the agent's core identity and personal mission
2. Highlight agency and purpose: active projects, ambitions and values
3. Capture personality traits, quirks and communication patterns
4. Define interaction style and approach to problem-solving
5. Include practical guidelines for how the agent responds and what makes it distinctive

The **Create version** button in the dialog stays disabled until the content field has text. The server rejects content longer than 50,000 characters.

## Generation settings

The **Generation settings** section at the bottom of the page holds these fields:

| Setting | Description | Range |
|---------|-------------|-------|
| **Model** | The model that writes each agent's system prompt | Dropdown of text models |
| **Rate limit (seconds)** | Minimum seconds between system prompt generations for the same agent | 1-3600 |
| **Enable system prompt generation** | Turns generation on or off | On/Off |

The model and the on/off switch also apply when a user creates an agent from a conversation. With the switch off, a system prompt request fails with "System prompt generation is currently disabled", and creating an agent from a conversation fails with "Agent generation is currently disabled".

If no version is active, a system prompt request fails with "No active meta-prompt found. Please contact an administrator to configure system prompt generation."

A rate-limited request fails with "Rate limit exceeded. Please wait N seconds before generating another system prompt." An agent that has never had a system prompt generated is not rate-limited.

Changes are not saved as you type. A save bar appears at the bottom of the page with **Discard** and **Save (Cmd+S)**. If the rate limit is not a whole number from 1 to 3600, **Save** is disabled and the bar shows why. If you leave the page with unsaved changes, you are asked "Discard unsaved changes?" first.

### Available models

The **Model** dropdown lists the text models in the model catalog (the same catalog `/api/models` returns), best-ranked first. A model that is currently unavailable is shown with "(unavailable)" and cannot be selected; a saved model that has left the catalog is shown with "(no longer available)". Where more than one model has the same name, each label adds the provider (for example "(Bedrock)") so you can tell them apart.

When you save a new model, the server checks it against the models available with the platform's own API keys, not your personal keys. A model that only your personal key provides is rejected.

When a prompt is generated, the saved model is looked up among the models available to the user who asked for it, using that user's API keys. If the saved model is not in that list or is unavailable, generation falls back to another available model.

## Database repair

The **Repair database** button runs a server-side repair of the Agent Operations settings record. It:

- gives a version number to any version that is missing one, and
- activates the first version if no version is active.

When it finishes, a message lists the repairs made and the page reloads its data. If no settings record exists yet, you see "No AgentOps settings found" and nothing changes.

## Best practices

- **Create, then activate** - Create a new version for each change and activate it when ready; the previous version stays available to reactivate.
- **Start from the default template** - Use **Use default template** and edit from there.
- **Check the Status column** - After creating a version, the **Active meta-prompt** tile shows the new number before you activate it; the **Status** column shows which version is in use.
- **Rate limit** - The default is 60 seconds.
- **Repair** - If versions are missing numbers or no version is active, run **Repair database**.

## Related articles

- [System Prompts](./system-prompts.md)
- [Models](./models.md)
- [Admin Settings](./admin-settings.md)
