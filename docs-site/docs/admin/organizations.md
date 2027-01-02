---
title: Organizations
description: Find organizations and personal workspaces, open their profiles and members, and create, grant, top up or revoke organizations
sidebar_position: 11
last_reviewed: 2026-12-30
tags: [admin, organizations, teams]
---

# Organizations

The **Organizations** page, under **People** in the admin sidebar, lists every organization and personal workspace on the platform so you can find one, open its profile and members, and manage grants.

## Who can use this page

- Full administrators can open the page and use every action on it.
- A delegated admin with the `orgs:manage` permission can open the page, list organizations, view members and create a plain organization. Controls that need another permission are disabled, with a tooltip that names what is missing.
- Credit and grant actions (**Top up credits**, **Adjust seats**, **Convert to paid**, **Revoke grant** and the **Grant Free Org** option) need the `credits:adjust` permission. A delegated admin cannot use them on an organization they belong to or one whose owner has admin access, and cannot grant an organization to themselves or to an account with admin access.
- Changing [**Product access**](#product-access) needs a full administrator.
- The **Granted** chip and the grant-only actions appear only when you can read credit data (`support:read` or `credits:adjust`).

## Search and filters

The filter bar above the table has:

| Control                  | What it does                                                                                                                      |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| **Search organizations** | Matches organization names and descriptions, ignoring case. The list updates 300 ms after you stop typing. Press `/` to focus it. |
| **Type**                 | Shows only **Personal** workspaces or only **Organization** records. Clear the chip to show both.                                 |
| **Sort by**              | Sorts by **Name** (the default), **Created date** or **Updated date**.                                                            |
| **Direction**            | **Ascending** (the default) or **Descending**.                                                                                    |

You can also sort by clicking the **Name** column header. Your search, filters, sort and page size are saved in your browser, and the view is kept in the page URL so you can share or reload it.

If a search or type filter matches nothing, the table shows "No organizations match these filters" with a **Clear filters** button. With no search or type filter and no organizations, it shows "No organizations yet" with a **Create organization** button. If the list fails to load, it shows "Organizations could not be loaded." with a retry button.

## Organization table

| Column              | What it shows                                                                                                                                  |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| **Name**            | The organization name. A **Granted** chip marks an organization with an admin grant.                                                           |
| **Type**            | **Personal** or **Organization**.                                                                                                              |
| **Users**           | 1 for a personal workspace. For an organization, the owner plus every other member.                                                           |
| **Billing contact** | The billing contact, or `-` when none is set.                                                                                                  |
| **Credits**         | The organization's current credit balance, or 0 when none is recorded.                                                                         |

The table is paged. Choose 25, 50 or 100 rows under **Rows per page**, and use the previous and next page buttons. The footer shows which rows you are viewing out of the total.

## Row actions

Click a row to open its profile. Each row also has an actions menu:

| Action               | Shown for                                     | What it does                                                                                                              |
| -------------------- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| **Edit profile**     | Every row                                     | Opens the **Organization profile** dialog.                                                                                |
| **View members**     | Every row                                     | Opens the organization's members in a dialog.                                                                             |
| **Product access**   | Organizations (not personal)                  | Chooses the products every member gets. See [Product access](#product-access).                                            |
| **Top up credits**   | Every row                                     | Adds credits to the organization's balance (50,000 by default, at most 10,000,000 per top-up). The dialog previews the balance before and after. A top-up that would take the balance over the platform's balance cap is refused. |
| **View subscription** | Granted organizations                        | Opens the grant's subscription page.                                                                                      |
| **Adjust seats**     | Granted organizations                         | Changes the seat count. See [Adjust seats](#adjust-seats).                                                                |
| **Sync from Stripe** | Organizations without a grant (not personal) | Opens the **Subscriptions** page searched for this organization's billing customer ID (or the organization ID when it has none).                  |
| **Convert to paid**  | Granted organizations                         | Creates a Stripe checkout link for the organization's current seat count. See [Convert to paid](#convert-to-paid).        |
| **Revoke grant**     | Granted organizations                         | Marks the organization's active grant as canceled. Credits already granted stay on the balance, and members keep access until you remove them. [Product access](#product-access) stays on. |

Product access, Top up credits, Adjust seats, Convert to paid and Revoke grant each ask for a reason of 5 to 500 characters before they run, and each is recorded in the admin audit log.

### Organization profile

**Edit profile**, or clicking the row, opens the **Organization profile** dialog. The open organization is kept in the page URL as `orgId`, so reloading or sharing the link reopens it. If the organization no longer exists, you see "That organization could not be found." and the dialog closes. The list refreshes when you close the dialog.

### Product access

Check a product to give it to every member of the organization, or clear it to take it away. Members hold the product while they belong to the organization: people who join later get it, and people who leave or are removed lose it. This does not add a plan, seats or credits, and it works with or without a plan.

A note under a product says when it is already included in the organization's plan, or when it is not available in this deployment, in which case you can only remove it. Before you save, the dialog shows how many members the change affects. After a change, a toast offers to undo it. If someone else changed the organization's products while the dialog was open, nothing is saved and you are asked to reopen it.

Revoking a grant or converting it to paid does not change product access. A user's **Product access** panel shows **Organization** as the source of a product they hold this way.

### Adjust seats

The dialog shows the current seats, the member count (including the owner) and any pending invites. The new count must be between the minimum the dialog shows (members plus pending invites, capped at the maximum) and the platform's maximum team seats; remove members or revoke pending invites to go lower. After a change, a toast offers to undo it.

### Convert to paid

**Create checkout link** creates a Stripe checkout link, copies it to your clipboard and opens it in a new tab. If the clipboard is not available, a message tells you to copy the URL from the checkout tab. Nothing is charged until the customer pays.

The link is refused when the organization has fewer seats than the platform's minimum team seats (adjust seats up first) or already has a live Team subscription in Stripe.

## Create an organization

1. Select **Create organization** at the top of the page.
2. Enter the **Organization Name**.
3. Select **Create**.

If the name is empty, you see "Organization name cannot be empty". You become the owner and billing contact of the new organization, which starts with 0 credits; if your account has no active organization, the new one becomes it. A delegated admin creates a plain organization only; seats, a billing owner and personal workspaces are set by full administrators.

### Grant a free organization

In the **Create organization** dialog, check **Grant Free Org (no Stripe checkout)** to create an organization with no Stripe checkout. Then also fill in:

| Field               | Default |
| ------------------- | ------- |
| **Owner Email**     | -       |
| **Seats**           | 4       |
| **Initial Credits** | 200,000 |

Pick or enter a reason of 5 to 500 characters, then select **Grant Free Org**. The name, owner email and reason are required. The owner email must belong to an existing account; otherwise the grant fails with "No user with email ... Invite the user first, then grant the org." Seats can be at most the platform's maximum team seats, and initial credits at most 10,000,000.

## Credit approvals

**Grant Free Org** and **Top up credits** can be sent to **Approvals** instead of applying at once:

- when credit approvals are turned on and the amount, alone or added to your recent credit grants, is over the approval threshold;
- when the credits go to yourself (a top-up to an organization you belong to, or a free organization whose owner email is your account) and you do not hold the `credits:self_grant` permission, or while you are impersonating a user. Full administrators hold `credits:self_grant`. Such a request must be approved by an admin with the `credits:approve_self_grant` permission.

A grant with 0 initial credits always runs at once. Your recent credit grants are those within the approval expiry window. When a request is sent for approval, a message says it was submitted and another admin must approve it under **Approvals**.

## Related articles

- [Subscriptions](./subscriptions.md)
- [Credit Analytics](./credit-analytics.md)
- [Delegated permissions](./delegated-permissions.md)
