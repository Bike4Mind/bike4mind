---
title: File Management
description: Upload, list, tag and delete site files on the admin Files page
sidebar_position: 32
last_reviewed: 2026-12-16
tags: [admin, files, storage]
---

# File Management

The **Files** page in the admin console lists the site files every user has uploaded through it, and lets you upload, tag and delete them. The page describes them as "Site files such as reports, logos and export templates."

## Opening the page

The Files page is not listed in the admin sidebar. Open it by going to `/admin?tab=files`. It is available to full admins only: a delegated admin cannot open it.

## Uploading files

The drop area at the top of the page reads "Drag and drop files or **Browse**". You can:

- Drag files onto the drop area.
- Click **Browse** to pick files.

You can drop up to three files at once. An image larger than 3 MB is resized in your browser before upload. Each file is stored with you as its uploader.

HTML, XHTML and SVG files are rejected with "Content type ... is not allowed", and a file whose type is not recognized is rejected with "Invalid mime type ...". File names longer than 255 characters are rejected too.

You can cancel an upload while it is in progress: a cancelled upload shows no error, and its file record is removed. If an upload fails, the error appears on the file in the drop area and in a toast. When the transfer to storage fails after the file record was created, the row stays in the table as **Pending**.

## File table

Below the drop area, the table lists every uploaded file, newest first. The page header shows the number of files. The table refreshes itself when a file record is updated, and a bar shows across the top of the table while it reloads.

| Column | Shows |
|--------|-------|
| **File** | The file name, with its storage path underneath |
| **Size** | The file size, for example `1.2 MB` |
| **Tags** | The file's tags, or `-` when it has none |
| **Uploaded by** | The uploader's name and email, or "Deleted user" when that account no longer exists |
| **Uploaded** | How long ago the file was uploaded |
| **Status** | **Pending** until storage confirms the upload, then **Complete** |

You can sort by **File**, **Size**, **Uploaded by** and **Uploaded**. The table shows 25 rows per page by default; the footer has a **Rows per page** selector (25, 50 or 100) and previous and next page buttons.

When there are no files, the table shows "No files yet" with a **Refresh** button. If the list fails to load, you see "Files could not be loaded." with a **Try again** button.

## Editing tags and description

Click a row, or open its actions menu and choose **Edit tags and description**. The **Report settings** dialog opens:

- **Tags**: type a tag and press Enter to add it. Click a chip's delete icon to remove it, or press Backspace in an empty field to remove the last one.
- **Pre-defined tags**: click **Quarterly Reports**, **Annual Reports** or **Special Reports** to add it.
- **Gated**: a switch that adds or removes the `Gated` tag.
- **Description**: supports Markdown, with a **Preview** below.

Click **Save**. You see "Report updated" on success, or "Failed to update report" if the change was not saved. The change is saved only for a file you uploaded yourself; on a file another user uploaded, the save fails.

## Deleting files

The **Delete file** action appears in a row's actions menu only for files you uploaded yourself.

1. Open the row's actions menu and choose **Delete file**.
2. The **Delete file** dialog says the file "is removed from storage and stops being served. This cannot be undone."
3. Pick a reason (**Outdated or replaced file**, **Uploaded in error** or **No longer used on the site**) or write one of at least 5 characters. The reason is not stored: the dialog says the audit entry for this action has no reason field.
4. Click **Delete file**.

The file record and the stored file are both deleted, and you see "File deleted". If the deletion fails, you see "The file could not be deleted. Try again." and the dialog stays open.

---

## Related Articles

- [Admin Dashboard Overview](./overview.md) - Navigation and layout
