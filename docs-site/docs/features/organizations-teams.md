---
title: 'Teams'
description: 'How Teams work in Bike4Mind: creating a team, what it costs, how many people and credits it includes, who pays for usage, and how to manage members and roles'
sidebar_position: 7
last_reviewed: 2026-12-30
tags: [organizations, teams, collaboration]
---

# Teams

A Team is a shared workspace for a group of people. Everyone on a Team draws from one shared pool of credits, and the Team owner manages the subscription, the seats and the members.

Before subscribing, [preview Team administration](./team-admin-preview.md) with fictional members, monthly limits and usage examples. You do not need an account or a paid Team to read the preview.

## Open the Teams page

Open the account menu in the sidebar and choose **Teams**. The page lists every Team you belong to. Each card shows the Team name, whether it is a personal or shared team, the number of seats, the number of members (pending invitations included), the credits, the billing contact (shown to the owner, billing managers and platform admins, if one is set), and the subscription status (Active Subscription, No Subscription or Payment Issue). Use **Open** on a card to open a Team, or the search box to filter the list by name or description.

## Create a Team

1. On the Teams page, click **Create Team**.
2. In the **Create New Team** dialog, type a **Team Name**.
3. Under **People on the plan**, type a number or use the minus and plus buttons to pick how many people the plan covers. It starts at the minimum, which is 4 by default. One flat price covers that many people, so a smaller team leaves it as it is and pays the same. Raise it only to make room for more people. The note under the picker states the range, which Bike4Mind sets and can change. If you type a number outside the range, the field shows a "Must be between" error and **Create Team** stays disabled until you fix it. A decimal such as 7.4 is rounded to the nearest whole number. If you need a PO, invoice or other custom billing, use the **Contact us** link in the dialog, which opens the Bike4Mind support page in a new tab.
4. Read the **Total Price** line, which shows the monthly total for the number you picked.
5. Click **Create Team**. You are sent to a secure checkout to pay for the subscription.

If the dialog says that Team pricing is unavailable, the price could not be loaded. Nothing is charged; try again later.

### What the plan includes

- **Price:** the price per seat is loaded live from the payment provider, so it is not written here. The dialog shows the monthly total for your chosen number of seats, and the Billing tab shows the price per seat per month.
- **People included:** the flat price covers up to the minimum number of seats (4 by default), and you don't have to fill them: a smaller team pays the same. Each seat is room for one person, and the owner counts as one. A Team of 4 seats has the owner plus up to 3 other people; add seats to make room for more.
- **Credit pool:** each seat adds a set amount of credits to the Team's shared pool each billing cycle. The standard amount is 50,000 credits per seat, but it is a Bike4Mind setting and can change. The Team's card on the Teams page shows the credits currently in the pool.
- **Who pays for the plan:** the Team owner, through the subscription.

## Who pays for usage

Usage is charged to whichever account you have selected in the account menu, not to the person who owns the notebook or project.

- With a Team selected, your messages are paid from that Team's credits.
- With your personal account selected, your messages are paid from your own balance.
- In a notebook or project that someone else owns, the credit balance chip beside the message box shows an info mark, and its tooltip states which one applies, for example "Paid from your balance, not the owner's" or "Paid from (Team name) credits, not the owner's". The chip appears only when credits are enforced.

## Add and manage members

