---
title: Models
description: Control which AI models users can pick, see why a model is hidden, set provider prices, and run model discovery
sidebar_position: 16
last_reviewed: 2026-12-16
tags: [admin, llm, models, ai]
---

# Models

The Models page is in the AI section of the admin sidebar. It lists every model the platform knows, shows who can pick each one and why a model is hidden, and holds the provider prices billing reads. The page has four sections, chosen from the tabs under the header: **Models**, **Prices**, **Discovery**, and **Settings**. The header also has a **Run discovery** button that starts a discovery run.

Only full administrators can change models, with one exception: the Settings section. The `support:read` permission opens the page for a delegated admin. The lifecycle suggestions, the reference check and the Settings section also need `settings:manage`; without it they show the missing permission or stay disabled. A delegate with `settings:manage` can edit and save the model settings, as on the [Admin Settings](./admin-settings.md) page, except the operations models and settings only a full administrator can change, which stay locked. Every other write is disabled for anyone who is not a full administrator, and the links to pages a delegate cannot open, such as Logs, are disabled too.

## Models

The Models section is the model list. The section, view, search, filters, sort, and page are kept in the page URL, so you can bookmark or share a filtered list.

### Views

| View | Shows |
| --- | --- |
| Needs review | Models waiting for a decision: no price, a price found from one source only, waiting for a discovery run, waiting for approval, or a pending lifecycle suggestion |
| All | Every model |
| Listed | Models users can pick, including Limited ones |
| Hidden | Models with the Hidden status: no user can pick them, for a reason other than a pending review or retirement |
| Retiring | Models with the Retiring or Retired status, plus any model whose lifecycle status is deprecated or retired, or whose deprecation or retirement date has passed or falls within 90 days |

Each view shows its count. A model can be in more than one view, for example a hidden model that retires within 90 days is in both **Hidden** and **Retiring**, so the counts do not add up to **All**. The page opens on **Needs review** when it holds any model, and on **All** otherwise. It stays on that view while you work, even if the Needs review count changes, until you pick another view.

### Search and filters

- **Search name or id** matches the model name or id
- **Provider**, **Type**, and **Source** filter chips narrow the list. Source is **Default** (built in), **Discovered** (found by model discovery), or **Set by admin**
- Bedrock foundation ids that Bedrock serves only through an inference profile are hidden by default. A link above the table says how many are hidden; select it to show them

When nothing matches your search or filters, the table says so and offers **Clear filters**. When a view is empty without filters, it offers **Show all models**.

### Columns

| Column | Sortable | Description |
| --- | --- | --- |
| Model | Yes | Display name and model id, with a button to copy the id |
| Type | Yes | Text, Image, Video, Music, Embedding, Speech to text, Text to speech, and others |
| Status | Yes | The model's status and the reasons behind it, with a fix action when there is one |
| Retires | Yes | The sooner of the model's deprecation and retirement dates, with the days left or how long ago it passed, counted in UTC calendar days (**today** on the date itself). A dash when neither date is set |
| Rank | Yes | Picker order, lower first. A rank with an asterisk is provisional: no admin or catalog rank is set yet. A dash means the model is unranked: the picker does not offer it |
| Price /1M in/out | No | Provider cost per 1M input and output tokens, or per image or minute for other units |
| Access | No | Who can pick the model: **Everyone**, the entitlements and tag count that allow it, **Off**, or **Admins only**, with "free tier locked" added when the free-tier gate locks it |

Select a column header to sort by it; select it again to reverse the order. Sorting by **Retires** puts the most overdue model first and models with no date last. The **Retiring** view opens sorted that way. Select a row to open the model's detail page. Each row also has a menu with **Turn on** or **Turn off**, **Open price**, and **Open details**.

### Statuses

