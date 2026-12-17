---
title: Invite Codes
description: Create, manage, and track registration invite codes for controlling user access to the platform
sidebar_position: 7
last_reviewed: 2026-12-16
tags: [admin, invites, registration]
---

# Invite Codes

The **Invite codes** view lets full administrators create and manage registration invite codes. Open it from **People > Invite Center**, then the **Invites** section, then the **Invite codes** tab. Delegated administrators do not see this section. Invite codes can be single-use or unlimited-use.

The view lists every registration code, not only the ones created here: it also shows the codes users send in referral invites and delegated invites.

## Tab Layout

The view is organized into two tabs, each with a count of its codes:

| Tab           | Description                                                                                       |
| ------------- | ------------------------------------------------------------------------------------------------- |
| **Available** | Codes whose status is not `used`, except unlimited-use codes past their expiry date.              |
| **Used**      | Codes whose status is `used`, and unlimited-use codes past their expiry date.                     |

When there are no codes at all, the view shows **No registration invites yet** with a **Create invite** button. An empty tab shows **No available registration codes** (with a **Create invite** button) or **No used registration codes**.

## Creating Invite Codes

Click **Create** (or **Generate codes** in the Invites header) to open the **Create registration invites** dialog. It has these fields:

| Field                           | Description                                                                                                                                                                                         |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Number of Invites to create** | How many codes to generate in one batch. Defaults to 1. Must be at least 1; the server accepts at most 500.                                                                                        |
| **Allow unlimited use**         | Type "spicy" (any letter case) to make the codes reusable after the first signup. Unlimited-use codes expire three months after creation. Single-use codes have no expiry date.                                     |
| **Tags**                        | Tags assigned to users who redeem these codes. Pick an existing tag or type a new one and press Enter. The server accepts up to 20 tags of up to 100 characters each.                                 |
| **Grant package**               | Optional. A package supplies the starting credits (and its storage, when it sets one), adds its own tags to the account and enforces its signup caps. Only an active, unexpired package can be linked.                               |
| **Starting Credits**            | Credits granted to an account that signs up with the code. Defaults to 25000; the server accepts 0 to 1,000,000. At 0 or left blank, the account gets the default signup grant instead. Disabled when a grant package is selected.                                                                                                |
| **Starting Storage (MB)**       | Storage limit for an account that signs up with the code. Defaults to 1000; the server accepts 0 to 100,000. At 0 or left blank, the account keeps the default storage limit. Disabled when the selected grant package sets storage.                                                                                     |

Click **Submit** to create the codes. Each code is 16 random hexadecimal characters in four hyphen-separated groups. New codes start with status `open` and appear in the Available tab. You see "Registration invite(s) created" on success, or "Failed to create registration invite" with the dialog still open.

## Invite Table Columns

| Column         | Description                                                                                                                                                                                                         |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Code**       | The invite code, with a copy button (tooltip **Copy code**, then **Copied!**). Tags, starting credits and starting storage show as chips under the code.                                                             |
| **Created by** | The account that created the code: the administrator for codes made here, or the inviting user of a referral or delegated invite. Shows `Unknown` when none is recorded.                                                                                                                                                                           |
| **Created**    | When the code was created. Newest first by default; click the header to switch between ascending and descending order.                                                                                                                       |
| **Status**     | `open`, `waiting`, `used`, or `expired` (an unlimited-use code past its expiry date). Unlimited-use codes show an infinity icon whose tooltip gives the expiry date.                                                 |
| **Used by**    | For single-use codes, the user who redeemed the code. For unlimited-use codes, a count (for example "3 use/s") that you click to list each user and when they used the code.                                        |

## Per-Row Actions

Each row has an actions menu:

| Action          | Description                                                 |
| --------------- | ----------------------------------------------------------- |
| **Set open**    | Sets the status to `open`                                   |
| **Set waiting** | Sets the status to `waiting`                                |
| **Set used**    | Sets the status to `used`                                   |
| **Delete code** | Permanently deletes the code. There is no confirmation step. |

Status changes show "Successfully updated registration invite(s)" or "Failed to update registration invite", and are recorded in the admin audit log. Deletions show "Registration invite(s) deleted" or "Failed to delete registration invite(s)".

## What the statuses do

- A code whose status is `open` or `waiting` can be used to sign up, unless it is past its expiry date. A code set to `used` cannot.
- Signing up with a single-use code sets it to `used` and records the user in **Used by**. A signup with an unlimited-use code adds to its use count and sets it to `open` unless it is `used`.
- Setting a redeemed single-use code back to `open` or `waiting` lets it be used for another signup.

## Multi-Select and Bulk Operations

Select codes with their checkboxes. The header checkbox selects every code on the current page. When codes are selected, a bulk action bar shows the selected count, **Select all N matching** to select every code in the tab, **Clear selection**, and these actions:

| Bulk Action              | Description                                    |
| ------------------------ | ---------------------------------------------- |
| **Set Multiple Open**    | Sets every selected code to `open`             |
| **Set Multiple Waiting** | Sets every selected code to `waiting`          |
| **Set Multiple Used**    | Sets every selected code to `used`             |
| **Delete Multiple**      | Permanently deletes every selected code        |

**Delete Multiple** opens a **Delete invites** dialog that shows how many codes are selected; nothing is deleted until you confirm.

## Reopening Package Codes

A code linked to a grant package that is `used`, or a single-use package code that was already redeemed, is closed. Setting such a code to `open` or `waiting` (one at a time or in bulk) opens a **Reopen closed package codes** dialog, which asks for a reason before **Reopen codes** applies the change. The reason is recorded in the admin audit log.

## Pagination

Below the table, the footer shows the range of rows shown (for example "1 to 25 of 38"), a **Rows per page** selector with 25, 50 or 100, and previous and next page buttons.

## Additional Controls

| Control     | Description                             |
| ----------- | --------------------------------------- |
| **Refresh** | Reloads the invite codes from the server |
| **Create**  | Opens the creation dialog                |

If the codes fail to load and none are already shown, the view shows "Could not load registration invites." with a **Try again** button.

## Related Articles

- [Waitlist](./waitlist.md)
- [Bulk Import](./bulk-import.md)
