---
title: "What's New Modals"
description: Admin tab for managing hand-authored What's New modals and on-demand weekly highlights posted to Slack
sidebar_position: 23
last_reviewed: 2026-12-16
tags: [admin, announcements, whats-new]
---

# What's New Modals

The **What's new** tab manages the What's New modals you author by hand, and the weekly highlights posted to Slack. Open it from **Settings > What's new** in the admin sidebar. Release notes are managed in the **Release notes** tab.

Admins can open the tab. A delegated admin needs the `settings:manage` permission, which also covers creating, editing, enabling, disabling and deleting modals.

The page header shows the deployment's stage, plus **Refresh** and **Create modal** buttons.

## Upstream Release Notes Feed

Set the `WHATS_NEW_FEED_URL` environment variable to the https URL of another deployment's `GET /api/v1/whats-new` to serve its release notes in the What's New slider. When the upstream feed answers, its notes are served instead of local release notes. This happens even while local release notes are disabled, but not while the release notes configuration is malformed. When the upstream feed fails, the route falls back to local release notes (if they are enabled). Notes that match the release notes denylist are withheld, upstream or local.

The URL may instead point at a [JSON Feed](https://jsonfeed.org) document. Each item becomes one slide: its `title`, its `content_text` (or `summary` when `content_text` is blank), and a subtitle of its `date_published` date and its first tag (`Update` when it has none). An item with no title uses that tag as its title. Items without a valid date, or with neither a title nor text, are skipped. Entries are cursor-paginated newest first. A JSON Feed may live on this deployment's own domain, but this deployment's own `/api/v1/whats-new` route is refused, both directly and as a redirect target.

An upstream note's video or still image is served from the upstream deployment's own media route (`/api/v1/whats-new/media/...`), so setting `WHATS_NEW_FEED_URL` also adds its origin to the `img-src`, `connect-src` and `media-src` Content Security Policy directives. An upstream video or image with any URL outside that media route or this deployment's media allowlist is dropped (each on its own) and the slide shows without it.

## Modal Tables

The tab lists every What's New modal, split into two groups:

| Group | Criteria |
|-------|----------|
| **Active** | Enabled, and either no end date or an end date in the future |
| **Archived** | Disabled, or the end date has passed |

Active modals are shown in the main table. When any modal is archived, an **Archived modals** section with a count appears below it; click **Show archived modals** to expand it. Both tables list the newest modal first.

### Modal Table Columns

Both tables share the same columns:

| Column | Description |
|--------|-------------|
| **Title** | The modal title |
| **Date** | The modal's creation date (`YYYY-MM-DD`), or its recorded generation date if the record has one |
| **Status** | A chip reading **Active**, **Disabled**, **Expired** or **Expiring soon**. **Expired** wins over the others; **Expiring soon** means enabled with 7 days or fewer left. Hover it to see whether it is enabled and its expiry date |
| **Expiry** | A chip with the days left (for example `12d left`, shown as a warning at 7 days or fewer), **Expired**, or **No expiry** |
| **Source** | `self`, or the import source recorded on the modal if it has one |

Click a row to open its preview. Each row also has an actions menu with **View modal**, **Edit modal**, **Enable modal** or **Disable modal**, and **Delete modal**.

### Creating a Modal

Click **Create modal** to open the **Create what's new modal** dialog:

| Field | Description |
|-------|-------------|
| **Title** | Required. The announcement heading |
| **Display Date** | Optional date shown at the start of the subtitle, as `MMMM D, YYYY`. The field is marked required, but the dialog does not enforce it |
| **Subtitle** | Optional supporting text below the title |
| **Description** | Required. The announcement body |
| **Expiry Date** | Optional. A chosen date takes effect at the start of that day, UTC. Left empty, the modal expires 30 days after creation. The date picker allows today up to 2 years ahead |

The **Create modal** button stays disabled until the title and description are filled in. A new modal is enabled right away.

### Editing a Modal

Choose **Edit modal** from a row's actions menu to open the **Edit what's new modal** dialog, filled with the current values. A modal with audience variants shows **Internal** and **Customer** variant chips; each variant has its own title, subtitle and description, and a variant saved with an empty title is removed. Other modals show the **Title**, **Display Date**, **Subtitle** and **Description** fields of the create dialog. Both kinds have an **Expiry Date** field. Click **Save changes** to save.

### Previewing a Modal

Click a row, or choose **View modal** from its actions menu, to open a preview. It shows the title, subtitle and description (one chip per audience variant, when the modal has them), then chips for enabled or disabled, the source, the generation date (if set) and the expiry date (if set).

### Deleting a Modal

Choose **Delete modal** from a row's actions menu to open a confirmation dialog. Type the modal's title (or the word `delete` for an untitled modal) and pick a reason or write a short note; the **Delete modal** button stays disabled until you do both. The reason is not recorded, but the deletion itself appears in the **Audit log** tab. Deleting removes the modal for every user and cannot be undone. If the delete fails, the dialog stays open so you can retry.

### Toggling a Modal

Choose **Enable modal** or **Disable modal** from a row's actions menu. Disabled modals move to the Archived section.

### Pagination

Both tables page their rows. Choose 25, 50 or 100 under **Rows per page** (default: 25), and use the **Previous page** and **Next page** buttons below each table.

## Weekly Highlights to Slack

The **Weekly highlights to Slack** card is shown on the production, dev and PR preview stages only; it is hidden on other stages and on a fork's production. It summarizes published release notes with an LLM and posts the summary to a Slack channel. Highlights are generated only when an admin runs them; nothing in the code schedules a run. Reading, saving and running the card needs the `settings:manage` admin permission.

### Configuration

The card's title shows an **Enabled** or **Disabled** chip that follows the **Enabled** switch, including unsaved changes. The **Configuration** accordion holds these settings:

| Setting | Description |
|---------|-------------|
| **Enabled** switch | Saved with the config, but nothing reads it when highlights are generated |
| **Slack Channel ID** | The Slack channel where highlights are posted. Saving accepts an ID that starts with `C` or `D` |
| **Slack Team ID** | The Slack workspace (team) ID, starting with `T` |
| **Attach markdown file** | On by default. When on, a `.md` file of the highlights is attached to the Slack message |
| **Model** | The text model that writes the summary, grouped by provider. An unset or unavailable model falls back to the built-in default |
| **Prompt Template** | Optional custom template in Handlebars syntax, up to 10,000 characters. Left empty, the default template is used |

Click a template variable chip to insert it at the cursor, or its copy icon to copy it to the clipboard. The variables are `{{dateRangeStart}}`, `{{dateRangeEnd}}`, `{{modalCount}}`, `{{modalsFormatted}}` and `{{exampleFormat}}`. **View Default Template** shows the built-in template with a **Copy template** button, **Preview LLM Prompt** renders your template with sample data, and **Clear Template (Use Default)** empties the field.

**Save** and **Reset** are enabled only when there are unsaved changes.

### Running Highlights

| Button | Description |
|--------|-------------|
| **Dry run** | Opens a dialog with a start and end date (default: the last 7 days). **Run dry test** lists the release notes that would be summarized, without posting to Slack |
| **Run now** | Opens the same dialog; **Run now** queues a job that generates the highlights for the range and posts them to Slack. The button is disabled until a Slack channel and team ID are filled in. A PR preview does not run that job: the request is accepted, but no highlights are generated or posted there |

Both need a saved Slack channel and team ID: **Dry run** is not disabled without them, but the server refuses it. The date range can be at most 30 days, and at most the newest 50 release notes in it are summarized. Each admin can send one request per minute, and a dry run counts toward that limit.

If release notes are disabled, a run is skipped and a notice is posted to Slack; a dry run reports that generation would be skipped. If no release notes were published in the range, a warning is posted to Slack instead of highlights.

### Last Run Status

After a run, an alert shows "Last Run:" with its result and when it completed:

| Result | Meaning |
|--------|---------|
| **Success** | Highlights were generated and posted |
| **Failed** | Generation hit an error |
| **No release notes found** | No release notes were published in the range |
| **Skipped: release notes disabled** | Release notes are disabled, so nothing was generated |

When the last run produced highlights, a **Preview** button on the alert opens them.

## Best Practices

- Use the expiry date to archive announcements automatically, rather than disabling them by hand.
- Use **Dry run** to check which release notes fall in the range before you click **Run now**.

---

## Related Articles

- [Admin Dashboard Overview](./overview.md) - Overall admin panel layout and navigation
- [Modals Management](./modals.md) - Managing general modals and banners