| Status | Meaning |
| --- | --- |
| Listed | Users can pick it |
| Limited | Users can pick it, but only some of them: access is restricted to tags or entitlements, or the free tier is locked out |
| Needs review | It waits for a decision before users can pick it |
| Hidden | No user can pick it. The reason is shown, for example the model is turned off or its provider has no API key configured |
| Retiring | Its lifecycle status is deprecated or retired, or the earlier of its deprecation date and retirement date is within 90 days or already passed. A model still served after its retirement date, with no deprecation date that has arrived, shows as Retiring. It does not apply to a model that is Retired, Hidden or Needs review |
| Retired | Its deprecation date is today or earlier (UTC), or its provider has retired it and no catalog override disables it, or this deployment does not serve it and its lifecycle status is legacy, deprecated or retired. A passed retirement date alone does not make it Retired. Retired takes precedence over every other status |

A fix action next to the reason starts the change that resolves it: **Turn on**, **Add price**, **Run discovery**, **Review suggestion**, or **Open key settings**.

**Admins only** in the Access column means the model is turned on but has no tags and no entitlements, so no user can pick it. Full administrators pass the tag and entitlement check for every model that is turned on.

When a user works in an organization, that organization's model policy can further restrict the providers and models they can use, whatever this page shows.

### Bulk access changes

Use the checkbox at the start of each row to select models. The header checkbox selects every row on the page, and **Select all N matching** then selects every model that matches the current view, search, and filters, across pages. A bar shows how many models are selected and offers:

- **Turn on** and **Turn off**
- **Add tag** and **Remove tag**
- **Add entitlement** and **Remove entitlement**

Each opens a dialog that previews the change on the server before anything is written:

- How many models change and how many already match, with the changed models in an expandable list showing each model's before and after
- The effect on each model's audience: whether it reaches fewer users, more users, a different set of users, or the same users afterwards
- When you add a tag to models that are still open to everyone through the `base` entitlement, the tag changes nobody's access, so the dialog says so and offers **Also remove base**
- Any model the change would leave visible only to admins, listed separately with a confirmation you must check
- A required reason, recorded in each model's admin log

One bulk change covers at most 500 models. If another admin changes the selected models after the preview, the dialog shows a fresh preview instead of applying the old one. After the change is applied, a summary reports what changed. Models that could not be changed are listed with **Retry failed**. A toast offers **Undo**, which reverts the whole batch, including any models changed by **Retry failed**. If some models changed again before you undo, Undo reverts the others and lists the ones it skipped, each linked to its model page with the reason. While the toast still offers **Undo**, those links open in a new tab, so leaving for a model does not lose the Undo. Change those back from each model's page.

## Model detail

The detail page shows the model's name, id, status, type, backend, and release date, with a breadcrumb back to the list, and the reasons the model is not listed, each with its fix action. The line under the name links to **Usage** and **Logs**, which open [Model metrics](./metrics.md#model-metrics) and [Model Logs](./model-logs.md) filtered to this model, and the header offers **Turn on** or **Turn off**. A strip under the header shows the model's rank, price, access, and fallback.

The page has three tabs:

| Tab | Contents |
| --- | --- |
| Overview | Identity, presentation, limits and price, and lifecycle. The Lifecycle card has **Edit lifecycle**, which sets the lifecycle status, deprecation and retirement dates, and successor, with a reason; after that save, discovery can only suggest changes to the lifecycle |
| Access | Three groups: **Availability** (whether the model is on, who can pick it, and its free-tier state, with **Turn on** or **Turn off**), and **Tags and entitlements** and **Rank and fallback**, each with **Edit**. A rank is a whole number from 0 to 100; empty means automatic |
| Admin log | Admin changes to the model's access, prices and lifecycle, newest first: who made each, when, the reason, and each changed field. When there are many, it shows the latest, and older ones are in the audit log |

### Changing one model's access

Turning a model on or off, and editing its tags, entitlements, rank, or fallback, opens a dialog that shows the value before and after the change and asks for a reason. A user can pick a model that is turned on when they hold any one of its tags or entitlements. The tag picker suggests the tags users hold, with how many users hold each, plus tags already set on other models; you can also type a tag. If the change would leave the model visible only to admins, you must confirm that first.

