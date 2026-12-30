---
title: Smart Tools
description: How to turn tools on and off in chat, and what the main tools (web search, image generation, charts, and more) do
sidebar_position: 6
last_reviewed: 2026-12-16
tags: [tools, chat, capabilities, core-feature]
---

# Smart Tools

Bike4Mind equips your AI conversations with a set of smart tools that extend what the AI can do beyond generating text. When tools are enabled, the AI can search the web, generate images, create charts, perform calculations, and more, inline within your conversation.

This page describes how to switch tools on and off and the main tools in the list. More rows may appear in the **Tools** list than are described here, and some rows appear only when your administrator has enabled the feature.

> **Tool Availability:** Some rows appear only when an administrator has enabled the feature. A tool whose required API key is not configured is dimmed, and hovering it shows a tooltip saying what it needs.

## Enabling Tools

Your tool selection is a single setting shared by all your notebooks. You can toggle tools from either of two surfaces, and both edit the same setting:

- **Tools dropdown in the composer** (recommended) - click the **Tools** button next to the message input. The dropdown shows the list inline and is the fastest way to toggle tools while you're chatting.
- **AI Settings dialog** - open **AI Settings** from the composer and find the **Smart tools** section on the **AI Settings** tab.

Weather Info, Dice Roll, Chess Engine, On This Day, ISS Tracker, Sunrise/Sunset, Moon Phase and Planet Visibility are in a collapsible **Fun & Novelty** section, which starts collapsed.

### Smart vs Fast mode

The **Smart tools** switch (labelled **Enable** on wider screens) sets the mode for all tools at once:

- **Smart** (switch on, the default) - the AI uses your enabled tools as needed. The app also adds tools it recommends from your message, and adds Web Search and Web Fetch on every message unless **Only tools I pick** is on, the tool's key is missing, or your session denies the tool. When it adds a recommended tool, a "Smart tools:" notice names it. A model that cannot run tools gets no tools in either mode.
- **Fast** (switch off) - no tools are used. The AI replies as quickly as possible. Tool rows are dimmed, and their tooltip reads "Disabled in Fast mode. Switch to Smart mode to let the AI use tools."

The composer **Tools** button reads **Fast Tools** while Fast mode is on.

### Only tools I pick

Besides the tools you switch on, the assistant sometimes adds one of its own when a message looks
like it needs it - searching your files, navigating the app, or drafting a blog post. Turn on
**Only tools I pick**, the row just above the **Fun & Novelty** section, to stop that. It also withholds the tools of
your connected integrations, which you pick per server rather than per tool, except the agent-only ones such as
**Atlassian Tools** and **Github Tools**. Like your tool
selection, it applies across every notebook. Tools you enabled yourself are unaffected, and so is
knowledge retrieval that is forced for the notebook or files already attached to it.

It is off by default. The row says it saves about 800 to 1,950 tokens, more with an integration
connected.

Agent-mode runs do not receive this setting; they resolve their own tools.

---

## Web & Research Tools

### Web Search

Search the web to find current information on any topic. It needs a Serper API key or a local SearXNG server, configured by an administrator in **Admin > API Keys**.

**Example prompts:**
- "What are the latest developments in renewable energy?"
- "Search for React 19 release notes"

### Web Fetch

Fetch and read the content of a specific URL. Give the AI a link and it extracts the page content as markdown text; long pages are read in chunks, continuing from an offset.

**Example prompts:**
- "Read this article and summarize it: https://example.com/article"
- "What does this page say? https://docs.example.com/guide"

### Deep Research

Conduct multi-step research on a topic. The AI performs iterative web searches and analysis across various sources. The row appears when an administrator has enabled deep research, and it needs a Firecrawl key or URL, or a web search provider, configured by an administrator in **Admin > API Keys**.

**Example prompts:**
- "Do a deep research report on the state of AI regulation in the EU"
- "Research the pros and cons of microservices vs monolith architectures"

### Knowledge Base

Search your uploaded documents in the Knowledge Base. The search ranks documents by meaning and returns the most relevant passages. The row appears when an administrator has enabled knowledge base search, and it needs an embeddings key (VoyageAI or OpenAI) or a local embedder. The assistant adds this tool on its own when the notebook has attached knowledge or you can reach a data lake.

