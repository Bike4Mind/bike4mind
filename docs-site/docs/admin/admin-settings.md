---
title: Admin Settings
description: Configure platform-wide settings organized by category tabs and service groups
sidebar_position: 14
last_reviewed: 2026-12-16
tags: [admin, settings, configuration]
---

# Admin Settings

The Admin Settings page is where you edit platform configuration values, organized into tabs, categories and service groups.

## Opening the page

Open **Settings > General** in the admin sidebar. The page is titled **Settings**. You need the `settings:manage` admin permission; a full administrator has every permission.

Some settings can only be changed by a full administrator. For anyone else, the field shows "Only full administrators can change this setting." and the server refuses the change.

## Saving changes

Edits are staged across the page. While you have unsaved edits, a bar at the bottom shows how many there are, with **Discard** and **Save (Cmd+S)**. Cmd+S or Ctrl+S also saves.

- Changes are saved one at a time. If one fails, saving stops there: the bar names the setting that was not saved and the ones that were, and the failed change and any not yet saved stay staged so you can retry.
- A change that is not valid (for example a number outside its allowed range) blocks **Save** until you fix it.
- Some changes ask you to confirm in a **Review settings changes** dialog before they save.
- Leaving the page in the app with unsaved edits asks "Discard unsaved changes?" first; reloading or closing the tab shows the browser's own prompt.
- Logo uploads and removals apply at once, outside the bar. The logo's **Use same logo for light and dark modes** checkbox is saved with the bar.

## Interface Overview

### Header Controls

- **Search** - Filters settings by name, description, key, or (for settings that are not sensitive) current value. Every word you type must match. Press `/` to jump to the search box. While you search, a count such as "3 results" shows how many settings match across every tab; app-scoped settings are counted only while **All Tabs** is on.
- **All Tabs** - A checkbox that lists matches from every tab in one list instead of tab by tab. Its tooltip reads "Show matches from every tab in one list, including app-scoped settings".

If nothing matches, the page shows "No settings match these filters" with a **Clear filters** button.

### Category Tabs

Settings are organized into the following tabs. Inside a tab, each category has its own heading:

| Tab | Categories |
|-----|------------|
| AI Configuration | AI, Knowledge |
| External Integrations | Tools, Slack |
| Features | Experimental, Notebooks |
| Security | AI Moderation, Security |
| User Management | Users, Referrals |
| Communications | Admin, Feedback |
| Customization | Branding |

### Settings edited elsewhere

Some settings are not edited on this page. A category heading, the **Credits System** card or a search that would show them links to the page that edits them instead:

