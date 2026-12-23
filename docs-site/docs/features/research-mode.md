---
title: Research Mode
description: Compare responses from multiple AI models simultaneously to find the best results for your needs
sidebar_position: 10
last_reviewed: 2026-12-16
tags: [research, comparison, models, experimental]
---

# Research Mode

*(Experimental Feature - enable in [Profile > Settings > General > Beta Features](./profile-settings.md#beta-features))*

Research Mode runs the same prompt against up to four model configurations at once so you can compare the responses.

---

## Overview

### Why Use Research Mode?

- **Compare models**: See how Claude, GPT, Gemini, and others respond differently
- **Test parameters**: Try the same model with different settings
- **Make informed choices**: Find which model works best for specific tasks
- **Save time**: No need to ask the same question multiple times

### How It Works

1. Turn on Research Mode in your profile, then enable it in your notebook's AI Settings
2. Configure up to 4 different model configurations
3. Send your prompt
4. All configurations run in parallel
5. Compare the results in the Tabs, Grid or Accordion view

---

## Setting Up Research Mode

### Enabling the Feature

Research Mode is a beta feature, so you turn it on in two places.

**First, enable it in your profile (one time):**

1. Open the account menu at the bottom of the sidebar (your avatar and name) and select **Profile**
2. Go to the **Settings** tab
3. On the **General** tab, find **Beta Features** and toggle **Research Mode** on

The **Beta Features** section shows only when your administrator has made at least one of these available: **Agents**, **Artifacts**, **Mementos**, **Private Model Hub**, **Rapid Reply** or **Research Engine**.

**Then enable it in a notebook:**

1. Open **AI Settings** in your notebook
2. Switch to the **Research Mode** tab (it appears once the profile toggle is on)
3. Toggle **Enable** on
4. Configure your model slots (below)

Once the profile toggle is on, the **+** menu in the composer also has a **Research Mode** row: its switch turns Research Mode on and off, and the row opens the **Research Mode** tab.

### Configuring Models

There are 4 slots. An empty slot shows **+ Add**. Select it to fill the slot, then set:

| Setting | Description |
|---------|-------------|
| **Model** | Opens the same model picker as chat. Older models are under **Older models** in each provider group. The slot shows the model's context window and max output |
| **Temperature** | Response creativity, 0 to 2 (default 0.7) |
| **Max Tokens** | Limit response length (default 4096) |
| **Top P (0-1)** | Nucleus sampling |
| **Frequency penalty (-2 to 2)** | Penalty for repeated tokens |

Models that do not accept sampling parameters (for example Claude Sonnet 5.5) show only **Max Tokens**. Use the close button on a slot to remove it.

### Example Configurations

**Compare Model Families:**
- Slot 1: Claude Sonnet 5.5
- Slot 2: Gemini 3.1 Pro Preview
- Slot 3: Llama 4 Maverick 17B Instruct

**Test Temperature Settings:**
Use the same model in every slot, one that accepts a temperature, for example:
- Slot 1: temperature 0.0 (focused)
- Slot 2: temperature 0.5 (balanced)
- Slot 3: temperature 0.8 (creative)
- Slot 4: temperature 1.0 (very creative)

---

## Using Research Mode

### Sending Prompts

When Research Mode is active:
1. Type your prompt normally
2. Send it
3. All configured models receive the same prompt and conversation history
4. Responses are generated in parallel

### Viewing Results

Results appear under **Research Mode Results**, with a view switch for **Tabs** (the default), **Grid** and **Accordion**:
- Each response shows its model name and a status (**Running**, **Done** or **Error**). It also shows the temperature (T), the max tokens (Max) and the output token count when they are available
- In **Grid** view with more than one response, a synchronized scrolling button keeps the columns scrolling together
- The metrics button shows total, input and output tokens and the success rate
- **Full screen** opens a larger comparison, **Copy All** copies every response and **Export** exports them

Select **Select for Conversation** on a response to make it the reply and continue the conversation from it with that model and its settings. Select **Use This Model** to apply that model and its settings as your default for future prompts. Both turn Research Mode off.

### Comparing Responses

Look for differences in:
- **Tone and style**: How each model writes
- **Detail level**: Some models are more thorough
- **Accuracy**: Fact-checking across models
- **Creativity**: Unique approaches to problems
- **Speed**: Which responses reach **Done** first

---

## Best Practices

### When to Use Research Mode

**Good use cases:**
- Evaluating models for a new project
- Finding the best model for creative writing vs. technical tasks
- Testing how models handle specific domains
- Comparing cost vs. quality trade-offs

**Not ideal for:**
- Quick single questions (use normal mode)
- Very long conversations (token usage scales with the number of configurations)
- Simple factual lookups

### Optimizing Your Comparisons

1. **Use consistent prompts**: Ask the exact same question to all models
2. **Test multiple times**: Run a few comparisons to see patterns
3. **Note the differences**: Keep track of which model excels at what
4. **Consider cost**: each configuration that runs uses credits

---

## Understanding Results

### What to Look For

| Aspect | What It Tells You |
|--------|-------------------|
| **Completion order** | Which configuration reaches **Done** first |
| **Length** | Verbosity preferences |
| **Format** | How each structures answers |
| **Accuracy** | Factual correctness |
| **Helpfulness** | Practical usefulness |

### Making Decisions

After comparing:
- Note which model performed best for your use case
- Select **Use This Model** to make it your default

---

## Cost Considerations

Research Mode uses more credits. The app shows: "Token usage will be approximately Nx higher than a single request", where N is the number of configurations.
- Costs depend on the models you pick
- Consider using smaller prompts for initial testing

**Tip**: Use Research Mode sparingly for evaluation, then switch to your preferred single model for regular use.

---

## Limitations

### Current Restrictions

- Maximum 4 model configurations
- All models receive identical context
- The model list shows only the models you can access
- Token usage grows with each configuration you add

---

## Related Features

- [Notebooks](./notebooks.md) - Where Research Mode is used
- [AI Settings](./notebooks.md#ai-settings) - Configure models
- [Profile & Settings](./profile-settings.md#beta-features) - Where you turn Research Mode on
