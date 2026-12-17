---
title: Email Verification
description: Managing email verification status for users in the Bike4Mind admin panel
sidebar_position: 3
last_reviewed: 2026-12-16
tags: [admin, email, verification]
---

# Email Verification

The Email Verification tab allows administrators to monitor and manage the email verification status of user accounts. From this tab, you can view verification states, resend verification emails, manually verify or unverify users, and resend links for pending email changes.

## Overview

Open it from **People > Email verification** in the admin sidebar. The tab displays a table of users with their email verification details; system accounts are not listed. It supports search, status filtering and pagination. The page opens with the title **Email verification** and the number of matching users, with a help button and **Refresh** on the right. Verify and unverify open a dialog that asks for a reason; resending a link applies at once.

## Who can use it

- You can open the tab with the `support:read` or the `users:moderate` admin permission. A full administrator has every permission.
- The row actions need `users:moderate`. Without it, each row's actions button is disabled.
- Only a full administrator can verify, unverify or resend links for a user who has admin access. For anyone else the action fails with "Only full administrators can ... users with admin access".

## Search and Filtering

### Search

The search box (**Search by username, email or name**) finds users by username, email, or name. Search is debounced to reduce unnecessary API calls while typing.

### Status Filter

The **Status** filter chip, next to the search box, narrows the user list by verification status. While it is unset, all users are shown regardless of verification status. Its menu offers:

| Filter Value | Description |
|-------------|-------------|
| **Verified** | Shows only users whose email has been verified |
| **Unverified** | Shows unverified users who have no outstanding verification link |
| **Pending verification** | Shows unverified users who have an outstanding verification link, including one whose link has expired |

Rows are sorted by the last verification email sent, newest first, then by account creation date, newest first. The filter applies as soon as you pick a value; there is no Apply button. Click the x on the chip to clear it. Changing the search or the status returns the list to its first page.

## User Table

The table displays the following columns:

| Column | Description |
|--------|-------------|
| **User** | The user's login username, their display name below it, and the user ID as a short chip showing its first six and last four characters. Click the chip to copy the full ID. |
| **Email** | Current email address, shortened with an ellipsis when it is too long for the column. If a pending email change exists, the new email is shown below with an arrow indicator. Blank for an account created through an OAuth provider that did not assert a verified email - that account has no email on file and signs in through its provider |
| **Status** | Status chip indicating the current state (see Status Indicators below) |
| **Verified** | Date and time the email was verified, or a dash if not yet verified |
| **Last sent** | Date and time the last verification email was sent, or a dash |
| **Link expires** | Expiration date and time of the verification link, or **Expired** with the date once it has passed |

The last cell of each row holds a **...** button that opens the row's actions (see Actions below). On a narrow window the table keeps its columns and scrolls sideways inside its own frame instead of squeezing them.

## Status Indicators

The status column uses status chips to indicate the user's current verification state. The first matching row applies:

| Status | Color | Condition |
|--------|-------|-----------|
| **Changing email** | Indigo | User has a pending email change request, whether or not the current address is verified |
| **Verified** | Green | Email has been successfully verified |
| **Pending** | Amber | Verification email sent but not yet confirmed, link still valid |
| **Expired** | Red | Verification email was sent but the link has expired |
| **Not sent** | Gray | No verification email has been sent to this user |

## Actions

Open a row's menu (**...**) to see its actions. The available actions depend on the user's current state:

### For Unverified Users

| Action | Description |
|--------|-------------|
| **Verify email** | Manually mark the email as verified without the user clicking a verification link. It also applies the grants a user's own verification would, such as held signup credits and any signup grant for the email's domain |
| **Resend verification email** | Send a new verification link to the user's current email address. The new link is valid for 24 hours and replaces the previous one. It fails for an account with no email address |

### For Verified Users

| Action | Description |
|--------|-------------|
| **Unverify email** | Clear the verified status. No new verification email is sent, and credits or grants applied when the address was verified are not taken back |

### For Users with Pending Email Changes

While an email change is pending, this is the only action offered:

| Action | Description |
|--------|-------------|
| **Resend email change link** | Send a new link for the pending new email address. It keeps the original expiry, and the link in any earlier email stops working. If the change has already expired, it is cancelled instead and the error toast says so; the user then has to request the change again |

## Verify and Unverify Dialog

**Verify email** and **Unverify email** open a dialog before anything changes. The dialog displays:

- The action being performed (Verify email or Unverify email)
- The affected user's email and username
- For unverify, a note that the user will have to verify the address again
- A reason: pick a preset or write a note of at least 5 characters. The reason is recorded in the audit log. Verify offers Ownership confirmed by support and Internal testing; Unverify also offers Bounced or invalid address.
- Cancel and confirm buttons (the confirm button is red for unverify)

## Resending Links

**Resend verification email** and **Resend email change link** apply as soon as you pick them, with no confirmation step, and a toast confirms the send. While a send is in progress, the same item in that row's menu is disabled and reads **Sending verification email** or **Sending email change link**, so a second click cannot send twice. Each send is recorded in the audit log, without a reason.

## Pagination

The table has one pager, in its footer:

| Setting | Values |
|---------|--------|
| Rows per page | 25 (default), 50, 100 |
| Navigation | Previous and next arrow buttons |
| Range | Displayed as "1 to 25 of N", where N is the number of matching users (also shown beside the page title) |

While the next page loads, the current rows stay on screen.

## Refresh

The **Refresh** button in the page header reloads the verification data from the server. It is disabled while data is being fetched. If the list fails to load, a **Try again** button appears in place of the rows. When no account matches, the table reads "No accounts match these filters" with a **Clear filters** button, or "No accounts to show" with a **Refresh** button when no search or filter is set.

## Error Handling

When an action fails, the error message from the backend is displayed as a toast notification. The data is automatically refreshed after an error to reflect any backend state changes (such as an expired email change being automatically cancelled).

## Related Articles

- [Admin Dashboard Overview](./overview.md) - Overall admin panel navigation
- [User Management](./user-management.md) - Full user administration