Changes apply right away and are recorded in the Admin log. A toast offers **Undo**, and **View audit entry** opens the model's Admin log, in a new tab when you are on the Models list so the Undo stays. If another admin changed the model after you opened it, the change is refused and you are asked to reload. Open model pickers drop or add the model within about 15 seconds.

The fallback model is the model a chat request moves to when this model fails, if the user can pick the fallback. **Automatic** means no fallback is set and the platform chooses one. The picker offers listed and limited models of the same type. A saved fallback outside those still shows, with its status, so you can see it and replace it.

## Prices

The Prices section is the versioned model price catalog. **Rates are provider costs in USD, with token rates shown per 1M tokens, not credit prices.** When a call is billed, its cost is converted to credits with the platform's markup applied, so this section manages cost data and never writes markup.

Each row shows the price in force for one model and unit: the unit, the input and output rates of the lowest tier (any token ranges are listed under the model id), audio in and out rates for realtime voice models, the date it took effect, and a source chip:

| Source | Meaning |
| --- | --- |
| Default | Shipped in the built-in model tables and managed automatically |
| Discovered | Read from a provider price feed by model discovery |
| Set by admin | Saved by an admin here |

The filter box narrows the table to matching model ids; a full model id shows only that model.

| Action | Description |
| --- | --- |
| **Add price** | Adds a price row for a model that has none, or corrects a row whose tiers were keyed as lower bounds. Offered for text models without a price row and for realtime voice models priced by the built-in tables. Enter rates per 1M tokens as a "Base rate" plus optional tiers entered as "Above N tokens", and a reason. A preview under the tiers shows the resolved token ranges. At least one input or output rate must be above 0 |
| **Reprice** | Appends a new operator price row that takes effect immediately. A row whose tiers were keyed as lower bounds cannot be repriced here; the dialog points to Add price, which loads it and corrects it. Requires a note saying where the price comes from, such as an invoice or a provider pricing page. While an operator row is newest, automatic seed updates skip that model |
| **History** | Shows every price the model has had as a change log: who made each change, the note, and the old and new rate for every field that changed. Rows are never edited, so the history is complete |
| **Revert** | Offered on rows set by an admin or by discovery, for models the built-in tables price. Appends the built-in table's current rates back under automatic management, so future automatic price updates reach the model again. The earlier row stays in history |

Price rows bill text and realtime voice models only, so other model types offer no price changes here. A realtime voice price needs input, output, audio in, and audio out rates above 0 on its lowest tier; the dialog holds the change until they are entered. Both dialogs show what a user pays at the published markup. A change is refused with the reasons when it moves a rate more than 10 times from the price in force (or, with none, from the built-in rate), moves a rate to or from zero, sets a per-token rate above a fixed ceiling, or adds or drops a tier. **Apply anyway** lets you confirm it.

## Discovery

Model discovery checks the providers for new models, price changes, and retirements. The Discovery section shows:

- **Discovery runs**: recent runs with when each started, what triggered it, its result, and a summary of what it found. A run still going shows **Running**; one with no result 20 minutes after it started was stopped before it could report, and shows **Did not finish**. Select a run to open its page
- **Lifecycle suggestions**: deprecations, retirements, and replacements discovery suggests. **Accept change** applies one, with the suggested successor or one you type, and says when the model leaves the pickers. **Dismiss suggestion** dismisses it for good: you type the model id to confirm, and discovery does not raise it again while the provider's signal is unchanged. Both record their reason in the audit log. **Model prices** opens the Prices section
- **References to unavailable models**: fallback chains and defaults that point at a deprecated, retired, not callable or unknown model. **Check references** asks every provider and shows the result; nothing is checked until you ask. After you accept a lifecycle suggestion or edit a lifecycle, a report you already loaded says it was made before your last change; check again to update it

