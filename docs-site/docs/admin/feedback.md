---
title: Feedback
description: Managing user feedback submissions in the Bike4Mind admin panel
sidebar_position: 4
tags: [admin, feedback, support]
---

# Feedback

The Feedback tab is where administrators review, triage and manage the reports and comments people send from the app. You can search and filter reports, change their status, delete them, and export them to CSV.

Open it from **People > Feedback** in the admin sidebar. Only a full administrator can open this tab; no delegated admin permission includes it.

## Where Feedback Comes From

| Surface | Tags | What it is attached to |
|---------|------|------------------------|
| Help modal | `feedback`, `cs` | The product; when a conversation is open, also that conversation and, when loaded, its newest turn |
| **Submit Bug & Feedback Report** dialog | `bug`, `bugReport` for a bug; `feedback` for feedback; none for a thumbs up or down | The answer it was opened on, with a diagnostic snapshot of the app |
| `/feedback <message>` in the chat composer | `feedback`, `slash-command` | The conversation as a whole |
| Help article feedback | none | One help article, identified by its slug |
| Help chat feedback | none | One help-chat answer |

The help modal, the **Submit Bug & Feedback Report** dialog and `/feedback` accept at most 10 reports an hour per signed-in account and 10 an hour per network address.

A thumbs up sent without a comment is stored as **Closed** with the resolution **No action needed**, so the default **New** view does not show it.

The list hides the `bug`, `bugReport` and `feedback` tags, because the type chip already says the same thing.

A `/feedback` report is filed against the **session**, not a single turn. The newest turn in that session at the moment of writing is recorded separately as context, so a reader can see where the user was when they wrote it without the report being mistaken for a verdict on that one answer.

Help-center comments are written by readers in the help article and help chat panels. Only a comment with text becomes a feedback report; what the reader *did* -- views, searches, the thumbs rating, the "report outdated" flag -- stays in the help event store. The comment text follows the same 90-day retention as every other report (see Data Retention below). The article slug and the "outdated" flag are copied onto the report itself and are kept as long as the report is, so an expired report still says which article it was about. Each of these reports carries a **help context chip** in the list showing **Help chat**, or the article slug (**Help article** when no slug was recorded), plus an **Outdated** chip if the reader set the flag. The thumbs verdict becomes the report's own type (Thumbs Up or Thumbs Down, or Feedback when the reader gave no rating), so it reads and filters like any other report. A change to the thumbs within 10 minutes of the first rating follows onto the report; a rating given later does not change it.

## Page Header

The page opens with the title **Feedback** and the number of reports matching the current filters. The actions on the right are a help button, **Refresh**, **Routing** (opens the **Feedback routing** dialog) and **Export CSV** (see Actions below).

Below the header, a strip of figures shows **Open** (New and In progress), **Received, last 24 hours**, **Thumbs-down share, 7 days** and **Last 30 days by type**. Selecting a figure clears the search and replaces the current filters with the ones that figure counts.

## Filters

Above the filters, three status views switch the list between common queues: **New** (the default), **Open** (New and In progress) and **All**. The view that matches the current status filter is highlighted; picking a view changes only the status filter and keeps every other filter.

Below them, one row holds the search box followed by the **Status**, **Type**, **Area**, **Severity**, **Resolution**, **Bug reason**, **Received**, **Comment**, **Subject** and **Organization** filter chips and a **Mine** toggle. A filter applies as soon as you pick a value; there is no Apply button. An unset chip is dashed and shows only its name; a set chip reads "Name: Value" and has an x that clears it. Changing any filter returns the list to its first page.

### Search

The search input filters feedback by matching against the **username**, **email**, or **content** of feedback entries. Matching runs on the server across every report, not just the page on screen, and the request is sent shortly after you stop typing rather than on each keystroke. Report text older than 90 days is automatically deleted (see Data Retention below), so search will no longer match on the content of an expired report.

### Status Filter

The **Status** chip filters by one or more statuses:

| Status | Default | Description |
|--------|---------|-------------|
| **New** | Selected | Newly submitted feedback that has not been triaged |
| **In progress** | Not selected | Feedback that is being actively addressed |
| **Closed** | Not selected | Feedback that has been resolved or dismissed |

By default, only **New** feedback is shown, and the chip reads "Status: New". Pick another status from the chip's menu to add it, or pick a selected one to remove it; with two selected the chip reads, for example, "Status: New +1". Clearing the chip, or removing its last status, shows every status, so the filter never leaves you with no status selected.

Within the selected statuses, reports are ordered purely by date; there is no New-before-In-progress-before-Closed grouping. If you want to work one status at a time, filter to it.

### Type, Area, Severity, Resolution and Bug reason

