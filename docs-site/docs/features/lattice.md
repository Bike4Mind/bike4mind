---
title: Lattice - Financial Modeling
description: Create and manipulate financial pro-forma models using natural language conversation
sidebar_position: 19
last_reviewed: 2026-12-16
tags: [financial-modeling, spreadsheet, lattice, beta]
---

# Lattice - Financial Modeling

*(Beta feature - turn it on under **Profile > Settings > General > Beta Features**, described in [Profile & Settings](./profile-settings.md#beta-features))*

Lattice lets you create and manipulate financial pro-forma models through natural language conversation. Build spreadsheet-like models by describing what you need; the AI structures the entities, attributes, and calculation rules for you.

> **Availability:** An administrator turns this feature on. If you do not see the **Lattice** toggle, ask your administrator to enable it. Administrators see the toggle even when it is off, disabled with the note "Disabled by administrator".

---

## How to Enable

1. Click your **avatar** in the sidebar footer, then choose **Profile**
2. Go to the **Settings** tab
3. In **General**, scroll to **Beta Features**
4. Toggle **Lattice** on

Once enabled, Lattice models can be created and viewed within your notebook conversations. A **Lattice** toggle also appears in the tools list of the AI settings, where you can turn it on or off for your chats.

## How It Works

Lattice models appear as artifact cards in your chat. The card shows the model's entity and rule counts and its currency. Click the card to open the model in the viewer, which has three tabs, **Table**, **Formulas** and **Chart**:

### Table View

A spreadsheet-like interface showing entities as rows (labeled **Line Item**) and each attribute key, such as a period, as a column. You can edit values that are not computed. To recalculate the computed values, click the recompute button (tooltip "Recompute all values").

### Formulas View

Displays the rules and formulas that compute values, using operations such as SUM, SUBTRACT, MULTIPLY and DIVIDE that link entities and attributes together. This shows the logic behind the calculated fields.

### Chart View

Visualizes the model data as a bar, line or area chart, which you pick with **Chart Type**.

## Creating Models

Ask the AI to build a financial model in natural language:

- "Create an income statement for a SaaS company with revenue of $1M, COGS at 20%, and operating expenses of $400K"
- "Build a 3-year pro-forma with 15% annual revenue growth"
- "Add a new line item for marketing spend at $50K per quarter"

The AI has tools to create a model, add entities, set values, create rules, query the model and explain it. It then renders the model as an interactive Lattice artifact.

## Modifying Models

Continue the conversation to adjust the model:

- "Increase the growth rate to 20%"
- "Add a new line item for headcount"

The AI changes the model with its tools, and you can also edit values that are not computed in the **Table** view.

---

## Related Features

- [Artifacts](./artifacts-system.md) - How interactive content renders in chat
- [Notebooks](./notebooks.md) - Where Lattice models live
- [Profile & Settings](./profile-settings.md) - Where the Beta Features section lives
