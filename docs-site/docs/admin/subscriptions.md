---
title: Subscriptions
description: Review Stripe plans and admin comps for users and organizations, find subscriptions that differ from Stripe, and sync them.
sidebar_position: 10
last_reviewed: 2026-12-16
tags: [admin, subscriptions, billing]
---

# Subscriptions

The **Subscriptions** tab lists Stripe plans and admin comps for users and organizations, with totals, saved views, filters and a CSV export.

## Who can open it

Admins can open the tab. A delegated admin needs the `support:read` or `credits:adjust` permission. Syncing a subscription from Stripe needs `credits:adjust`.

## Totals

Four tiles at the top count the subscriptions that match the current filters:

| Tile | What it shows |
|------|---------------|
| **Paying** | Stripe subscriptions that are active or past due. |
| **MRR** | Monthly recurring revenue of active and past due Stripe subscriptions, before discounts. Comps, trials and other statuses are not counted. The total is in USD: subscriptions billed in another currency or with no billed amount are left out and counted underneath as "Not in total". A help icon gives the full definition. |
| **Past due** | Subscriptions that are past due, unpaid or incomplete, with the MRR at risk underneath. |
| **Canceling** | Subscriptions with a cancellation requested that are still running. It shows a dash while the **Cancellation** filter is set to **In the last 30 days**. |

On the **Paying** and **All** views with no search, the **Paying**, **MRR** and **Past due** tiles also show a 30-day daily trend line once the revenue snapshots cover at least two days; a delegated admin needs `analytics:read` to see it. If the totals cannot load, a warning appears with a **Retry totals** button.

## Views

Tabs above the table open built-in views. Each view clears the search and filters and applies its own. A first visit opens the **Paying** view, sorted by **Started**, newest first.

| View | What it lists |
|------|---------------|
| **Paying, no recorded usage (28d)** | Paying subscriptions with no recorded usage in the last 28 days. |
| **Canceling, recent usage (28d)** | Paying subscriptions with a scheduled cancellation that recorded successful usage in the last 28 days. |
| **Paying** | Stripe subscriptions that are active or past due. |
| **Past due** | Subscriptions that are past due, unpaid or incomplete. |
| **Mismatched** | Subscriptions that differ from Stripe. See [Mismatches with Stripe](#mismatches-with-stripe). |
| **Canceling** | Subscriptions with a cancellation scheduled. |
| **Comped** | Plans an admin granted without billing that have not ended. |
| **Churned (30 days)** | Canceled subscriptions whose cancellation was requested in the last 30 days. |
| **All** | Every subscription. |

A note above the table explains the usage figures: they cover the last 28 days, billed to the listed user or organization rather than its seats. New subscriptions, internal or test billing owners and incomplete history are left out of the usage views. The usage views do not load when there are more than 2,000 paying subscriptions.

## Search and filters

- **Search** matches part of a user's name, username or email or an organization's name, or an exact Stripe subscription or customer ID. If a search matches more than 500 users or organizations, a warning asks you to narrow it.
- **Status**, **Source** (Stripe or Comped) and **Plan** filters are always shown.
- **Filter** adds more: **Usage (28 days)**, **Owner** (users or organizations), **Interval** (monthly or yearly), **Renews or ends** (next 7 days, next 30 days or overdue) and **Cancellation** (scheduled, or in the last 30 days).
- **Clear filters** removes every filter.

Changing a filter returns the table to the first page.

## Table

| Column | What it shows |
|--------|---------------|
| **Customer** | The user or organization that owns the subscription. When the owner no longer exists, it shows **Deleted account** or **Deleted organization** with the owner ID. |
| **Plan** | The plan name and billing interval. A price that is not in the plan catalog shows **Unknown plan**. |
| **Status** | A status chip, plus **Comped** for an admin grant, and **Owner deleted** or **Owner blocked** when Stripe still bills a deleted, banned or suspended account. |
| **MRR (USD)** | The subscription's monthly amount. An amount in another currency is shown greyed out and is not in the MRR total. Comps never show an amount, and a price with no fixed amount shows **No amount**. |
| **Billed-owner usage (28 days)** | Recorded usage for the owner over the last 28 days. |
| **Seats** | For an organization, members used out of paid seats, highlighted when members exceed paid seats. |
| **Renews** | When the current period ends, or when the subscription ends or ended. |
| **Credits / cycle** | Credits per billing cycle, marked **custom** when an admin set a custom amount. |
| **Started** | When the subscription was created, with a **New** chip on Stripe subscriptions created since your last visit in this browser. |

You can sort by **Renews** and **Started**. The table shows 25, 50 or 100 rows per page.

The status chip shows one of **Active**, **Trial**, **Past due**, **Unpaid**, **Incomplete**, **Expired**, **Canceled** or **Paused**. An active or trialing subscription with a cancellation scheduled shows **Canceling** instead.

Select a row to open the subscription. The row menu has **Open subscription**, **Open customer** (when the owner still exists), **Copy Stripe subscription ID** (Stripe subscriptions only) and **Copy owner ID**.

## Export

**Export CSV** downloads the subscriptions that match the current search and filters. It is disabled when nothing matches, and you can run it up to 6 times a minute. The export stops at 10,000 rows; if it hits that cap, you are told to narrow the filters.

## Mismatches with Stripe

A check runs every day at 06:30 UTC. It compares the Stripe subscriptions that are not canceled with the platform's records and records each difference as an open finding. It only reads from Stripe and never changes anything there. It compares status, price, quantity, period end, the cancel flag, amount and an organization's seat count. When one customer has more than one live Stripe subscription for the same product or plan family, it flags every one but the oldest as a duplicate. A finding resolves on a later run once the two agree. If a run hits its time limit, the subscriptions it did not reach are left unchecked until the next run.

When findings are open, a banner shows how many subscriptions differ from Stripe. Select **Review mismatches** to open the **Mismatched** view. Dismissing the banner hides it while the page stays open, until the count changes.

The Mismatched view also lists Stripe subscriptions that have no record on the platform (up to 20), each with a link to open it in Stripe.

### Sync from Stripe

A subscription with an open finding shows a **Mismatch** chip on its detail page, or **Duplicate Stripe subscription** for a duplicate. Sync is available only for subscriptions billed through Stripe, not for comps. To sync:

1. Open the **More actions** menu and select **Sync from Stripe**.
2. Review the preview. It is read from Stripe at that moment and lists each value that will change, from the current value to Stripe's value. If nothing differs, it says "Already in sync with Stripe."
3. Choose a reason and confirm.

Sync copies Stripe's values onto the platform record and, for an organization whose Stripe subscription is active, trialing or past due, its seat count. Stripe is never changed. If Stripe no longer has the subscription, the record is marked canceled (a record that has already ended stays as it is). When a user's subscription ends this way, the user's plan storage allowance is released. If the record changed after you opened the dialog, the sync stops with "This subscription changed; reload and try again."

You cannot sync your own subscription, including while impersonating its owner. A delegated admin also cannot sync the subscription of an account with admin access or of an organization they belong to. Previews and syncs are limited to 10 a minute. Every sync is written to the admin log with the before and after values, and it resolves the subscription's open findings. If the admin log entry cannot be written, the sync is rolled back.

## Acquisition attribution

Individual and organization checkouts record the buyer's first and last campaign touches when the buyer consented to attribution. They are stored on the subscription record; the table does not show them.

## Related Articles

- [Credit Analytics](./credit-analytics.md)
- [Organizations](./organizations.md)
