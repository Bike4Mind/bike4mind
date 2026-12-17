---
title: Waitlist
description: Manage people on the waitlist and generate personalized invite codes with custom resource allocations
sidebar_position: 8
last_reviewed: 2026-12-16
tags: [admin, waitlist]
---

# Waitlist

The Waitlist section of the Invite Center lists people who asked for access, and lets you generate a personalized invite code with a credit and storage allocation and email it to them.

## Opening the waitlist

Open **People > Invite Center** in the admin sidebar. The Invite Center opens on its **Waitlist** section; the other sections are **Invites**, **Packages**, **Inviters**, **Partner signups**, **Schedule**, **Pending** and **Rewards**.

Only full administrators see the Waitlist section. A delegated administrator sees only the **Pending** section with `credits:adjust` and only the **Partner signups** section with `identity:manage`; a delegate with both sees those two sections. See [Delegated Admin Permissions](./delegated-permissions.md).

## Waiting Notification

When people on the waitlist are waiting for an invite, a dismissible warning banner appears at the top of the section with the count (for example "There are 5 people on the waitlist waiting for an invite."). A person counts as waiting until an invite is generated for them. The close button hides the banner until you reload the page; the dismissal is kept in memory only.

## Search and Refresh

| Control | Description |
|---------|-------------|
| **Search the waitlist** | Filters the waitlist by first name, last name or email (each matched separately, case-insensitive). Search is debounced, and a new search returns to page 1. |
| **Refresh** | Reloads the waitlist from the server. |

## Waitlist Table

Entries are listed newest first, with these columns:

| Column | Description |
|--------|-------------|
| **Name** | The person's first and last name. |
| **Email** | The person's email address. |
| **Date** | The date the person joined the waitlist. |
| **Source** | Where the request came from (labels listed below the table). |
| **Network** | The country and network recorded when the person signed up, or a dash when none is recorded. |
| **Status** | A chip showing "Waiting" or "Invite sent". |

The Source labels are:

<!-- docs-guard-ignore-next-line -->
"Waitlist page", "Blocked sign-in", "Blocked sign-up", "Blocked Google/GitHub" and "Coming soon page" (product UI labels).

When the waitlist is empty, the table shows "The waitlist is empty". When a search matches no one, it shows "No one on the waitlist matches your search" with a **Clear search** button. If the list cannot load, it shows "The waitlist could not be loaded." with a **Try again** button.

## Actions

Each row has a "..." menu with two actions:

| Action | Description |
|--------|-------------|
| **Generate invite** | Opens a dialog to create a personalized invite code for the person. Disabled once an invite has been generated for them. |
| **Remove from waitlist** | Asks "Remove this person from the waitlist?" in a browser confirmation, then removes the entry. |

Removing an entry marks it as deleted so it no longer appears in the list or the waiting count. It does not revoke an invite code already generated for the person. If the removal fails, the row stays in the list and no error message is shown.

## Generate Invite Dialog

The "Generate invite code" dialog names the person and their email. It requires a reason: pick a preset ("Approved from the waitlist queue", "Pilot or partner access", "Sales-approved trial" or "Internal testing") and optionally add a note, or write a reason of at least 5 characters. The dialog states the reason is "Not stored yet: the audit entry for this action has no reason field."

| Field | Default | Description |
|-------|---------|-------------|
| **Grant package** | None | Optional. Only active, unexpired packages are listed. A package supplies the credits and storage, and its own signup caps apply. |
| **Starting credits** | 500 | Credits for the new account. The input steps by 100. Disabled when a package is chosen. |
| **Starting storage** | 1000 MB | Storage for the new account. The input steps by 100 MB. Disabled when the chosen package sets storage. |
| **Email message (optional)** | Blank | A custom email body. If left blank, a default welcome message is used that includes the credit and storage amounts. |

Click **Generate and send invite** to create the invite code, mark the person as "Invite sent", and send an email with the message, the code and a registration link. The credits and storage are recorded on the waitlist entry and applied when the person registers with that code; without a package, 0 credits means the default signup credits apply instead, and 0 MB means the default 1000 MB. The invite code is for one use and has no expiry date. On success, the dialog closes and a confirmation toast appears.

The server refuses to generate an invite when one was already generated for the person ("Invite code already generated for this subscriber") or when an invite code already exists for that email address ("An invite code already exists for this email address"). With a package, it also refuses a package that is missing, inactive or expired. The error shows in the dialog. If the invite code is generated but the email fails to send, the dialog stays open and shows the code so you can copy it and share it another way.

Generating an invite and removing an entry each record an entry in the admin audit log. The invite entry names the email and the allocation, not the code.

## Pagination

The table shows 25 entries per page by default. The footer shows the range (for example "1 to 25 of 120"), a **Rows per page** select (25, 50 or 100) and Previous and Next buttons. Changing the page size returns to page 1.

## Best Practices

- Check the waiting notification banner regularly so new requests get a timely response.
- Use a grant package or adjust the starting credits and storage to match the person's use case.
- Use the custom email message field for personalized onboarding.
- After generating an invite, confirm the person's status changes to "Invite sent".

## Related Articles

- [Invite Codes](./invite-codes.md)
- [Bulk Import](./bulk-import.md)
