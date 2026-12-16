---
title: Research Engine
description: Create research agents that scrape web pages and run deep research tasks from the file browser
sidebar_position: 16
last_reviewed: 2026-12-16
tags: [research, tools, experimental]
---

# Research Engine

*(Experimental Feature - enable in [Profile > Settings > Beta Features](./profile-settings.md#beta-features))*

The Research Engine adds a **Research** button to the file browser. It opens a manager where you create research agents and give them tasks that scrape web pages or run deep research.

> **Availability:** An administrator controls whether the Research Engine is available. If the toggle shows "Disabled by administrator," contact your administrator.

---

## How to Enable

1. Open the account menu at the bottom of the sidebar (your avatar and name) and select **Profile**
2. Go to the **Settings** tab
3. In the **General** section, find **Beta Features**
4. Toggle **Research Engine** on

Once enabled, a **Research** button appears in the toolbar of the file browser.

## Research Agents

Select **Research** to open the research agent manager. The list on the left shows your agents, newest first.

- Select **Create New Agent**, enter an **Agent Name** and an **Agent Description**, and save.
- Select an agent to see its description, creation date, and task counts (**Total Tasks**, **Completed**, **In Progress**).
- Use the edit icon beside the agent name to change it, or **Delete Agent** to remove it.

## Research Tasks

Select **Create Task** inside an agent. A task has a **Task Title** (3 to 100 characters) and a **Description** (10 to 500 characters), and one of two types:

- **Web Scrape** - extract data from specific URLs. Enter at least one URL under **Target URLs**. The **Smart Discovery** switch lets the task discover related links, with an optional **Prompt** that describes the links you want.
- **Deep Research** - AI-powered iterative research, with a **Research Depth (1-10)** setting.

Under **When should this run?** choose **On Demand** or **Periodic**. A periodic task needs a start date, an end date and a frequency (**Daily**, **Weekly** or **Monthly**).

Scraping uses Firecrawl, which your administrator configures.

## Web Search Tools

The web tools in a notebook's tools panel are separate from this toggle:

- **Web Search** - real-time web searches for current information. It needs a Serper API key or a local SearXNG URL, configured by your administrator.
- **Web Fetch** - fetch and process content from specific URLs.
- **Deep Research** - comprehensive research from multiple sources. It is shown only when your administrator has enabled it.

See [Smart Tools](./smart-tools.md) for the tools you can turn on in a notebook.

---

## Related Features

- [Smart Tools](./smart-tools.md) - The tools you can turn on in a notebook
- [Notebooks](./notebooks.md) - Where you use the web tools
- [Profile & Settings](./profile-settings.md) - Where you enable this feature
