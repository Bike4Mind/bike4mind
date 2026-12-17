---
title: Credit Analytics
description: Review credit balances, adjust a user's credits, and see margins and credit usage on the admin Credits page
sidebar_position: 12
last_reviewed: 2026-12-16
tags: [admin, credits, analytics, billing]
---

# Credit Analytics

The **Credits** page (**Money > Credits** in the admin sidebar) shows balances, margins and credit usage across the platform.

Full admins can open it, and so can delegated admins with the `analytics:read` permission. Model prices are managed on the Models page; see [Models](./models.md#prices).

## Sub-tabs

The page has these sub-tabs. It opens on **User credits**.

| Sub-tab | What it shows |
|---------|---------------|
| **Economy** | Credit movement and source coverage, separate from money and pricing |
| **User credits** | Users' balances, with credit adjustment. See [User credits](#user-credits) |
| **Margins** | Credits charged versus provider cost. See [Margins](#margins) |
| **Org usage** | One organization's usage: pick an organization to see its spend by project, member, model and feature, and its API-token usage |
| **API usage** | Usage across every owner on the platform, with API-key consumers and endpoint traffic |
| **Side apps** | Spend, traffic and refusals for apps connected through OAuth, split by who paid |
| **ElevenLabs** | Estimated ElevenLabs plan credits and agent minutes used in a billing cycle on the platform key, by product, model, user and day |
| **Ledger** | An organization's credit ledger: spend billed to its credit pool, newest first |
| **Adjustments** | Points to the Audit Log, where admin credit changes are recorded; **Open credit changes in the Audit Log** opens it |

## User credits

The **User credits** sub-tab lists users with their balances. The list needs full admin access: for a delegated admin it is empty and says "The user list needs full admin access".

### Search and sorting

| Control | Description |
|---------|-------------|
| **Search users by name or email** | Filters the list by name or email address |
| **Credits** | Sorts by balance: **Highest first** (default) or **Lowest first** |
| **Refresh users** | Reloads the list from the server. Hidden for a delegated admin |

### User table

| Column | Description |
|--------|-------------|
| **User** | The user's name and email address |
| **Credits** | The user's current credit balance |
| **Last login** | The date of the user's most recent recorded login, or of their last activity if no login is recorded, or "Never" |
| **Status** | **Online**, **Active** (activity in the last 30 days) or **Inactive**, plus "Admin" for admin users |
| **Created** | The date the account was created |
| **Actions** | **View** opens the user's admin profile; **Adjust credits** opens the adjustment dialog |

Below the table, the footer shows "X to Y of Z", a **Rows per page** selector (25, 50 or 100; default 25) and previous and next page buttons.

### Adjust credits

The **Adjust credits** dialog shows the user and their current balance, then:

- **Set to**, **Add** or **Subtract** - the kind of change. **Set to** is selected first, with an amount of 0, so confirming without changing the amount sets the balance to 0.
- **New balance**, **Credits to add** or **Credits to remove** - a whole number of credits, from 0 to 1,000,000,000. **Subtract** stops at 0: removing more than the balance leaves the balance at 0.
- A preview of the balance before and after, and the change.
- The user's recent credit grants.
- A reason: pick a preset (**Goodwill credit**, **Refund**, **Support request**, **Abuse / automated signups**) or write at least 5 characters. The reason is required.

The confirm button reads **Set balance to N**. It is disabled when the amount is not valid or would not change the balance. A large grant can ask you to type a confirmation phrase, be sent for approval (the button reads **Submit for approval**), or be refused; the dialog explains which and may offer to grant part of it now.

After a change is applied, a message shows the new balance with an **Undo** option. Undo applies the opposite change rather than restoring the old balance, so credits spent in between are not refunded. Credit changes are recorded in the Audit Log.

## Margins

The **Margins (last 30 days)** section reports credits charged versus provider cost (COGS). The header shows a chip with the current target (credits charged per $1 of provider cost) and a refresh button. You can filter by provider and search by user. The data comes from usage events.

| View | Description |
|------|-------------|
| **By model by day** | Daily requests, provider cost, credits and margin per model, over the last 30 days |
| **By user (worst margin first)** | Per-user requests, cost, credits and margin over the last 30 days, lowest credits per dollar first |
| **Monthly COGS by provider** | Month-by-month provider cost and token totals for the last 12 UTC months, with invoice reconciliation (below) |
| **Settlement basis (last 30 days)** | How usage was priced: provider-reported token counts versus the local estimate fallback, with average token deltas (provider minus local) |
| **Cost by funding source (last 30 days)** | Provider cost split by what funded the credits (granted, purchased, subscription, unknown), grouped by the week each spender signed up, with platform operations and unattributed cost shown separately |

Margin chips show credits per dollar and are colored against the target: green within 2% of it, yellow between break-even and 20% above target (typically usage charged under older pricing), and red below break-even or more than 20% above target.

### Invoice reconciliation

In **Monthly COGS by provider**, select **Enter** on a closed month's row to record the provider's invoice. The current month cannot be entered while it is still accruing. The dialog asks for **Invoice total (USD)** and a **Note (invoice id and billing period)**; both are required. Entering an invoice needs the `settings:manage` permission.

The table then shows the delta between the invoice and the recorded cost, and a status chip:

| Chip | Meaning |
|------|---------|
| **match** | Delta under 2% of the invoice |
| **review** | Delta from 2% to 10% |
| **gap** | Delta over 10% |
| **no invoice** | Nothing entered yet |

Entries are append-only: a correction is a new entry, and the newest one counts. Select a status chip to enter a correction. The recorded cost includes all usage events for that provider and month, whoever was billed.

## Best practices

- Sort by **Credits: Lowest first** to find users who are running low on credits.
- Pick the reason that fits each credit adjustment and add a note where it helps; the reason is kept in the Audit Log.

## Related Articles

- [Subscriptions](./subscriptions.md)
- [Organizations](./organizations.md)