When discovery is off, the section says so and offers **Open settings**. **Run discovery** in the page header starts a run now; a toast links to the run when it finishes, and the list and prices refresh.

### Evidence in the accept reason

The reason for accepting a suggestion is the audit trail for the change, so the dialog fills it in with the evidence for you to check: the provider's deprecation page (OpenAI, Anthropic, Google AI Studio, or the AWS Bedrock legacy page), the suggested dates in that page's own words, and the discovery signal that raised the suggestion. For a model that dropped off the provider's model list, the signal says for how many runs it has been missing. Edit the text as needed, or pick a preset such as **Confirmed on the vendor page** or **Successor checked against the vendor page** to put in front of it. The reason is still required: with it cleared, the dialog does not accept.

### Settling suggestions in bulk

Use the checkbox at the start of each row to select suggestions, or **Select all N suggestions** in the bar that appears. The bar offers **Accept selected** and **Dismiss selected**. The dialog lists the selected models with their suggested changes and asks for one reason, recorded with each of them. A bulk accept starts with a shared evidence line: the line itself when every model would get the same one, otherwise each vendor page and signal involved. A bulk dismiss cannot be undone, so you type the number of suggestions to confirm it.

Each model is then settled on its own, one after another, as if you had settled it from its row: it gets its own lifecycle change and its own audit entry, and the dialog shows how many are done. A bulk accept takes each suggestion as it stands and never overrules discovery: a model whose successor fails the auto-remap checks is skipped.

When the run ends, a summary above the table lists the models that were not settled, with the reason. **Review** opens the accept dialog for a skipped model, where you can change its successor or accept it anyway. Models that were not settled stay selected, so you can try them again from the bar.

### Run page

A run's page shows what the run changed, grouped as **Added**, **Listed**, **Repriced**, **Lifecycle changes**, **Overruled sources**, and **Long-context rates not stored** (flat price rows whose source charges more for long prompts, so those prompts bill at the flat rate). A run in report-only mode shows the same groups as **Would add**, **Would list**, and **Would reprice**. Models from the run that still need a decision are listed with their reasons, their fix actions, and **Open model**. Runs are kept for 90 days.

## Settings

The Settings section holds the model settings; the general Settings page does not show them and links here instead. Edits are staged and saved together, as on the [Admin Settings](./admin-settings.md) page.

| Group | Settings |
| --- | --- |
| Discovery | Whether discovery runs, whether it may contact provider sources, **Discovery mode** (Report only or Writes changes), **New-model policy** (when a newly found model is listed), the price band (the largest price change discovery applies without review), **Replacement for retired models** (suggest or apply), and whether a write-mode run probes new OpenAI models for the tool support they take |
| Defaults | The default model, the recommended models pinned in the picker, and the operations models used for background work |
| Free tier | Whether the free-tier model gate is on, its **Gate scope** (all models or media models only), the models free accounts may call, and **Models Blocked for Free API Use**: models that free accounts cannot use with an API key, or signed in through the completions API, which the CLI and the Desktop app use, one ID per line, with `*` covering a whole family (`claude-opus-*`). Web chat is not affected, including Desktop chats synced with it, and buying any credits or a plan lifts the block. **Model Trial** lets free accounts with a verified email try one better text model in web chat, paid by the platform: set the tries per account, the model ID and a daily USD budget. It stays off until all three are set. A try runs without tools, and one that fails is given back |
| Generation | One switch per video and music model, controlling whether users can start jobs with it |

## Best practices

- Work through **Needs review** first: it lists every model waiting for a decision
- Use tags and entitlements to control access to expensive models, and check the audience effect in the preview before applying a bulk change
- Write reasons that say why, not what: the Admin log already records what changed
- Set a fallback for models your users depend on

## Related Articles

- [Admin Settings](./admin-settings.md)
- [Credit Analytics](./credit-analytics.md)
- [Model Logs](./model-logs.md)
- [Tool Definitions](./tool-definitions.md)