- **Type** filters by **Bug**, **Thumbs down**, **Feedback** and **Thumbs up**; you can pick several. A report with no type (such as one from the help modal) counts as **Feedback**.
- **Area** and **Severity** filter by a report's triage labels: the labels an admin set, or otherwise the AI-suggested ones. They match no report unless AI feedback triage is turned on and ready.
- **Resolution** filters closed reports by how they were closed (**Fixed**, **Won't fix**, **Duplicate**, **No action needed**). Picking one also sets the status filter to **Closed** only.
- **Bug reason** filters by the reason picked on a bug report (**Wrong answer**, **Didn't respond**, **Error shown**, **UI broken**, **Slow**, **Other**).

### Mine and Reporter

**Mine** shows only the reports you own (see the **Owner** column below). Selecting a reporter's earlier reports in the detail panel clears the other filters and shows that person's reports in every status, with a **Reporter** chip whose x shows every reporter again.

### Organization Filter

The **Organization** chip filters feedback by the submitting user's organization. It appears once at least one report has an organization.

- Selecting nothing shows feedback from all organizations (the default)
- Individual organization names, taken from every report you can see

Pick several organizations from the chip's menu to combine them. The list of available organizations is not narrowed by the filter itself, so selecting one does not remove the others from the menu.

### Subject Filter

The **Subject** chip filters feedback by what the report is *about*. While it is unset, every report is shown whatever its subject (the default). Its menu offers:

| Menu entry | Shows |
|------------|-------|
| **Conversation turn** | Reports filed against one specific answer in a conversation |
| **Conversation** | Reports filed against a conversation as a whole, with no single answer named |
| **Product** | Reports about the product in general, filed outside any conversation |
| **Help** | Comments written on a help article or a help-chat answer |

A report's subject is decided when it is filed, narrowest first: one that names a turn is **Conversation turn**, one that names only a session is **Conversation**, and one attached to neither is **Product**. So a help modal report sent while a conversation is open is filed as **Conversation turn** when the app has that conversation's newest turn loaded, and as **Conversation** otherwise. Help-center comments are recorded as **Help** by the help surfaces themselves rather than by that rule, which keeps them separate from general product feedback. Use the help context chip on the row (see Where Feedback Comes From above) to tell an article comment from a help-chat one.

Unlike the organization filter, only one subject can be selected at a time -- the server takes one subject or none. Click the x on the chip to clear it.

The subject filter combines with search, status and organization rather than replacing them, and the CSV export respects it along with the rest.

### Received Filter

The **Received** chip limits the list to reports created in a time window: the **Last 24 hours**, **Last 7 days** or **Last 30 days**, or a **Custom range**. Custom range opens a **Choose a date range** dialog with **From** and **To** dates. Both dates are inclusive and use your own time zone, and you can leave either one empty to get an open-ended range ("Since Nov 1" or "Until Nov 8"). The chip shows the range you picked; pick **Custom range** again to change it. A window and a custom range are one filter, so picking one replaces the other.

### Comment Filter

The **Comment** chip separates reports written with text from those without, such as a thumbs-down with no comment. **Has comment** shows reports that were submitted with text and **No comment** shows the rest. A report whose text has expired (see Data Retention below) still counts as having a comment. So does an older report from the bug-report form whose only text is "No feedback details provided", which that form filled in when nothing was typed.

All filters except the search text are kept in the page URL, so a copied link reopens the list with the same filters (the search box starts empty). Filters combine with each other and with search, and the CSV export uses the same filters and search.

### Sorting

Click the **Created** column header to toggle between ascending and descending date order. The default sort order is descending (newest first). Sorting is by date alone and is applied across the whole filtered set on the server, so it reorders every match rather than just the rows currently on screen.

## Feedback List

Reports are listed in one table with the following columns:

| Column | Description |
|--------|-------------|
| **Created** | How long ago the report was filed (for example "2 days ago"). Hover it to see the full date and time. |
| **Reporter** | Username (a link to the reporter's admin profile when the report has a user ID), organization, email, and the user ID as a short chip (for example `690078...0001`). Click the chip to copy the full ID. |
| **Feedback** | The type chip, the subject, up to two tags (with a count of any more), the help context chip and a **Truncated** chip where they apply, then the report text with preserved whitespace and word wrapping. Long text scrolls inside the cell; open the report to read it in full. **Truncated** means the original submission was cut down to 4,000 characters. Expired content (see Data Retention below) renders as `[content expired]`, and a report sent without text reads "No comment". |
| **Status** | A status select (see Update Status below), with the resolution under it for a closed report |
| **Owner** | Who owns the report, or "Nobody" |

A checkbox at the start of each row selects it for bulk actions (see Bulk Actions below).

The last cell of each row holds a **...** button that opens the row menu: **Copy link to this report**, **Open the conversation at this turn** or **Open the conversation** (see Deep Links below), **Email reporter** (see Emailing the reporter below) and **Delete feedback**. The button shows while you hover or focus the row, and always on touch screens. No row has a delete button of its own.

The **Created** header is clickable and toggles the sort direction, displaying an up or down arrow to indicate the current order.

On a narrow window the table keeps its columns and scrolls sideways inside its own frame instead of squeezing them.

Click anywhere on a row, or focus it and press **Enter**, to open the report in a detail panel (see Report Details below). Clicking the status select, the checkbox, a link or the **...** button does not open it.

### Keyboard shortcuts

With a row focused (and no text field focused), **J** and **K** move to the next and previous row, **I** sets the report to In progress, **C** starts closing it, and **E** starts an email to the reporter. In the detail panel, **J** and **K** move to the next and previous report and the other keys act on the open report.

## Report Details

The detail panel, titled **Feedback report**, slides in from the right over the list, which keeps its filters, sort and page. Below 900 px wide it covers the full width of the window.

| Part | What it shows |
|------|---------------|
| **Header** | The report's place in the current list (for example "3 of 40"), **Previous** and **Next** arrows, a link icon that copies a link to this report, and a close button |
| **Summary** | Status, the stored type (Bug, Feedback, Thumbs Up or Thumbs Down; none for a report filed without a type), subject, the bug reason for a bug report, and how long ago it was filed |
| **Text** | The full report text, with the help context chip, chips for where the report was written (platform, app version, page, window size and model, where recorded), the **Truncated** chip and tags where they apply |
| **Links** | **Open conversation at this turn** (or **Open the conversation** for a report on a whole conversation) opens it in a new tab; **Open the help article** opens the article a help report was written on in the help panel |
| **AI suggestion** | When AI feedback triage has suggested labels for the report: the suggestion, and **Review labels** to set the labels |
| **Similar reports** | Reports of the same type with matching text from the last 14 days, open ones first |
| **Reporter** | Name, email, organization and user ID, with **Email reporter** to start an email to them and **Open profile** to open the reporter's admin profile in a new tab. For a reporter with an account it also shows the plan, account age, account status (Active, Suspended or Deleted) and, when there are any, a button for the reporter's earlier reports |
| **Unsaved reply** | For a report filed on a reply the server has no record of: the client id, finish reason, error, whether it timed out, and retries |
| **Client diagnostics** | The diagnostic snapshot sent with the report, where there is one |
| **This turn** | For a report on a conversation turn: the model and provider, the tools the turn called (and how many failed), input and output token counts, the knowledge search outcome, and how many sources were cited. This is a short summary, not the raw diagnostic record. |
| **Status** | The resolution of a closed report (with **Open original report** for a duplicate), a status select that works like the one in the row, the **Owner**, and when the report was filed and when it last changed |
| **Internal history** | Status changes and internal notes on the report, with **Add internal note**. The panel notes that notes are private to moderators and expire with the report text. |

**Previous** and **Next** move through the list as it is currently filtered and sorted, turning the page when you reach the first or last report on it. If you change a report's status so it no longer matches the status filter, **Next** opens the report that took its place.

Press **Escape** or the close button to close the panel; focus returns to the row of the report you were reading.

## Actions

### Update Status

Each feedback entry has a status select in its **Status** column:

| Status | Description |
|--------|-------------|
| **New** | Initial state for incoming feedback |
| **In progress** | Feedback is being investigated or worked on |
| **Closed** | Feedback has been addressed or dismissed |

Changing the status to **New** or **In progress** saves at once. Choosing **Closed** first opens a **Close feedback** dialog: pick a **Resolution** (**Fixed**, **Won't fix**, **Duplicate** or **No action needed**) and give a reason, then select **Close feedback**. A **Duplicate** resolution also needs the **Original report id**, which must be a different, existing report.

After a change, a toast names the report's type and reporter and the new status, with **Undo** and, where there is one, **View audit entry**. If someone else changed the report's status first, the change is refused with a toast that starts "Failed to update feedback status: This report is already" and the list reloads to show where it is now. **Undo** works only while the report is still where that change left it; otherwise a toast reads "Could not undo: This status change is no longer the latest one. Refresh and try again." Every status change is recorded in the admin audit log.

### Delete Feedback

Open the row menu (**...**) and choose **Delete feedback**. A **Delete feedback** dialog names the reporter and says the deletion cannot be undone. Pick a reason (Spam or abuse, Duplicate report, Test submission) or write a note of at least 5 characters to enable the red **Delete feedback** button. The reason is recorded with the deletion in the admin audit log. Deleting a report also deletes its text, its internal notes and its triage labels. Upon successful deletion, a toast names the deleted report's type and reporter.

### Bulk Actions

Select rows with their checkboxes to open a bar with the selected count, **Set status** and **Delete**, plus **Select all N matching** to select every report that matches the filters. **Set status** opens a **Set feedback status** dialog (closing asks for a resolution, as above); **Delete** opens a **Delete selected feedback** dialog with its own reason presets. Both dialogs need a reason and a preview of the reports that will change before you can apply them, and a bulk delete also asks you to type the report count. A batch is limited to 100 reports; a larger selection is refused with "Select at most 100 reports. Narrow the filters and try again." A batch applies to all its reports or to none. If the selection changed after the preview, it is refused and you preview again. Each report changed or deleted gets its own admin audit log entry with the reason.

### Deep Links

Two items in each row's menu link out of the list. The detail panel offers the same two.

| Menu item | What it does |
|-----------|--------------|
| **Copy link to this report** | Copies an absolute URL that reopens this tab with the report open in the detail panel. |
| **Open the conversation at this turn** / **Open the conversation** | Opens the session the report came from in a new tab, scrolled to the turn it was filed against when there is one. Shown only for a report attached to a session. |

A copied link opens its report in the detail panel whether or not it matches your current filters
or page; when the report is not on the page of the list on screen, **Previous** and **Next** are unavailable. If
the report has since been deleted, or you cannot read it, the panel says "This report is no longer available, or you do not have access to it." In a very long
conversation the jump may land on the newest message first and reach the highlighted turn as older
history loads; if that part of the history never loads, you stay at the newest message.

### Emailing the reporter

**Email reporter** (in the row menu and next to **Open profile** in the detail panel) opens a draft in your mail client addressed to the person who filed the report. The subject names the report by the day it was filed, and the body quotes the report's text, one `>` line per line of the report. A very long report is cut at 1,500 characters with a final `> ...` line, so the draft stays small enough for mail clients to open.

The action is hidden for a report with no email address. A report whose text has expired (see Data Retention below) opens a draft with the subject and no quote. Replies go out from your own mail account, not from Bike4Mind.

### Refresh

The **Refresh** button in the page header reloads all feedback data from the server. It is disabled while data is loading. If the list fails to load, it says "Could not load feedback." with a **Try again** button in place of the rows.

### Export CSV

The **Export CSV** button in the page header generates a CSV file containing every feedback entry matching the current filters -- not just the page on screen. Exports are capped at 5,000 rows; when the cap is hit, a toast says so ("Export capped at 5000 rows - narrow the filters for the rest.") rather than handing you a short file that looks complete. The exported file is named `feedback_YYYY-MM-DD.csv` with the current date in UTC. The CSV uses the `papaparse` library for generation, and cells that a spreadsheet would read as a formula are escaped.

Exported columns, in order:

| Column | Description |
|--------|-------------|
| ID | Feedback document ID |
| CreatedAt | Creation timestamp |
| Status | Stored status value (`New`, `InProgress`, `Closed`) |
| Resolution | Resolution of a closed report; empty otherwise |
| Type | Bug, Thumbs down, Feedback or Thumbs up |
| Subject | Conversation turn, Conversation, Product or Help |
| UserId | Reporter's user ID |
| Username | Submitting user's username |
| UserEmail | Reporter's email |
| Content | Feedback text, or `[content expired]` once the report is past the 90-day retention window (see Data Retention below) |
| HelpArticle | Article slug for a help-article report; empty for every other source |
| Organization | User's organization |
| UpdatedAt | Last update timestamp |
| Platform, AppVersion, Page, Viewport, Model, UserAgent | Where the report was written, where recorded |

The **Export CSV** button is disabled while the list is loading and when no feedback matches the current filters. If the export fails, a toast says "Failed to export feedback."

## Pagination

The table has one pager, in its footer:

| Setting | Details |
|---------|---------|
| Rows per page | Selectable: 25, 50, or 100 (defaults to 25) |
| Navigation | Previous and next arrow buttons |
| Range | Displayed as "1 to 25 of N", where N is the server-side count of every report matching the filters (also shown beside the page title) |

## Data Retention

Feedback text is **automatically deleted 90 days after submission**. A report's internal notes and its **Area** and **Severity** triage labels (AI-suggested and admin-set) expire at the same time as its text, so an expired report no longer matches those filters. The structured record (status, reporter, organization, tags, timestamps) is kept until the report is deleted. Once a report's text has been deleted, the list and CSV export both show `[content expired]` in its place, and it will no longer match a content search.

## Related Articles

- [Admin Dashboard Overview](./overview.md) - Overall admin panel navigation
- [User Management](./user-management.md) - Managing the users who submitted feedback
- [Analytics](./analytics.md) - Platform usage analytics
