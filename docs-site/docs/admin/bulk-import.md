---
title: Bulk User Import
description: Create many passwordless user accounts at once from the Invite Center, with starting credits, storage, tags and a landing path per row.
sidebar_position: 13
last_reviewed: 2026-12-16
tags: [admin, import, users, csv]
---

# Bulk User Import

You create many user accounts in one request from **Invite Center > Invites > Bulk invite**, in the **Create accounts** mode.

## Who can use it

- The **Invites** section of the Invite Center is shown only to full administrators. A delegated admin sees only the **Pending** and **Partner signups** sections their permissions allow.
- The account-creation endpoint requires the `settings:manage` admin permission. Giving accounts starting credits, from a row or from a grant package, also requires `credits:adjust`, and only full administrators can assign managed tags or tags that gate a data lake.
- A request is refused as a whole, before any account is created, when:
  - the admin lacks `credits:adjust` and a row or the chosen grant package gives credits,
  - a delegated admin assigns a managed tag or a tag that gates a data lake, from a row or from the package,
  - any row's starting credits (or the chosen package's credits) exceed the per-account credit balance cap, or
  - the chosen grant package is not found, inactive or expired.

  The rows then stay in the table as drafts and a "Failed to send invites" message appears.

## Open the draft table

1. In the admin sidebar, select **Invite Center**.
2. Select the **Invites** section, then the **Bulk invite** tab.
3. Make sure **Create accounts** is selected (the other mode is **Send invites**).

The table has the columns **Email**, **First**, **Last**, **Credits**, **Storage**, **Tags**, **Landing** and **Status**. A new empty row is always kept at the bottom.

The page header has three shortcuts:

| Button | What it does |
|--------|--------------|
| **Quick invite** | Adds an empty row at the top of the table and focuses its email field. |
| **Generate codes** | Opens the **Invite codes** tab. |
| **Paste CSV** | Opens the **Paste CSV Data** panel. |

## Add rows from CSV

In the **Paste CSV Data** panel, paste one user per line. There is no header row; values are read by position:

| Position | Field |
|----------|-------|
| 1 | Email |
| 2 | First name |
| 3 | Last name |
| 4 | Credits |
| 5 | Storage, in MB |
| 6 | Tags, separated by semicolons |
| 7 | Landing path |

A line that contains a tab is split on tabs, otherwise on commas. Blank lines are skipped. The panel shows "Detected N rows"; select **Add N to Draft Table** to append them.

```text
alex@example.com, Alex, Rivera, 100, 5000, Developer;Analyst
jane@example.com, Jane, Smith
```

You can also paste multiple lines straight into an **Email** cell: they are parsed the same way and added as rows.

## Row validation

A row with an email is checked before it is sent. Its error is one of:

- "Invalid email format"
- "Landing path must start with a single /"
- "Duplicate email in table"

Rows with an error are not sent.

## Credits, storage and grant packages

- An empty or non-numeric **Credits** or **Storage** cell is sent as 0, and a negative value is sent as 0.
- A **Storage** value of 0, including an empty cell, gives the account a storage limit of 0 MB rather than the default, so it cannot upload files until an admin raises the limit. A **Storage** value above 1,000,000,000 MB fails its row.
- If you choose a **Grant package**, every created user gets the package's credits (and its storage, when the package sets one) instead of the row amounts, and the package's tags are added to each row's tags. Each account reserves a redemption against the package; a row the package refuses fails on its own and its account is not kept. A row also fails, and its account is not kept, when its inbox has already received a signup grant and the package gives credits, unless the package is marked **Legacy**.
- **Default landing path** applies to every row whose **Landing** cell is empty. A row's own **Landing** cell wins; with neither set, the package's landing path is used, or `/new`.

## Send

- **Send N Invites** sends every valid draft row.
- Select rows with the checkboxes to get a toolbar with **Apply Tags**, **Send Selected** and **Delete**.

All rows go to the server in one request, and each row succeeds or fails independently. For each created account:

- The account has no password. The user receives a welcome email with a sign-in link and signs in with a one-time code.
- The username is made from the part of the email before `@`, with disallowed characters and a leading `persona-` removed and cut to 64 characters; when no letter or digit is left, a `user-` name with random characters is used. Two emails with the same local part therefore collide.
- A row fails with "Email already in use" or "Username already in use" when an account with that email or username already exists.

## Results

Each sent row's **Status** changes to **Sent** or **Failed**; hover **Failed** to see the error. Sent rows can no longer be edited. Failed rows are not sent again by **Send N Invites** or **Send Selected**, even after you edit them. To try a failed row again, delete it with its delete icon, add the email in a new row, and send. While the failed row is still in the table, a new row with the same email shows "Duplicate email in table" and is not sent.

A row can show **Failed** even though its account was created, when a step after creation (such as queuing the welcome email) fails. Sending that email again in a new row then fails with "Email already in use".

The created accounts are recorded in the admin audit log as one bulk-creation entry.

When every row succeeds, the table is replaced by a summary with **Copy invite summary** and **Invite more people**. When some rows fail, the summary appears below the table with a **Failed:** list of each email and its error.

## Related Articles

- [Waitlist](./waitlist.md)
- [Invite Codes](./invite-codes.md)
- [Credit Analytics](./credit-analytics.md)
