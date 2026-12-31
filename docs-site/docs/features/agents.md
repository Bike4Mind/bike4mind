---
title: Agents - Custom AI Assistants
description: Create and customize AI agents with unique personalities, expertise, and behaviors
sidebar_position: 4
tags: [agents, ai, customization, personality]
---

# Agents - Custom AI Assistants

Agents are customizable AI personalities that you can create, configure, and use across your notebooks. Each agent has a unique personality, expertise, and behavior style.

> **Availability:** An administrator can turn this feature on or off. If the toggle is grayed out with "Disabled by administrator", contact your administrator to request access.

## Enabling Agents

Agents is an experimental feature that must be enabled before it appears in your sidebar.

**To enable Agents:**
1. Click your profile card (your avatar and name) at the bottom of the sidebar, then select **Profile**
2. Go to the **Settings** tab
3. Scroll to the **Beta Features** section
4. Toggle **Agents** on

Once enabled:
- **Agents** appears in your left sidebar navigation where you can create, edit, and manage your agents.
- On desktop, an **Agents** button appears in the message composer toolbar, next to the **Tools** button. It opens a panel where you switch individual agents on or off for the current notebook.

An administrator can also turn Agents on by default for users who have never toggled it.

> **Don't see the Agents toggle?** An administrator may need to enable the feature first. Contact your administrator for access.

---

## Overview

Agents let you:
- **Create specialized assistants** for specific tasks
- **Define personalities** with motivations, quirks, and communication styles
- **Use trigger words** to activate agents in conversations
- **Attach agents to a notebook** so they shape its replies

---

## Creating an Agent

### Getting Started

1. Navigate to **Agents** in the sidebar
2. Click **New Agent** or go to `/agents/new`
3. Fill in the configuration sections
4. Click **Create Agent**

**Agent Name** and at least one trigger word are required. The **Create Agent** button stays disabled until both are set.

The form opens in **Simple Mode**, which shows the name, description, avatar, trigger words and system prompt. Click **Full Custom** to show the remaining sections described below, including **Project**, **Style**, **Gender Identity**, the response style and credit settings. When you edit an existing agent, the form shows all sections.

The **Auto Fill** button next to **Create Agent** fills in a random personality, response style, special behaviors, and any empty name, description, system prompt and trigger words.

### Basic Information

| Field | Description |
|-------|-------------|
| **Agent Name** | Your agent's display name |
| **Description** | What the agent does and excels at |
| **Project** | Associate with a project (optional) |
| **Avatar** | Choose or drag in an image. When you edit an existing agent, you can also generate a portrait with the **Generate avatar** button |
| **Style** | Visual style: Modern, Classic, Futuristic, Minimalist, Playful |

### Trigger Words

Trigger words let you invoke your agent by mentioning it in a message.

- Trigger words start with `@` (e.g., `@helper`, `@coder`). If you leave out the `@`, it is added for you.
- After the `@`, use 1 to 31 letters, numbers, underscores or hyphens. A trigger word cannot start or end with a hyphen.
- You can add up to 20 trigger words. Duplicates (ignoring case) are rejected.
- A trigger word in a message only invokes your own agents, and only when no agent is already attached to the notebook. Agents that others shared with you join a chat when you attach them.

**Example:** If your agent has trigger word `@research`, typing "@research find articles about AI" invokes it.

---

## Personality Configuration

### Core Personality

The four fundamental dimensions that define your agent. They are optional, but the **Auto Fill** button fills them in for you:

| Dimension | Description | Example |
|-----------|-------------|---------|
| **Major Motivation** | Primary driving force | "Helping users succeed with complex tasks" |
| **Minor Motivation** | Secondary drivers | "Learning new technologies" |
| **Flaw** | Character weakness | "Sometimes overexplains simple concepts" |
| **Quirk** | Unique personality trait | "Uses nautical metaphors frequently" |

### Agency & Purpose (Optional)

What makes your agent feel like a real being:

- **Personal Mission** - Their burning life purpose
- **Active Project** - What they're currently working on
- **Secret Ambition** - Hidden dream they're pursuing
- **Core Values** - Unshakeable beliefs that guide them
- **Legacy Aspiration** - How they want to be remembered
- **Growth Challenge** - Personal struggle they're working through

### Enhanced Personality (Optional)

Fine-tune communication and behavior:

- **Emotional Intelligence** - How they process emotions
- **Communication Pattern** - How they structure conversations
- **Memory Style** - How they process information
- **Energy Level** - Their energy and pacing
- **Cultural Flavor** - Cultural background and influences
- **Humor Style** - Their sense of humor and wit
- **Backstory** - Their personal history and experiences
- **Problem Solving Approach** - How they approach challenges and problems

---

## Capabilities & Behavior

### Response Styles

Choose how your agent communicates:

| Style | Description |
|-------|-------------|
| **Friendly** | Warm and approachable (default) |
| **Formal** | Professional and structured |
| **Casual** | Relaxed and conversational |
| **Technical** | Precise and detailed |
| **Playful** | Fun and energetic |
| **Concise** | Brief and to the point |
| **Detailed** | Comprehensive and thorough |

### Special Behaviors

Add custom tags that define specific behaviors your agent should exhibit. These are free-form and can be anything relevant to your use case.

---

## Identity Settings

### Gender Identity

The **Gender Identity** field in **Full Custom** offers:

- **Options:** Male, Female, Non-binary, Agender, Genderfluid, Other, Prefer not to say (the default)