**Example prompts:**
- "Search my knowledge base for the Q3 report"
- "What do my uploaded documents say about the deployment process?"

### Save to Data Lake

Save text the AI writes for you -- a summary, meeting notes, a table -- as a file in one of your [Data Lakes](./data-lakes.md). The AI saves only when you ask, lists the lakes you can save into, and can create a new lake if you don't have one yet. A lake created from chat starts as an unsearchable draft until you use **More > Go live** on it. The row appears when data lakes are enabled.

**Example prompts:**
- "Save that summary to my Research data lake"
- "Put these notes in a new data lake called Onboarding"

### Artifacts

Find and read your saved artifacts: documents, code, diagrams and apps. The AI searches your artifacts by title and description, newest first, and then reads the one you mean. It can also read an artifact someone shared with you when you give it the id. It reads only what you can already open in Bike4Mind, and it cannot create, change or delete artifacts. There is no row to switch on: the assistant adds these tools when your message mentions artifacts, unless **Only tools I pick** is on. Long artifacts are read in part, and the AI says when content was cut.

**Example prompts:**
- "List my artifacts"
- "Read my 2027 business plan artifact"
- "Summarize the pricing section of my launch checklist artifact"

---

## Creative Tools

### Image Generation

Generate images from text descriptions using multiple AI image models, including FLUX, GPT-Image, Gemini and Grok models. Under the tool name the row shows the selected image model and an estimated credit price per image at your saved settings; the assistant can change the size, quality or number of images, which changes the final charge. See [Image Generation](./image-processing-generation.md) for full details on available models and options.

**Example prompts:**
- "Generate an image of a sunset over a mountain lake"
- "Create a logo design for a coffee shop called 'Bean There'"

### Image Editing

Edit and modify existing images based on text instructions. Upload an image, or point at one generated earlier in the conversation, and describe the changes you want: remove backgrounds, change colors, add or remove objects, and more. It has no toggle of its own; it comes with **Image Generation**.

**Example prompts:**
- "Remove the background from this image"
- "Change the sky to a sunset in this photo"

### Image Prompt Enhancement

When enabled, your prompts are optimized before image generation to produce better results.

### Music Generation, Audio Generation and Video Generation

Three more rows in the list, described there as follows:

| Row | Row description |
|---|---|
| **Music Generation** | AI-generated background music from text descriptions |
| **Audio Generation** | AI-generated speech (TTS) or sound effects from text |
| **Video Generation** | AI-generated short video clips from text or an image |

Audio Generation needs an OpenAI or ElevenLabs API key.

---

## Data & Visualization Tools

### Recharts

Generate interactive data visualizations directly in your conversation. Supports line, area, bar, pie, scatter, radial bar, radar, composed, treemap and funnel charts.

**Example prompts:**
- "Create a bar chart comparing Q1-Q4 revenue: Q1=$1.2M, Q2=$1.5M, Q3=$1.8M, Q4=$2.1M"
- "Make a pie chart of our market share breakdown"

### Mermaid Chart

Generate diagrams using Mermaid syntax: flowcharts, sequence diagrams, class diagrams, state diagrams, entity relationship diagrams, Gantt charts, pie charts and mind maps.

**Example prompts:**
- "Draw a flowchart of the user login process"
- "Create a sequence diagram showing the API request lifecycle"

### Math Evaluate

Evaluate mathematical expressions with the mathjs library, including variables, units and matrices.

**Example prompts:**
- "Calculate the compound interest on $10,000 at 5% for 10 years"
- "What is sin(pi/4) to 6 significant digits?"

### Other data and compute rows

| Row | Row description | Needs |
|---|---|---|
| **Wolfram Alpha** | Computational intelligence for math, science, and data | A Wolfram Alpha API key |
| **Financial Data** | Stock quotes, company profiles, financial statements, and price history | An FMP API key; the row appears when an administrator enables it |
| **Decisions** | Classify, route or score text with calibrated probabilities instead of a full answer | An OpenAI or TypeSafe API key |
| **Excel Generator** | Generate Excel files with formatting, formulas, and multiple sheets | - |

---

## Utility Tools

