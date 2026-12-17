---
title: Modals Management
description: Admin tab for creating, editing, previewing, and managing modals and banners shown to users
sidebar_position: 22
last_reviewed: 2026-12-16
tags: [admin, modals, announcements, ui]
---

# Modals Management

The Modals tab in the admin panel lists the modals and banners shown to users in the app. You can create new announcements, edit existing ones, preview them, turn them on or off, and delete them. Modals tagged `whats-new` are left out of this tab and managed in the dedicated What's new tab.

Full administrators can use the Modals tab. A delegated administrator can use it when they hold the **Manage settings** permission (`settings:manage`). See [Delegated Admin Permissions](./delegated-permissions.md).

## Modals Table

All modals (except What's New modals) are displayed in a sortable, searchable, paginated table with the following columns:

| Column | Description | Sortable |
|--------|-------------|----------|
| **Status** | "Active" when the modal is enabled, "Inactive" when it is disabled | No |
| **Type** | "Modal" or "Banner" | Yes |
| **Title** | The title, with the subtitle (modals) or banner message (banners) on a second line. Sorts by title | Yes |
| **Description** | The description on one line, with the full text on hover | No |
| **Targeting** | The modal's tags, comma separated. Shows "All users" if no tags are set. See [Tags](#tags) | No |
| **Priority** | The priority number | Yes |
| **Created** | Creation date, with the time below | Yes |
| **Updated** | Last update date, with the time below | Yes |

Click a row to open it in the wizard. Each row also has a "..." actions menu, which appears when you hover over or focus the row, with:

- **Edit modal** - opens the wizard with the modal's data
- **Preview modal** - shows the modal as users see it
- **Enable modal** / **Disable modal** - turns the modal on or off
- **Delete modal** - removes the modal after a typed confirmation

When the table is wider than the screen, it scrolls sideways inside its own frame.

### Sorting

Click a sortable column header to sort by that column. Click it again to reverse the order.

### Search

The search box above the table filters modals by matching the query against:

- Title
- Text message (for banners)
- Description
- Tags

Changing the search returns you to the first page. When nothing matches, the table offers a "Clear search" action.

### Pagination

Pagination controls appear below the table. Choose 25, 50, or 100 rows per page (default: 25), and use the previous and next page buttons to move through the list.

## Creating a Modal

Click "Create modal" to open the wizard in a dialog. A progress stepper at the top shows where you are, and the footer holds Back, Cancel, and Next. On the last step, Next becomes "Create modal" (or "Create banner"). Close the dialog with its close button, Cancel, or Esc. Clicking outside the dialog does not close it, and if you have made changes, closing asks you to confirm before your entries are discarded. If a save fails, the wizard stays open with your entries.

### Wizard Steps

The wizard steps differ slightly depending on whether you are creating a modal or a banner:

**For Modals:**

| Step | Name | Fields |
|------|------|--------|
| 1 | Type | Choose Modal or Banner |
| 2 | Content | Title (required), Subtitle, Description (required), "Show close button", "Include agree/acknowledge button" |
| 3 | Media | Upload an image via drag-and-drop or enter an image URL directly. Optionally add a product video: a 16:9 cut, a 9:16 cut, and a poster image for each. A poster needs its video, and invalid URLs block Next. The video plays only in the What's New slider; the modal users see shows the image |
| 4 | Targeting | Start Date (required), End Date (required), Priority, "Enable immediately", User Tags with suggestions |
| 5 | Behavior | Display Frequency preset (First Time Only, Weekly Reminder, Persistent, Custom) |
| 6 | Review | Summary of all settings, with a "Show live preview" button |

**For Banners:**

| Step | Name | Fields |
|------|------|--------|
| 1 | Type | Choose Modal or Banner |
| 2 | Message | Notification Title (required), Banner Message (required), Detailed Description (optional), "Allow dismissing", "Include action button" |
| 3 | Media | Image only (no video) |
| 4 | Targeting | Same as modal |
| 5 | Behavior | Same as modal |
| 6 | Review | Same as modal |

A new modal starts enabled, with the close button on, a start date of today (UTC), an end date seven days later, priority 0, and the First Time Only preset. A blank Priority is saved as 0. The wizard does not check that the End Date is after the Start Date.

Dates are read as UTC days: a modal or banner shows from 00:00 UTC on its Start Date and stops at 00:00 UTC on its End Date, so it does not show on the End Date itself.

In the app, a banner shows its image, or its Banner Message when it has no image, with a close button. Its Notification Title, Detailed Description, Allow dismissing and Include action button settings are not shown to users.

### Display Frequency Presets

The Behavior step provides presets for controlling how often a modal is shown to each user. A view is recorded when the user closes the modal (agreeing also closes it). Each user has one view record and one agree record shared by all modals, which affects Weekly Reminder and Custom:

| Preset | Behavior |
|--------|----------|
| **First Time Only** | Shown until the user has closed it once |
| **Weekly Reminder** | Shown until the user has closed it, then again once 7 days have passed since the user last closed any modal |
| **Persistent** | Shown until the user agrees. Turn on the agree button too: without it, the modal keeps showing |
| **Custom** | Shown until the user has closed it at least once and their closes of all modals together reach **View Threshold** (default 3) |

With Custom and the agree button on, an **Agree Threshold** field also appears. The display check does not use it.

The presets do not limit banners: the check reads only modal views and agrees, so an enabled banner shows on each app load within its dates until the user closes it.

### Tags

You add tags on the Targeting step. Suggestions include:

`new-user`, `premium`, `free-tier`, `beta-tester`, `power-user`, `inactive`, `trial`, `enterprise`

Tags must be in kebab-case format (lowercase letters and numbers, separated by single hyphens).

The app does not use a modal's tags to choose which users see it: a modal with tags is not limited to users who carry those tags.

## Editing a Modal

Click a row, or choose **Edit modal** from its "..." menu, to re-open the wizard with the existing modal data. The dialog title changes to "Edit modal" or "Edit banner", and the last step's button reads "Update modal" or "Update banner".

Saving an edit, or enabling or disabling a modal, is refused when the Title is over 200 characters, the Subtitle over 500 or the Description over 15,000. Creating a modal does not check these lengths.

## Previewing a Modal

Choose **Preview modal** from a row's "..." menu to see how the modal will appear to end users. For an image stored in the app's file storage, the preview requests a temporary signed link to display it. For a modal, the preview uses the same component users see. A banner is previewed in that modal component's banner layout, not as the banner users see.

## Deleting a Modal

Choose **Delete modal** from a row's "..." menu to open a confirmation dialog. Type the modal's title (or the word `delete` for an untitled modal) to enable the **Delete modal** button. Pick a reason or write a note of at least 5 characters as well; the button stays disabled until you do. The reason is not recorded, but the deletion itself is recorded in the Audit log, as are creating, editing, enabling and disabling a modal. Deleting removes the modal permanently, for every user. If the delete fails, the dialog stays open and an error toast explains why.

## Toggling Enabled/Disabled

Choose **Enable modal** or **Disable modal** from a row's "..." menu to switch the modal on or off. A toast reads "Modal enabled" or "Modal disabled", and the Status column updates. If the change fails, an error toast reads "Failed to update modal".

## Best Practices

- Use the Priority field to control display order when multiple modals are active simultaneously. Higher priority values display first.
- Use the Start Date and End Date fields to schedule time-limited announcements without needing to manually disable them later.
- Preview modals before enabling them to verify the layout, images, and content appear correctly.

---

## Related Articles

- [Admin Dashboard Overview](./overview.md) - Overall admin panel layout and navigation
- [What's New Modals](./whats-new.md) - Managing What's New feature announcements
