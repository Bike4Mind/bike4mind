---
title: Team administration preview
description: Preview Team members, monthly credit limits and usage before subscribing, with fictional read-only examples and current access rules.
sidebar_position: 8
last_reviewed: 2026-12-30
tags: [organizations, teams, collaboration]
---

# Team administration preview

You can review these examples without an account, a subscription or a payment method. From the app, open the account menu, choose **Teams**, then **Preview Team administration**, even when you have no Teams.

These read-only examples use fictional data. They illustrate the information in the Team views; they are not screenshots or a live Team. The example limits are choices for this sample, not plan allowances. Nothing on this page changes your account or creates a subscription.

## Members and monthly limits

Open a Team from the Teams page, then **Members**, to see members, pending invitations and credit usage. For example, a four-seat Team with two members and one pending invitation has one seat available.

**Monthly credit limit per member**

Each member can spend up to **10,000 credits per month** in this example. Members with their own limit use that limit instead. Usage resets on the first day of each month, in UTC.

| Member         | Role   | Status   | Credits this month |
| -------------- | ------ | -------- | ------------------ |
| Sample owner   | Owner  | Accepted | 2,400 / 10,000     |
| Sample member  | Member | Accepted | 1,200 / 5,000      |
| Sample invitee | Viewer | Pending  | -                  |

The sample member has a **5,000-credit individual limit**, overriding the **10,000-credit Team default**. A pending invite has no usage yet and holds a seat until accepted or cancelled. If the app shows **Not tracked**, there is no usage record for that member; it does not mean zero usage.

The owner, co-owners, Team managers and platform admins can use **Set limit** or **Change limit** on the default card, or **Set monthly limit** in a member's menu. With no effective limit, a member can spend from the shared pool without a monthly cap.

## Usage by member

The Team owner, co-owners, Team managers, billing managers and platform admins can open **Usage** and then its **Usage** subtab to review credits, with breakdowns including **By member** and **By model**.

For an example reporting window, the **By member** breakdown contains:

| Member        | Requests | Credits |
| ------------- | -------- | ------- |
| Sample owner  | 80       | 2,400   |
| Sample member | 40       | 1,200   |

These are illustrative values. The Usage reporting window and the Members tab's current calendar month can cover different dates, so their totals need not match. Only usage paid from this Team's credits belongs to its usage view; personal-account spending is separate.

The **Ledger** subtab shows credit transactions, and **Storage** shows the Team storage pool to people who can manage Team content (not billing managers).

## Which controls you can access

| Control                                      | Access                                                                                                |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Invite members or cancel pending invites     | Team owner, co-owners and Team managers on the Team's roster                                          |
| Set default or individual monthly limits     | Team owner, co-owners, Team managers and platform admins                                              |
| Remove members who hold no role              | Team owner, co-owners, Team managers and platform admins                                              |
| Remove a Team manager or billing manager     | Team owner, co-owners and platform admins                                                             |
| Remove a co-owner                            | Team owner and platform admins                                                                        |
| View the Usage tab                           | Team owner, co-owners, Team managers, billing managers and platform admins                            |
| Billing tab, seat changes and Billing Portal | Team owner, co-owners, billing managers and platform admins (a Team manager sees a read-only summary) |

Someone with a [custom role](./organizations-teams.md#custom-roles) can use the controls its permissions cover.

A Team manager is not a Bike4Mind platform admin. The **Admin** access level on an invite does not make someone a Team manager. See [Teams](./organizations-teams.md) for the full membership and billing workflow.

## Audit, export and security

The Team owner, co-owners and Team managers see an **Audit** tab. It lists Team activity, filters it by actor, event type and UTC date range, and exports a date range as CSV. Platform admins do not see this tab.

Only the Team owner, co-owners and people whose custom role includes **Export data** see **Export organization data** on the **Settings** tab. People who manage Team policies see a **Member MFA** card on the Members tab, with **Require MFA**. Your personal two-factor authentication and signed-in devices are on the **Security** tab of your profile, and **Download your data** is in your profile settings; see [Profile & Settings](./profile-settings.md).