### Current Date/Time

Get the current date and time in a timezone you name (IANA identifiers), perform date calculations (days until/since a date), and look up what day of the week a historical date fell on.

**Example prompts:**
- "What time is it in Tokyo right now?"
- "How many days until December 25?"

---

## Fun & Novelty Tools

These rows sit in the collapsed **Fun & Novelty** section.

### Weather Info

Get current weather conditions from the OpenWeather API for a latitude and longitude, in imperial or metric units. An administrator must configure an OpenWeather key.

**Example prompts:**
- "What's the weather like in San Francisco?"
- "Get the current temperature in London"

### Dice Roll

Roll a die with a number of sides, a number of times, and get the sum.

### Chess Engine

Play and analyze chess games with move validation and AI opponent.

### On This Day

Historical events, births, and deaths from Wikipedia.

### Moon Phase

Get the current moon phase with illumination percentage, moon age, traditional moon names, and upcoming lunar phase predictions.

### Sunrise/Sunset

Calculate sunrise, sunset, twilight times, golden hour, and day length for a location. Also shows whether days are getting longer or shorter.

### ISS Tracker

Track the International Space Station in real time. See its current position, or find out who is currently in space on the ISS and other spacecraft.

### Planet Visibility

Check which of the five naked-eye planets (Mercury, Venus, Mars, Jupiter, Saturn) are visible tonight, their positions, and rise and set times.

---

## Content & Publishing Tools

The blog tools are offered only to administrators. They are not in the tool list; the assistant adds them when your message is about blogging, or after an earlier turn used one. Blog Publish and Blog Edit also need a blog connection, which administrators set up under **Profile > Integrations > Blog Publishing**.

### Blog Draft

Transform conversation content into a structured blog post draft. The AI formats your content with a title, summary, tags, and body text, then presents a preview card for you to review and edit before publishing.

### Blog Publish

Publish a blog post directly to your configured blog platform, skipping the preview step. The AI uses it only when you provide the finished title, content, summary and tags, or say to publish without preview. For normal requests it uses Blog Draft instead.

### Blog Edit

Edit an existing blog post: update the title, content, summary or tags, change its status between draft and published, or change its publish date.

---

## Navigation

### Navigate View

The AI can suggest navigation to relevant pages within Bike4Mind based on the conversation topic. Clickable action buttons appear inline so you can jump to the relevant view. This tool has no toggle; the assistant adds it on its own.

---

## External Integrations (MCP Tools)

When you connect external services, they appear as rows in the tool list, such as **Atlassian Tools** and **Github Tools**. These two are marked "Agent mode only - mention an @agent to use it in chat": the plain chat model does not get their tools, and an agent you mention does.

### Atlassian (Jira & Confluence)

After connecting your Atlassian account in the **Connected Apps** card under **Profile > Integrations** (see [Connected Apps](./profile-settings.md#connected-apps)), an agent can:
- Search and view Jira issues
- Create and update Jira tickets
- Search Confluence pages
- Create and update Confluence pages

### GitHub

After connecting GitHub in the **GitHub Integration** section under **Profile > Integrations**, an agent can:
- List repositories, issues and pull requests
- Search code and pull requests
- Create issues and pull requests

> If a connected app shows "Connection expired. Reconnect to keep using this integration, or unlink it.", go to **Profile > Integrations** and reconnect it.

---

## Tips & Best Practices

### Getting the Best Results

1. **Be explicit** - If you want a specific tool used, mention it: "search the web for..." or "create a chart showing..."
2. **Iterate** - If a chart or image isn't quite right, ask for adjustments
3. **Provide data** - For charts and visualizations, provide specific numbers for best results

### Managing Tool Usage

- Switch **Smart tools** off for the fastest replies, since Fast mode uses no tools
- Image Generation shows an estimated credit price per image at your saved settings

---

## Related Features

- [Notebooks](./notebooks.md) - Where you use tools in conversations
- [AI Models](./ai-models.md) - Models that power tool responses
- [Image Generation](./image-processing-generation.md) - Detailed image model guide
- [Knowledge Management](./knowledge-management.md) - Your document knowledge base
- [Research Mode](./research-mode.md) - Compare multiple models side-by-side