Open a Team with **Open** on its card. The tabs on the left are grouped: **Team** (Overview, Members, Roles, Library, Groups), **Insights** (Usage, Analysis), **Integrations**, and **Admin** (Domains, Spaces, Billing, API keys, Audit, Settings). Everyone sees Overview, Members and Library; the other tabs appear only for people with the right access (see [Roles](#roles)), and **Spaces** appears only where Spaces is enabled. The **Roles** tab is for the owner, co-owners, platform admins and anyone whose custom role includes **Manage roles**. The **Integrations** tab holds the Slack, GitHub, Webhooks and Connectors sections, and each section appears only for people who may manage it. The Usage tab, which shows the Team's credit usage, is for the owner, co-owners, Team managers, billing managers and platform admins. The **Settings** tab, where the Team name, description and system prompt are edited, is for the owner, co-owners, Team managers and platform admins; only the owner, co-owners and platform admins see the billing contact there. The **Billing** tab is visible to the owner, co-owners, billing managers and platform admins; a Team manager sees a locked entry with a read-only summary of credits and seats. A co-owner, Team manager or billing manager finds the Team in the Teams list marked with a badge that names their role, and so does someone with a custom role.

Wherever this page says what the owner can do, a co-owner can do the same, except transferring ownership, deleting the Team and changing or removing another co-owner.

On the **Members** tab:

- The **Seats** card shows how many seats are in use, for example "3 of 10 seats used". Pending invites hold a seat until they are accepted or cancelled.
- The Team owner, Team managers and platform admins see each member's email address. Other members see names only.
- Wherever this list names Team managers, a custom role with **Manage members** can do the same with members who hold no role.
- The Team owner and Team managers who are on the Team's roster can invite people and cancel pending invites. The Team owner, Team managers and platform admins can remove members. Only the owner, co-owners and platform admins can remove a Team manager or a billing manager, and only the owner and platform admins can remove a co-owner. Click **Add Member**, type at least 3 characters, select a person and add them. The search finds people you already share a Team or project with by name, or anyone by their full email address. Pick an access level in the **Role** menu first: **Viewer** (the default), **Editor**, or **Admin** (only the owner, co-owners and platform admins can offer Admin). They receive an invite and appear in the **Pending invitations** table until they accept; **Bulk invite** sends many invites at once.
- If every seat is taken, **Add Member** is disabled. People who can open the Billing tab see "All seats are in use." with an **Add seats** link to it; others see "All seats are in use. Ask the team owner to add seats."
- Use the three-dot menu on a member's row to choose **Set monthly limit** or **Remove member**. On your own row the menu offers **Leave team** (the owner cannot leave), and **Step down to Member** if you hold a role. Each option appears only to people who are allowed to use it.
- In the **Pending invitations** table, people who can invite see **Resend** and **Cancel** on each row. **Resend** is not offered on an invite with the **Admin** access level unless you are the owner, a co-owner or a platform admin. **Cancel** asks you to confirm with a **Cancel invitation** dialog. A row whose email address is shown masked (one someone else typed) shows "Only the inviter can manage this one" instead.
- **Remove member** opens a removal step that lists what the member owns in the Team: files and artifacts saved to the Team, plus projects, notebooks and agents shared into the Team's groups. A notebook or agent inside a shared project is listed only if it is shared into a group itself. By default that content stays with the departing member, so nothing moves unless you choose otherwise. Pick **Transfer to another member** and choose a current member to make them the owner of that content instead. A transferred project is renamed with a "(transferred)" suffix ("(transferred 2)" and so on if that name is taken). Either way, the member's API keys billed to the Team are revoked and their access ends. Pages the member published to the Team go to the member you transfer to, or to the Team owner if you keep the content with the member. When a member leaves the Team, their Team pages go to the Team owner. Embed keys the member created for the Team's agents are not revoked, so an embedded chat widget keeps working. Team storage usage does not change. A removed member cannot rejoin on their own through a verified domain, a partner signup or a share link, and their pending invites to the Team are cancelled. To let them back in, add them again or send them a named invite. A member who leaves on their own can rejoin as before.
- The Team owner, Team managers and platform admins can cap monthly credit spending. The **Monthly credit limit per member** card sets a default (**Set limit** or **Change limit**), and **Set monthly limit** in a member's menu sets a limit for one person. With no limit, members can spend from the pool without a monthly cap.

## Custom connector policy

If you are the Team owner, a current Team manager or a platform admin, open **Integrations > Connectors** on the Team's page to manage custom MCP connectors for the Team's members.

- Turn **Custom connectors** off to block members' custom connector tools. Policy changes can take up to five minutes to reach every server handling requests. Members can still remove their connections.
- Choose catalog connectors only, allowed hosts only, or any host. Blocked hosts apply in every mode. Enter host patterns one per line; `*.example.com` matches subdomains but does not match `example.com` itself.
- Choose whether every tool call needs approval, whether tools without a read-only annotation are allowed, whether servers without sign-in are allowed, and the connection limit per member.
- As soon as you change something, a bar at the bottom of the page shows how many changes are unsaved. Click **Save (Cmd+S)** (or press Cmd+S / Ctrl+S) to apply them, or **Discard** to drop them. Leaving the tab with unsaved changes asks you first. **Use platform default** removes the Team's override and loads the deployment's default policy.

**Member connections** lists connections created under this Team by its current members, with their status under this Team's policy. Members manage their own connections. Connections saved without this Team's association do not appear here. The Team's policy still applies to its members.

### Troubleshooting connectors

If you do not see **Connectors**, ask the Team owner to check your management access. The **Admin** access level on an invite does not make you a Team manager.

If the deployment has custom connectors turned off, the page shows a notice; saving a Team policy cannot turn them on. If the saved policy is invalid, save a valid replacement or use **Use platform default**. If a policy or member-connections request fails, use **Retry** instead of treating the missing data as an empty list. A member who belongs to several Teams is subject to every Team's connector policy, so another Team's restrictions can also block a connection.

## Models and tools

The Team owner, current Team managers and platform admins can open **Settings > Models and tools** on the Team's page to restrict the AI providers, models and listed built-in tools used in the Team's context. Custom connector tools have their own policy under **Connectors**. Requests outside an organization context and platform-selected system models are exempt from the Team's model policy.

- Turn on **Restrict providers** or **Restrict models** and select at least one entry. When both restrictions are on, a model must satisfy both. A provider restriction also refuses a model whose provider cannot be determined.
- A selected retired model ID also allows its configured successor, provided the successor meets the provider restriction. A selected ID that is no longer in the catalog stays in the list labeled "(not in current catalog)", and a selected model outside the chosen providers stays labeled "(outside selected providers)", so you can remove it.
- Turn on **Restrict tools** to choose from the listed tools. Leaving every tool unchecked turns off all tools; turning the restriction off leaves them unrestricted.
- Click **Save** to apply the policy, or **Reset to unrestricted** to remove the Team's restrictions.

### Troubleshooting model policy

If **Models and tools** is missing, ask the owner to check your Team management access.

Unrecognized saved provider or tool entries are shown labeled "(unrecognized; remove to save)", and you cannot save until you remove them. If the saved policy could not be read, the page says "The saved policy could not be read, so every model is blocked for this organization" until you save a valid policy or reset it.

## Data retention

Open the Team from the Teams page, then **Overview > Data retention**, to see the active periods for **Chat history**, **Uploaded files** and **Generated media**. Each starts at **Keep forever**.

If you own or manage the Team (and it is not a personal team), enter a whole number of days (1 to 36500) for each category you want cleaned up. Leave a field empty to keep that category forever. Shortening a period first shows **Estimate deletions**. Read the estimated message, uploaded-file and generated-file/object counts, then choose **Confirm shorter retention** to enable automatic cleanup. An estimate expires after ten minutes; changing a field requires a new estimate. Large estimates either finish counting all eligible records or ask you to retry; an unfinished estimate cannot confirm a shorter period.

Cleanup runs hourly in bounded batches, so a backlog can take multiple runs. Chat age is measured per message, independently of the file and generated-media periods. File age is measured from the file's creation date. Only explicitly Team-owned content qualifies: the section states that personal and older unbound chats are excluded. Shared generated media stays while another live copy references it. Content under a legal hold is skipped.

Estimates are counts of eligible records. The counts can change before cleanup, and confirming enables automatic deletion that cannot be undone. Each deletion is recorded in the Team audit trail.

## Roles

Each member shows a role label on the Members tab.

- **Owner:** holds the Team's subscription; ownership moves only through the ownership transfer. The owner can do everything below.
- **Co-owner:** can do everything the owner can, including billing, integrations and data export, except transfer ownership, delete the Team, or change or remove another co-owner. A Team can have any number of co-owners. Being a co-owner does not by itself let someone publish officially for the Team; a co-owner can add publishers, including themselves.
- **Manager:** manages members, groups, member credit limits, connectors, Team API keys and Team data lake sources, sees the Team audit trail and the Usage tab, and edits the Settings tab. Managers get only a read-only summary on the Billing tab and do not manage the Team's Slack, GitHub and webhook integrations.
- **Billing manager:** manages the subscription, seats and payment on the Billing tab, and sees the Usage tab.
- **Member:** uses the Team's shared resources.
- **Custom roles:** roles your Team defines itself, with the permissions you pick (see [Custom roles](#custom-roles)).

Each person holds one role in a Team.

### Changing a member's role

Open the **Members** tab and use the **Role** menu on a member's row to choose **Co-owner**, **Manager**, **Billing manager**, **Member** or one of the Team's custom roles. Giving someone a new role replaces the one they had. The menu shows only the changes you are allowed to make:

- The owner and platform admins can give any member any of these roles.
- A co-owner can also give any of these roles, but cannot change another co-owner.
- A Team manager can make a member a Manager. A Team manager cannot change another manager or a billing manager, and cannot give the Billing manager role.
- Anyone who may give out roles can give a custom role only if they hold every permission in it themselves, and cannot change or remove someone whose role has a permission they lack.
- Billing managers and members do not see the menu.

### Custom roles

When none of the built-in roles fits, make your own. Open the **Roles** tab to see every role, what it can do and how many people hold it. Built-in roles cannot be changed, but you can **View** or **Duplicate** a Co-owner, Manager or Billing manager from the row's menu.

To make a role:

1. On the **Roles** tab, choose **Create role**.
2. Under **Start from**, pick **Blank** or a built-in role to copy its permissions.
3. Enter a **Name** and, if you like, a description.
4. Tick the permissions the role should have. At least one is needed. A permission you do not have yourself cannot be ticked.
5. Choose **Create role**, then give the role to people from the **Members** tab.

The permissions are:

| Permission          | Allows                                                               |
| ------------------- | -------------------------------------------------------------------- |
| Manage members      | Invite and remove members, and manage groups, domains and spaces     |
| Manage roles        | Choose who holds each role and who can publish officially            |
| Manage billing      | Change seats, pay invoices and open the billing portal               |
| Manage policies     | Set credit limits, two-factor rules, model access and data retention |
| Manage integrations | Connect Slack, GitHub and webhooks                                   |
| Manage API keys     | Create, rotate and revoke Team API keys                              |
| Manage content      | Manage Team data lakes, skills, work items and feedback              |
| View usage          | See the Team's credit spending                                       |
| View audit log      | Read and export the Team's audit log                                 |
| Export data         | Download a copy of the Team's data                                   |

Good to know:

- **Edit** changes a role for everyone who holds it right away. When you change the permissions of a role someone holds, you first see what is added and removed.
- A role that someone holds cannot be deleted. Give those people another role first.
- A copy does not follow the role it came from; later changes to one do not reach the other.
- A Team can have up to 20 custom roles. You cannot invite someone straight into one; give it to them once they have joined.
- Everyone on the Team can see the names of its roles. Only people who manage members or roles can see what a role allows and who holds it.
- Personal teams have no roles.

### Step down to Member

If you are a co-owner, manager or billing manager, or hold a custom role, you can give up your role and stay on the Team. On the **Members** tab, open the three-dot menu on your own row, choose **Step down to Member** and confirm with **Step down**. Your access changes right away, and only the owner or someone who manages roles can give the role back. The owner cannot step down; transfer ownership first.

Each role change is recorded in the Team's audit trail. Ownership is not a role you can pick here; the owner hands it over to a co-owner or manager with the ownership transfer on the Settings tab.

### Access levels

- **Viewer**, **Editor** and **Admin:** the access level an invite carries, shown in the **Role** column of **Pending invitations**. Viewer is the default. These labels do not decide who manages the roster: the Team owner, co-owners, Team managers, custom roles with **Manage members** and platform admins do.

## Billing tab (owner, co-owners, billing managers and platform admins)

The Billing tab shows:

- Plan status: **Team Plan** with Active, Canceled or Payment issue, and the renewal or end date (during a payment issue it asks you to update your payment method instead of showing a date).
- **Subscribe Now** if the Team has no subscription yet.
- **Team Seats Usage**, for example "5 / 10 seats used", with the number of seats still available.
- **Manage Seats** to change the number of seats. The dialog is called **Update Team Seats**; type the number of seats or use the minus and plus buttons, and it shows the price per seat per month and the new total. You cannot go below the number of people already on the Team (the owner counts) or below the minimum Team size (the lowest number the dialog accepts is the larger of the two, and typing a number outside the range shows an error). People you have invited who have not yet accepted also count toward the minimum when you save: the dialog does not include them in its limit, so if you enter fewer seats than your members plus pending invites, the update is rejected with a message naming the minimum, and you can cancel invites or enter a higher number. When you add seats, the prorated charge is invoiced right away; when you remove seats, the current period is not refunded. While the Team has a payment issue, Manage Seats is hidden until the payment is fixed.
- **Billing Portal** to update your payment method.
- **Billing History**, the list of the Team's invoices.

If a payment fails, the Team shows **Payment Issue** and the Billing Portal is where you update your card. The Team owner, co-owners, billing managers and platform admins also see **Pay now**, which charges the open invoice right away. If the charge is declined, the reason appears under the button.

## Related Features

- [Projects](./projects.md) - Team project collaboration
- [Profile & Settings](./profile-settings.md) - Account and security settings
- [Notebooks](./notebooks.md) - Shared team conversations
- [Knowledge Management](./knowledge-management.md) - Team knowledge bases
