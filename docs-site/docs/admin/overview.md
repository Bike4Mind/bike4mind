---
title: Admin Dashboard Overview
description: Who can open the Bike4Mind admin console, and how its environment banner, sidebar, command palette and dashboard work
sidebar_position: 1
last_reviewed: 2026-12-16
tags: [admin, dashboard, navigation]
---

# Admin Dashboard Overview

The admin console at `/admin` is where administrators manage users, organizations, money, safety, AI and platform settings.

## Who can open the console

- Full administrators can open every page.
- A delegated admin can open the console when their permissions open at least one page, and the sidebar shows only those pages. See [Delegated permissions](./delegated-permissions.md).
- Anyone else who opens `/admin` is sent to `/new`. If you are not signed in, you are sent to the login page first.

The account card in the sidebar shows your role as **Admin** or **Delegated admin**. If you open a detail page that belongs to a page you cannot open, you see a missing-permission message instead of its content.

## Layout

| Area                   | Description                                                                                                       |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------- |
| **Environment banner** | A colored strip at the top that names the environment you are working in.                                         |
| **Sidebar**            | The page list, grouped in sections, with a page filter. On desktop you can fold it to an icon rail.               |
| **Content area**       | The page you selected.                                                                                            |

On a narrow screen the sidebar is hidden: select **Open admin menu** to open it as a drawer.

## Environment banner

The banner sits at the top of every admin page and names the environment from the page's host name:

| Banner text                | Color     | Host name                                                       |
| -------------------------- | --------- | --------------------------------------------------------------- |
| **Local Development**      | Green     | `localhost`                                                     |
| **Staging Environment**    | Blue      | Contains `staging`                                              |
| **Preview Environment**    | Purple    | Contains `.preview.`                                            |
| **Production Environment** | Red       | `app.` followed by the deployment's own domain                  |
| **Unknown Environment**    | Olive     | Any other host name                                             |

The sidebar also shows a short environment chip (**Local**, **Staging**, **Preview** or **Unknown**); production has none.

On the right of the banner, the help button opens the Help Center, and the close button (**Leave admin**) takes you to the app's home page.

## Sidebar

The sidebar groups pages into these sections:

| Section              | Pages                                                                                                                                                                                                                       |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Overview**         | Dashboard, Analytics, System health, Event metrics, Help analytics                                                                                                                                                          |
| **People**           | Users, Organizations, Spaces, Invite Center, Email marketing, Team, Roles, Feedback, Email verification, Signup domain holds, Risk review, Detections, Disputes                                                              |
| **Money**            | Revenue & payments, Credits, Spend explorer, Spend monitor, Subscriptions, Pricing                                                                                                                                          |
| **Trust and safety** | Security, Moderation review, Text moderation review, Audit log, Access review, Approvals, Identity providers, OAuth clients, API key scopes, Legacy API keys, System secrets, Published pages                               |
| **AI**               | AI operations, Models, Agents, System prompts, Tools, Gears, Model metrics, Preference arena, Retrieval, Context inspector, Stuck executions, Embed keys, Rapid reply, Voice                                                 |
| **Platform**         | SRE agent, Status page, Integrations, Dead letters, Rate limits, Slack workspaces, GitHub connection, Webhook audit logs, Slack metrics, Integration demand, PR digest                                                        |
| **Settings**         | General, Modals, What's new, Tutorials, Release notes, Docs, API reference, API cookbook, Architecture, Dependencies, World time                                                                                             |

A **Pinned** group appears above **Overview** when you have pinned pages on the dashboard, and pages added by installed extensions are listed in their section for full administrators.

- **Filter pages** narrows the list to pages whose name, alternative name or section name contains what you type.
- A section with more than seven pages shows its first five and a **More** row; **Less** folds it again. The page you are on and any page with work waiting stay visible.
- Some pages show a count of items waiting for you. A delegated admin sees these counts only with the `support:read` permission, and only for queues their permissions cover.
- For full administrators, **Subscriptions** shows a dot when a new paid subscription has started since you last opened that page in this browser.
- Whether the sidebar is folded, and which sections you opened past **More**, are saved in your browser.

## Opening pages

The console opens on **Dashboard**. Selecting a page puts it in the URL as `?tab=`, so `/admin?tab=dashboard` links straight to the dashboard and a link with another tab opens that page. If you cannot open the page you land on, the console switches to **Users**, or to the first sidebar page you can open. A page loads only when you open it.

## Dashboard

The **Admin dashboard** page summarizes what needs a person today, and how Bike4Mind is used, what it costs and what it earns. Use **Time range** at the top to choose **7 days** (the default) or **28 days**. It includes:

- **Needs attention**, the queues with work waiting, each linked to the page that works it.
- **Jump back in**, your pinned pages, then your most visited pages, then dashboards added by installed extensions. Pin or unpin a page here, up to 8. Your visits and pins are kept per admin in this browser.
- **Pulse**, which compares the selected range with the one before it. Usage counts external accounts only; cost and credits cover every account, including internal accounts and platform jobs.
- **LLM cost per day**, the provider cost of LLM calls.
- **Signups**, new accounts in your local time, with suspected accounts counted separately.

A delegated admin needs the `analytics:read` permission to open the dashboard.

## Keyboard commands

Press Cmd/Ctrl+K to open **Admin commands**. Use ArrowUp and ArrowDown to pick a command and Enter to run it. The palette offers:

- **Find users**, **Find organizations**, **Open admin settings** and **Open audit log**, for the pages you can open.
- **Open Help Center** and **Show keyboard shortcuts**.
- **Open user** followed by an ID, when you paste a user ID.
- For full administrators, a search by email, user or organization ID, key prefix, IP, billing customer ID, LLM provider user identifier or exact organization name, and **Setting:** results that jump to a setting by its name, key, description or category. The search starts at 2 characters and allows 30 searches a minute; past that, the palette asks you to wait one minute.

On a user profile, the palette also offers **Adjust credits**, **Suspend account** and **Revoke API keys**. **Suspend account** is unavailable when the account is already suspended.

Press `?` to see the shortcut list:

| Key        | Action                                                                     |
| ---------- | -------------------------------------------------------------------------- |
| Cmd/Ctrl+K | Open command palette                                                       |
| `/`        | Focus the current page search                                              |
| `x`        | Toggle selection of the focused table row                                  |
| `j` / `k`  | Focus the next / previous Feedback row; move between reports in the drawer |
| Enter      | Open the focused Feedback report                                           |
| `i`        | Mark the focused Feedback report In progress                               |
| `c`        | Close the focused Feedback report with a resolution                        |
| `e`        | Email the focused Feedback reporter                                        |
| `c`        | Adjust credits on a user profile                                           |
| `s`        | Suspend the account on a user profile                                      |
| Cmd/Ctrl+S | Save the settings editor you are working in                                |
| `?`        | Show keyboard shortcuts                                                    |

### If a shortcut does nothing

- Single-key shortcuts do not run while you type in an input or editable text. Tab out of the field first.
- No shortcut runs while a menu or dialog is open, except Feedback navigation and actions in its report drawer.
- `/` focuses the page's search. On a page without one, it focuses the sidebar's **Filter pages** instead.
- Actions still ask for their normal preview, reason and confirmation.

## Related articles

- [Delegated permissions](./delegated-permissions.md) - What a delegated admin can open
- [User Management](./user-management.md) - Managing user accounts
- [Organizations](./organizations.md) - Managing organizations
- [Analytics](./analytics.md) - Platform analytics and reporting