- Model discovery, the default and recommended models, the operations models, the free-tier models and the video and music models are edited in [Models > Settings](./models.md#settings).
- Signup, usage metering, credit pricing, team-plan limits and the preference arena are edited on **Growth and Pricing** (**Money > Pricing**).
- The signup credit schedule and pools, activity and payment-unlock timing and the free-tier spend caps are edited in **Invite Center > Schedule**; referral and gear rewards in **Invite Center > Rewards**.

A setting that depends on another setting is hidden while that setting is off. For example, the Artifacts sub-settings appear only while **Enable Artifacts** is on.

## Service Groups

Within a category, related settings share a card. A card for a service group shows the group's icon, name and description; settings with no group share an untitled card.

The Experimental Features group holds the feature switches, for example **Enable Data Lakes**, **Enable Spaces**, **Enable Mementos**, **Enable Artifacts**, **Enable Agents**, **Enable Rapid Reply**, **Enable Research Engine**, **Enable Deep Research**, **Enable Lattice**, **Enable Knowledge Base Search** and **Enable Help Chat**.

### System Email Sender

The **System Email Sender** (`mailFrom`), in Server Administration, is the sender of every system email, as an address or as `Name <address>`. Leave it empty to send from the `MAIL_FROM` secret. A save is refused unless the value is one sender on one line. On Amazon SES, when the `MAIL_FROM` secret is set, the address must also be on that secret's domain. Changes apply to the next email. Only a full administrator can change it.

### Campaign Sending Domains

An email campaign template can set its own from address. Two settings next to the System Email Sender decide which domains that address may use. Only a full administrator can change them. Enter one domain per line; a save is refused if an entry is not a valid domain or is a bare public suffix such as `co.uk`.

- **Campaign Sending Domains** (`campaignSenderDomains`) - extra domains a template from address may use. The global sender's domain is always allowed. A listed domain does not cover its subdomains. Each domain must be verified with the mail provider; on Amazon SES the stage's send permission must cover it too (see [Email Setup](../deployment/email/index.md#campaign-sending-domains)).
- **Blocked Campaign Sending Domains** (`campaignBlockedSenderDomains`) - domains a template from address may never use, with all their subdomains. The block list wins over the allow list and over the global sender's domain.

Both lists are checked when a template is saved and again when a campaign sends. When a later change makes a saved template's sender not allowed, the campaign sends from the global sender, and the email job detail says why. System emails such as sign-in codes always use the System Email Sender.

## Special Components

### Operations Model Setting

Located in [Models > Settings](./models.md#settings) under Defaults, the **Operations Model** card selects the models used for background operations:

- **Primary Operations Model** - The text model for auto-renaming sessions, notebook summarization and tagging, smart file naming, agent descriptions and translations
- **Image Generation Model** - The image model for agent avatars, image generation and editing
- **Speech-to-Text Model** - The speech model for audio transcription and speech-to-text conversion

Only a full administrator can change it.

### Operational Usage Billing

Open **Money > Pricing** (the **Growth and pricing** page) and find **Bill Operational Usage** under
**Credits and pricing**.
With **Enforce Credits** on, automatic naming, summaries, tagging, knowledge-base search embeddings and file indexing outside
data lakes debit credits for free-tier users paying for themselves. A user is free tier when
they have no credit purchase and no active plan, including a plan granted through an organization
seat. Usage an organization pays for is never treated as free tier.

**Bill Operational Usage** defaults to off. Turning it on also bills paying users and
organization-funded usage. With **Enforce Credits** off, these operations do not debit credits.
**Enforce Credits** is on by default and cannot be turned off on hosted deployments; on a self-hosted instance it is off by default.
Data-lake ingestion is governed by the data-lake spend settings instead, and data-lake research has its own billing rules.

If a balance falls while the toggle is off, check whether the user has a purchase or active plan
and which account pays for the operation. Operational usage never takes a balance below zero: what the
balance cannot cover is not charged. File indexing outside data lakes reserves credits first; if there are
insufficient credits, the file shows an indexing failure. Add credits, then index the file again.

### Generation Models

Located in [Models > Settings](./models.md#settings) under Generation, this card has one section per generation modality (Video and Music), with one switch per model in that modality's catalog. Each switch shows whether the server will accept generation jobs for that model:

- A model that is on by default and has no admin override reads "Enabled by default". Once you flip a switch, your choice overrides the model's default in either direction
- A **Preview** chip marks a model the catalog lists as a provider preview
- A video model marked **Retired** with its date is no longer served by its provider. Its switch is locked off, and an override saved before the retirement does not turn it back on
- Turning a model off makes new jobs for it be refused and removes it from the public model listings (`GET /api/v1/video-models`, `GET /api/v1/music-models`)
- The in-chat music generation tool offers only the music models these switches leave usable, and is not offered when none is
- Models whose provider is not configured on the deployment (for example, the non-production test models on production) cannot generate regardless of the switch

Video and music are stored as separate settings (`videoGeneration` and `musicGeneration`), so a change in one section never affects the other.

### Agent Video Clips Per Run

Located in the AI category. Sets how many video clips one agent-mode run may start, counted across the run and the subagents it delegates to in the same process. The default is 2. Set it to 0 to remove video generation from agent mode.

The tool is offered only when the run's tool list includes `video_generation` and the user has a usable video model. For agent-mode runs without a saved agent, **Agent Orchestration Defaults** supplies the default tool list, and its default includes `video_generation`.

An admin can override the limit for a single organization from the setting's scoped overrides. When a run reaches its limit, the agent is told so and no further clip is started; each clip still holds and settles its own credits. Runs started with an API key never get the video tool.

### Python Artifact Data Origins

Located in the Experimental category, and shown only while **Enable Artifacts** is on. Python artifacts run in an isolated frame that can reach only the Python package CDN. This setting lists the HTTPS origins their code may also read data from, one per line, such as `https://data.example.com`. It is empty by default.

- Enter an origin only: `https://`, a public hostname and an optional port, with no path, query, wildcard or credentials
- IP addresses, `localhost`, and private or internal names are refused, as is any host on this app's own domain
- At most 10 origins can be listed; entries are lowercased and duplicates are dropped on save
- If the stored list is ever invalid, no origin is allowed until it is saved again
- The model is told which origins it may read from, and the Python viewer shows the list to the user
- The data server must allow cross-origin reads (for example `Access-Control-Allow-Origin: *`). Requests carry no cookies or credentials from this app
- A change applies to pages loaded up to ten minutes after it is saved; a page that has already run Python keeps the earlier list until it is reloaded

Python code can also send requests to a listed origin. HTML and React artifact frames allow no network connections.

### Enable Callable Functions

Off by default, shown only while **Enable Artifacts** is on, and can be overridden per organization. A person who belongs to several organizations needs it on in every one of them.

When it is on, a Python artifact whose code declares a function contract gets a **Function** tab beside **Output** and **Code**.

From the Function tab you can save a Python artifact you own as a tool pinned to its saved version. A new tool is saved as a draft, and later edits do not change it until you update it to the newer version. A tool can be made live. Chat and agent runs offer up to 20 functions in total: your own live tools, oldest first, then shared functions you have reviewed, newest share first. Runs with no one to approve a call leave out functions set to always ask. If the artifact a tool was saved from is deleted, the tool says so.

### Enable Callable Functions over MCP

When it is on, an MCP client using a person's `functions:invoke` API key can list and call, at `/api/mcp/functions`, that person's live functions and the functions shared with them that have been reviewed. It needs Enable Callable Functions, is off by default, and can be overridden per organization; a person who belongs to several organizations needs it on in every one. A request without such a key is refused. Off: the endpoint refuses every request with "Callable functions over MCP are turned off for this account."

### Logo Upload

Located in the Branding category, the **Custom Logo** component provides:

- **Use same logo for light and dark modes** - When checked, one logo is used for both themes. When unchecked, you upload separate logos for light and dark themes. This checkbox is saved with the page's save bar; saving it checked removes a separate dark logo
- **Light Mode Logo** - **Upload Light Logo** (or **Replace Light Logo**), plus a remove button once a logo is set
- **Dark Mode Logo** - Shown only while the checkbox is unchecked, with its own upload and remove buttons
- Images are compressed to at most 200x200 pixels before upload
- Uploads and removals apply at once; while a change to the checkbox is unsaved, the upload and remove buttons are disabled

### What's New Configuration

What's New announcements are not configured on this page. They have their own admin page, **Settings > What's new**.

## Setting Input Types

Individual settings use one of the following controls based on their data type:

| Type | Control | Behavior |
|------|---------|----------|
| String | Text input field | Free-text entry |
| String with fixed options | Dropdown | Constrained to predefined options |
| Number | Numeric input field | Numeric values; a setting with a minimum or maximum shows an error for a value outside it |
| Boolean | Toggle switch | On/off toggle for feature flags and enable/disable settings |
| List of entries | Multi-line text | One entry per line, for settings such as Python Artifact Data Origins |
| Structured | Form | A form built from the setting's fields |

Sensitive settings (such as API keys) show a mask of the stored value with only its last 4 characters visible. To replace one, type a new value. Clearing a sensitive setting and saving stores an empty value in its place.

## Related Articles

- [Models](./models.md)
- [System Health](./system-health.md)
- [System Prompts](./system-prompts.md)
