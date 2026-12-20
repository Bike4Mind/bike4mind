---
title: System Prompts
description: Manage the prompts AI features run on, and the global knowledge files added to every chat
sidebar_position: 19
last_reviewed: 2026-12-16
tags: [admin, prompts, ai, system]
---

# System Prompts

The **System prompts** tab manages two things: the prompts that AI features run on, and the global knowledge files that are automatically added to every chat completion for every user across the platform.

## Who can open it

Admins can open the tab. A delegated admin needs the `settings:manage` permission, which also covers creating, editing and deleting prompts and changing the knowledge files.

## Overview

The page header shows the title "System prompts" with the number of prompts, a help button, a **Refresh** button and a **New prompt** button.

A banner below the header explains how prompts work:

- Prompts load from code defaults. An override changes a prompt live, without a deploy. Overrides are versioned and apply at once wherever the prompt is used.
- Many features pair two prompts: a **System** prompt that sets how the AI behaves, and a **Main** prompt that carries the data and instructions. The chip under each prompt's name shows its role.

## Filtering and Search

The filter bar sits above the table. The search box comes first and matches prompt names, descriptions, content and tags. Next to it are three filter chips: **Category**, **Source** (Code or DB) and **Status** (Enabled or Disabled). A filter applies as soon as you pick a value; the x on a set chip clears it.

When the filters match nothing, the table shows "No prompts match these filters" with a **Clear filters** button.

## Prompts Table

Names and descriptions do not wrap: a long one is cut short with an ellipsis. On a narrow screen the table scrolls sideways inside its own frame instead of squeezing the columns.

| Column | Description |
|--------|-------------|
| **Name** | The prompt name, cut short with an ellipsis if it is long (hover it to see the full name). A "Default updated" chip appears when the code default has changed since the active override was written. Below the name are the role chip (System or Main) and up to two tags. |
| **Description** | One line; hover it to see the full text. A dash when the prompt has no description |
| **Category** | The prompt category |
| **Source** | "DB" for a prompt with a database override, "Code" for a code default |
| **Latest** | The latest stored version, for DB prompts; a dash for Code prompts |
| **Active** | For DB prompts, the version the app uses: "Default" when the override points back at the code default, or a stored version such as "v2". A dash for Code prompts |
| **Usage** | The usage counter stored with the override, for DB prompts; a dash for Code prompts |
| **Success** | For DB prompts, the stored success count as a percentage of the usage counter, or N/A when the counter is 0; a dash for Code prompts |
| **Status** | Status chip: Enabled (green) or Disabled (grey) |

You can sort by Name, Category, Source, Usage and Status. The footer shows the range of rows and lets you show 25, 50 or 100 rows per page.

The row actions are in the "..." menu at the end of each row:

- **View details** opens the prompt's details: ID, description, category, tags, supported variables and content. For a prompt with an override it also shows the active version, the latest stored version, status, who last updated it and when, and (unless the app is using the code default) the usage count and success rate. For a prompt with no override it shows only the source (Code default) and status.
- **Edit override** opens the "Edit prompt" dialog. For a prompt with no override yet, the item reads **Create override**.
- **Delete prompt** appears only for a prompt that exists only in the database (it has no code default). A confirmation dialog asks first; **Delete prompt** then removes the prompt entirely. Its version history is kept, and the deletion is written to the admin log. A prompt that has a code default cannot be deleted.

## Creating and Editing Prompts

**New prompt** in the page header opens the "New prompt" dialog. Enter a **Prompt ID** (lowercase with underscores, for example `sales_briefing_mode`), a **Name**, a **Description**, the **Prompt content**, a **Category**, **Tags**, **Variables** and a **Status**, then click **Create prompt**. The dialog notes that creating a new prompt makes it available in production immediately. The server requires an ID, name, description, content and category, and refuses an ID that is already stored with "Prompt ID ... already exists". Creating, editing, switching versions and deleting are each written to the admin log.

The "Edit prompt" dialog names the prompt and its ID at the top and has the same fields, without the Prompt ID:

- For a prompt with no override, **Create override (v1)** saves your changes as the first stored version.
- For a prompt with an override, a version selector next to **Prompt content** lists the latest version, earlier versions and **Default (code)**. The active version is marked with a check. Depending on the version you view and whether you have changed anything, the dialog offers **Use vN** (switch to that version), **Save + Use vN**, **Use default**, **Save to vN** and **Save as new version**.
- When the code default has changed since the override was written, a banner says so and offers **View code default** so you can compare the two.

## Global Knowledge Files

The **Global knowledge files** section, below the prompts, lists the files that are added to every chat completion for every user. Use them for universal instructions, grammar rules or company-wide guidelines.

### File List

The configured files are listed in one table:

| Column | Description |
|--------|-------------|
| **File** | The name of the uploaded file, or "File not found" for a missing file |
| **ID** | The unique identifier of the file |
| **Type** | The format of the file (e.g., text/plain, application/pdf) |
| **Size** | Formatted size (Bytes, KB, MB, GB) |
| **Updated** | Date the file was last modified |
| **Status** | Available (green) or Missing (red) |

The row actions are in the "..." menu at the end of each row:

- **View file** opens the file in the Knowledge Modal viewer in read-only mode.
- **Remove from list** opens a "Remove knowledge file" confirmation, because the file stops being included in AI conversations for every user. Pick a reason or write one, then click **Remove file**. The reason is not stored, but the settings change is written to the admin log. The file is removed from the global knowledge files; the file itself is not deleted.

**View file** appears only for a file that was found.

### Missing Files

If loading a configured file returns not found (404), for example because the file was deleted, its row shows a red "Missing" chip and "File not found". A banner above the table gives the number of missing files. If loading the files fails with any other error, every configured file is shown as Missing. Remove a missing file reference with **Remove from list** in its row menu, then confirm with **Remove file**.

### Empty State

When no files are configured, the table shows "No knowledge files yet" with an **Add files** button.

### Adding Files

Click **Add files** to open the "Add system files" dialog:

1. **Search files**: type a file name. The list updates once you pause typing for 300 ms.
2. **Browse**: the list shows files you own, up to 20 at a time, oldest first. Search to find a file that is not listed.
3. **Select**: click **Select** on one or more files. Files already configured show an "Already added" chip and cannot be selected again.
4. **Confirm**: click **Add selected files**.

The number of selected files is shown at the bottom of the dialog.

## How It Works

Global knowledge files are stored as a comma-separated list of file IDs in the `SystemFiles` admin setting. Each chat completion reads that setting and adds the files' content to the conversation sent to the model, together with any files the user has enabled for themselves.

## Related Articles

- [Admin Settings](./admin-settings.md)
- [Models](./models.md)
- [Agent Operations](./agent-operations.md)