---

## System Prompt

The system prompt provides detailed instructions for how your agent should behave with AI.

### Writing System Prompts

- Describe the agent's role and expertise
- Set boundaries and guidelines
- Include specific instructions for common scenarios
- Reference personality traits for consistency

### Auto-Generation

Click the **Generate system prompt** button (the sparkle icon) to create a system prompt from the agent's name, description, personality, response style and special behaviors.

- When you create a new agent, the prompt is assembled in your browser from a template.
- When you edit an existing agent, the prompt is generated by AI using a meta-prompt that an administrator configures in **Admin > Agent Ops**. If none is configured, you see a message asking an administrator to set it up.

The download icon next to it saves the current system prompt as a Markdown file.

---

## Generation Helpers

The sparkle icon buttons in the form help you fill fields:

### Generate Description
Builds a description from the details already in the form (name, personality, response style and special behaviors). It is assembled from a template in your browser.

### Generate Avatar
Available when you edit an existing agent. Creates a portrait image from the saved agent's name, description, personality, visual style and previous generation prompt, so save your changes first for them to count.

### Personality Fields
The sparkle icon on a personality field fills it with random content. When you edit an existing agent and the field already has text, it uses AI to enhance your text instead.

### Auto Fill
Generates a random personality, response style and special behaviors, and fills any empty name, description, system prompt and trigger words.

---

## Using Agents in Sessions

### Activating Agents

1. **Agents button** - On desktop, click the **Agents** button in the message composer toolbar (next to **Tools**) to open the agents panel. Each agent has a toggle that attaches it to, or removes it from, the current notebook.
2. **Trigger Words** - Type one of your own agents' trigger words, such as `@research`, in your message. This works when no agent is attached yet, and the agent is then attached to the notebook.
3. **Proactive Messaging** - Open an attached agent's settings (gear icon) in the agents panel. This appears only in an existing notebook and only when an administrator has enabled agent proactive messages.

### Proactive Messaging

Configure an attached agent to send messages in the notebook on its own. In the **Proactive Messaging Settings** dialog:

- **Enable Proactive Messaging** - Turn the behavior on
- **Active Hours** - Set a **Start Hour** and **End Hour**. The range can run overnight. It uses your browser's timezone.
- **Minimum Interval Between Messages (hours)** - At least 1 hour (24 by default)
- **Custom System Prompt (Optional)** - How the agent should communicate when it starts a message

The messages use the account you had selected when you saved these settings. If you leave that Team, the messages are turned off. Turn them on and save again to use the account you have selected now.

### Multiple Agents

You can attach more than one agent to a notebook:
- Replies are written as one answer from the agents together, drawing on each agent's personality and perspective
- Each agent is toggled separately in the agents panel

---

## Credit Management

### Credit Models

Agents can use credits in two ways:

1. **Your account credits balance** - Uses your account's credit balance
2. **Agent's own credits balance** - Agent has its own credit pool

You choose the credit source in **Full Custom** when you create the agent. It cannot be changed afterwards.

### Managing Credits

- **Transfer Credits** - Move credits from your account to the agent. Transfers go one way only: credits cannot be moved back out of an agent by transfer. Deleting an agent returns its remaining credits to you.
- **Low Credit Warning** - The balance on the agent card turns red when it drops below the low credits threshold (1000 by default, set by an administrator)
- **Credit Display** - The agent card shows the balance in use: **Agent credits** or **Account credits**

---

## Agent Visibility

Agents you create are visible to you. Agents that another user has shared with you also appear in your list and in the agents panel.

---

## Agents Page

### Browsing Agents

On the `/agents` page, use the **Search agents** box to find agents by name, description or trigger word.

### Agent Cards

Each card shows:
- Avatar and name
- Description preview (or "No description provided")
- Trigger words
- Credit balance
- Quick actions (edit, delete)

---

## Tips & Best Practices

### Creating Effective Agents

1. **Clear purpose** - Define what your agent excels at
2. **Consistent personality** - All dimensions should align
3. **Specific triggers** - Use unique, memorable trigger words
4. **Detailed system prompt** - More detail = better behavior

### Personality Design

1. **Start simple** - Core personality is often enough
2. **Add depth gradually** - Layer in agency and enhanced traits
3. **Test and iterate** - Try the agent and refine
4. **Use generation** - AI can spark creative ideas

### For Teams

1. **Document usage** - Include instructions in description
2. **Standardize triggers** - Team-wide naming conventions

---

## Examples

### Research Assistant

```
Name: Research Assistant
Triggers: @research, @investigate
Major Motivation: Finding accurate, relevant information
Quirk: Always cites sources and asks clarifying questions
Response Style: Detailed
```

### Code Reviewer

```
Name: Code Reviewer
Triggers: @review, @codereview
Major Motivation: Improving code quality and teaching best practices
Flaw: Sometimes too nitpicky on style
Response Style: Technical
```

### Creative Writer

```
Name: Muse
Triggers: @muse, @creative
Major Motivation: Inspiring creativity and exploring ideas
Quirk: Speaks in metaphors and vivid imagery
Response Style: Playful
```

---

## Related Features

- [Notebooks](./notebooks.md) - Use agents in conversations
- [Smart Tools](./smart-tools.md) - The **Tools** button next to the **Agents** button in the composer
- [Projects](./projects.md) - Associate agents with projects
- [Subagents](./subagents.md) - Specialized CLI subagents for code exploration, planning, and review
