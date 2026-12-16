---
title: Slack AI Model Configuration
description: How to configure AI model defaults per organization, channel, and agent
sidebar_position: 12
last_reviewed: 2026-12-16
tags: [slack, ai-models, configuration, organization]
---

# Slack AI Model Configuration

Bike4Mind lets you control which AI model is used when responding in Slack at these levels: channel overrides, a custom agent for `@agent`, organization defaults, and system defaults. Org and channel settings are managed from the Slack App Home tab. The custom agent's model preferences are configured in the web app.

## Who Can Configure Models?

Only **Slack workspace admins and owners** whose Slack account is linked to a Bike4Mind account see the **AI Model Settings** section on the App Home tab. Other users are not shown configuration controls.

The **Edit** button for organization defaults appears only when your Slack account is linked to a Bike4Mind account that belongs to an organization.

## Organization Defaults

Organization defaults apply to members of your Bike4Mind organization in every channel, unless a channel override or custom agent setting takes precedence.

### Setting Org Defaults

1. Open the **App Home** tab of the bot in Slack.
2. Scroll to **AI Model Settings** at the bottom.
3. Under **Default Settings**, click **Edit**. The **Org Model Defaults** dialog opens.
4. Configure any combination of:
   - **AI Model** - select from a dropdown of enabled text models, grouped by provider
   - **Temperature (0-2)** - controls response randomness
   - **Max Tokens** - limits response length (1 to 128000)
5. Click **Save**.

Leave a field empty to inherit the system default: Claude Sonnet 5.5, temperature 0.9, 4000 tokens. Claude Sonnet 5.5 does not accept a temperature setting, so the temperature is ignored while that model is in use.

### Clearing Org Defaults

To reset to system defaults, open the **Edit** dialog, clear all fields, and save. **Default Settings** then reads "Using system defaults", followed by the system model, temperature and max tokens in parentheses.

## Channel Overrides

Channel overrides assign a different model to specific channels. A `#research` channel might use a more capable model while `#general` stays on the default.

### Adding a Channel Override

1. In **AI Model Settings**, click **Configure Channel**.
2. Select the target channel.
3. Set the model, temperature, and/or max tokens.
4. Click **Save**.

The channel then appears under **Channel Overrides** with its configuration.

### Editing a Channel Override

Click **Edit** next to the channel override you want to change. The dialog opens pre-filled with the current settings.

### Removing a Channel Override

Click **Remove** next to the channel override. The channel reverts to the other configuration layers.

### Default GitHub Repository per Channel

The channel dialog also accepts a **Default GitHub Owner** and **Default GitHub Repository**. When both are set, the agent's GitHub instructions in that channel tell it to use `owner/repo` when the message does not name a repository.

- Enter the owner (user or organization) and the repo name separately, for example owner `my-org`, repository `my-app`.
- Both fields must be set together. Otherwise saving fails with "Please provide both a GitHub owner and repository, or leave both empty."
- The same instructions tell the agent to use a repository named in the user's message instead of the channel default.
- Clear both fields and save to remove the default.

Configured defaults are shown in the channel overrides list (for example ``Repo: `my-org/my-app` ``).

## Agent Model Configuration

The built-in agents (`@dev`, `@pm`, `@analyst`, `@researcher`, `@agent`) have no model preferences of their own. They use the organization or system defaults.

You can give `@agent` its own model with a **custom agent**:

1. In the web app, create a custom agent. Its **Model Configuration** card has **Model**, **Temperature** and **Max Tokens** fields; leave **Model** on **System Default** to inherit.
2. Open **Profile**, go to the **Integrations** tab, and find **Slack Integration**.
3. Under **Custom Agent for @agent Command (Optional)**, choose your agent.

Only `@agent` uses the custom agent (it replaces the default general-purpose agent for you). `@dev`, `@pm`, `@analyst` and `@researcher` always use the built-in agents.

## How Model Resolution Works

When someone messages an agent, the model is chosen by checking each layer in order:

1. **Channel override** - if the channel has a configuration, use it
2. **Agent config** - the custom agent's preferences, when `@agent` is used with a custom agent
3. **Organization defaults** - the defaults of the user's organization
4. **System defaults** - Claude Sonnet 5.5, temperature 0.9, 4000 tokens

Each field (model, temperature, max tokens) resolves **independently**. A channel override could set only the model while temperature comes from the custom agent and max tokens from the system default.

### Example

Suppose your org default is Model A, your custom agent for `@agent` is set to Model B, and `#engineering` has a channel override for Model C:

- `@agent` in `#general` uses **Model B** (custom agent, no channel override)
- `@agent` in `#engineering` uses **Model C** (channel override wins)
- `@dev` in `#general` uses **Model A** (no model of its own, so the org default)
- `@dev` in `#engineering` uses **Model C** (channel override applies)

## Dynamic Model List

The model dropdown in the dialogs lists text models only:

- Models an admin disabled in the model configuration (**Admin > AI > Models**) are excluded
- Deprecated models are filtered out
- When credits are enforced, text models with no price are not offered
- Models are grouped by provider, under labels such as OpenAI, Anthropic, Bedrock, Gemini, xAI, Moonshot (Kimi), DeepSeek, Ollama, Local model server and AWS

The list is built each time a dialog opens.

## Troubleshooting

### I don't see the AI Model Settings section

- Verify you are a Slack workspace **admin or owner**
- Make sure your Slack account is linked to a Bike4Mind account. The **Edit** button for organization defaults also needs that account to belong to an organization

### The model dropdown is empty

The dialog then shows "No AI models are currently available. Check your LLM API keys and model configurations." Ask an administrator to check the configured API keys and the models in **Admin > AI > Models**.

### Changes don't seem to take effect

- The server logs a "Model config resolved" entry with `modelSource` set to `channel`, `agent`, `org` or `system`, which shows which layer was used. Ask your administrator to check it.
- A channel override wins over the other layers for each field it sets.

---

## Related Features

- [Slack Multi-Workspace OAuth](./slack-multi-workspace-oauth.md) - Connect Slack workspaces to Bike4Mind
- [Organization Slack Integration](./org-slack-self-service.md) - Org-level Slack workspace setup
- [AI Models](./ai-models.md) - Overview of available AI models
- [Organizations & Teams](./organizations-teams.md) - Manage your organization
