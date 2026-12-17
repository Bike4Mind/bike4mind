---
title: Security Dashboard
description: Check whether signups, spend, firewall traffic and payments look normal, then review firewall traffic, scan results and abuse settings
sidebar_position: 28
last_reviewed: 2026-12-16
tags: [admin, security, dashboard, monitoring]
---

# Security Dashboard

The Security Dashboard shows whether signups, spend, firewall traffic and payments look normal right now. From there you can move to the queues where you act, to live firewall traffic, to the results of the security scans, or to the abuse settings.

You open it from **Security** in the admin sidebar. A help button in the page header opens this article, and **Security settings** opens the Security section of the admin Settings.

## Permissions

| Who | What they can do |
|-----|------------------|
| Full administrator | Everything on the page |
| Delegated admin with `support:read` | Open the page and read every view |
| Delegated admin with `support:read` and `settings:manage` | Run the active defense probes, use **Security settings**, see the current values in **Abuse controls**, and change the ones a delegate may change |

Without `settings:manage`, the run button and **Security settings** show disabled, and the **Abuse controls** view is read-only: it shows each setting's default value, not the current one.

Some abuse controls can be changed only by a full administrator. A delegate sees them locked, with the note "Only full administrators can change this setting."

Some links lead to other admin pages and show disabled, with the reason on hover, when you cannot open the page they lead to. **Review cluster** opens the Users tab, which only full administrators can open. The **Held grants (budget)** queue opens the Invite Center, which needs `credits:adjust` or `identity:manage`. See [Delegated admin permissions](./delegated-permissions.md).

## Views

The dashboard has four views. The one you pick is kept in the page address, so a link you share or bookmark opens the same view.

| View | What it shows |
|------|---------------|
| **Incident** | The default view: key numbers, defenses, review queues, alarms, payments and signups |
| **Firewall** | Live web application firewall traffic, rule activity and blocked requests |
| **Scans** | The latest result of each security scan, with a panel for each scan type |
| **Abuse controls** | The admin settings tagged as abuse controls, in one place, grouped by signup, spend, payments and traffic |

## Incident view

### Time range and freshness

A range control at the top switches the numbers between **1h**, **24h** (the default) and **7d**. The range is kept in the page address. The line next to it shows how old the data is, for example "As of 2 minutes ago"; hover over it to see the exact time in UTC. The view refreshes itself every minute.

When a signup or API key spike is detected in the last hour, or the signup check reached its scan limit, a banner appears above the numbers. When the scan limit was reached, the banner says its counts are partial. **Review cluster** opens the Users tab filtered to accounts that signed up in the last hour, grouped by email domain. Dismissing the banner hides it until the next check that still flags the hour. If the check itself fails, a warning asks you to refresh the page.

### Key numbers

Five numbers sit at the top. Each has a help button that explains what it counts.

| Number | What it counts | Second line |
|--------|----------------|-------------|
| **Signups** | Successful signups counted by the hourly census | How many received a full grant |
| **Young-account spend** | Spend by accounts younger than seven days, estimated from the price table | "Ledger estimate" |
| **WAF blocked** | Requests the firewall blocked | The total number of requests in the range |
| **Alarms firing** | This deployment's alarms in the ALARM state | The total number of this deployment's alarms |
| **Payments 24h** | Card payments started in the last 24 hours | How many Stripe Radar blocked and how many had elevated risk |

The census runs at five minutes past each hour and counts the hour that just ended, so signups from the current hour are not counted yet. On a deployment with no firewall, the firewall numbers read "No firewall on this stage".

### Cards

Below the numbers, cards sit in two columns, or one column on a narrow screen.

| Card | What it shows |
|------|---------------|
| **Defenses** | The state of the signup challenge, each firewall block list with its size and its action (**Block**, **Count** or **Other**), the runtime blocker, the grant budget for the signup and trickle pools (or **Paused**), the new-account spend cap, and the payment risk switches |
| **Queues** | The number of items waiting in **Risk review**, **Held grants (budget)** and **Signup domain holds**, each with an **Open** button that takes you to that admin page |
| **Alarms** | Every alarm of this deployment that is firing, newest first, with how long ago it started |
| **Payments** | Attempts, successes, failures, Radar blocks, elevated risk, hosting network payments and distinct cards, for the last 24 hours and the last 7 days |
| **More signals** | **Signup code sends**, **API key creations**, **OAuth signups refused** and **Turnstile misconfigured** over the selected range |

A **Signups** card under the others charts signups over time. When the range is **1h**, the chart shows the last 24 hours so you can see that hour in context.

### Reading the values

- A setting that is off, or an empty list, shows in a neutral tone.
- When a value cannot be read, you see a dash with a short reason under it. The rest of the page keeps working.
- When a whole data source fails, the cards that depend on it show the error with a **Try again** button.

## Firewall view

The Firewall view shows live traffic handled by the web application firewall. It has its own range buttons, **1h**, **24h** and **7d**, plus **Custom**, where you pick a **From** and **To** time and click **Apply**. **Refresh** reloads the data.

- A traffic overview with allowed, blocked and counted requests
- The managed rules that blocked requests, with their block counts
- Firewall log insights: the top blocked paths, the top client addresses by location, and rate limit usage
- **Blocked HTTP requests**, a list of recent requests the firewall rejected

The firewall data loads only while this view is open. On a deployment with no firewall attached, the view says so instead of showing numbers.

## Scans view

### Summary

A table at the top lists each scan type: **Website**, **Prowler** and **Active defense**. Each row shows:

| Column | Description |
|--------|-------------|
| **Last run** | How long ago the latest run happened, with the exact UTC time on hover. A **Stale** marker appears when the latest run is more than 30 days old. For active defense, **Running** or **Run failed** shows the state of the latest run |
| **Findings** | One pill for each level that has findings, for example "2 high". Active defense counts its open findings by priority, P0 to P3. The cell reads "None" when nothing was found, and "Not run", "Disabled" or "Unavailable" when there is no result to show |
| **Next run** | How the scan starts, described below. A scan on a weekly schedule also shows when its next scheduled run starts |

How each scan starts:

- **Active defense** has a **Run** button (**Run probes** in its panel). The button stays disabled until the last run has loaded. After a run completes or fails, the button is replaced for 30 minutes by the time left, for example "Available in 20 minutes". Each start is recorded in the admin audit log.
- **Website** has a **Start on GitHub** link, which opens the scan's workflow page in a new tab. The scan is also scheduled to run on its own every Sunday at 02:00 UTC, and that run reports to the production dashboard. When you start it by hand, the **reason** input is required, its **stage** input picks which deployment's dashboard receives the result (`production` for the production dashboard), and its **target** input picks the site to scan.
- **Prowler** has nothing to start here. It runs from outside the app, so the cell reads "Runs weekly", and the dashboard shows its next run on Mondays at 03:43 UTC.

Select a row to open that scan's panel below the table. The selected row is highlighted, and the open panel is kept in the page address.

If the probes cannot be started, the reason stays under the table until you start them again.

### Scan panels

Every panel opens with the scan's name, a line with its finding counts and the UTC time of its last run, and its run control on the right. The findings are listed below. Select a finding to read its full description.

| Panel | What it shows |
|-------|---------------|
| **Website** | Results of the automated website vulnerability scan |
| **Prowler** | Results of a cloud account audit, with its score out of 100 and when the next run starts. It lists only critical and high findings at first; **Show N more (medium and low)** shows the rest |
| **Active defense** | Live probes against the platform: **Active findings**, the findings not yet resolved or marked false positive (select one to see its status and when it was first and last seen), and the **Run history** of the last 10 probe runs |

When the Website or Prowler scan has not reported yet, its panel shows an empty state with a **Check again** button.

## Abuse controls view

The Abuse controls view lists the admin settings tagged as abuse controls, so you can review and change them on one page. The settings are in four groups:

| Group | What it covers |
|-------|----------------|
| **Signup** | Who can register, and how new signups are screened, held and granted credits |
| **Spend** | Caps and monitors on what new and free accounts, and each provider, can cost per window |
| **Payments** | Card-testing and fraud checks on checkout and refunds |
| **Traffic** | Rate limits, one-time-code limits, API key trust and automatic containment |

- A setting the current deployment hides is left out, and a setting that depends on a switch shows only while that switch is on.
- A setting with no editor in the admin shows its current value read-only, with a note saying so.
- A setting that is edited on another admin page shows read-only here, with its current value and an **Edited on** link to that page, for example **Edited on Growth and Pricing**.
- Change as many settings as you like, then save them together. If you leave the view with unsaved changes, you are asked first.
- A card named **Set outside the admin** lists the controls that are set outside the admin, such as secrets, deploy variables, firewall rules and alarm thresholds. It names where each one is set but never shows its value.

Settings in this view also carry an **Abuse control** tag in the Settings tab, and searching the Settings tab for "abuse control" finds them.

## Best practices

- Start with the Incident view when something seems off, and compare the selected range with the 7 day view before you act.
- Work the review queues from the **Queues** card rather than searching for each admin page.

---

## Related Articles

- [Admin Dashboard Overview](./overview.md) - Navigation and layout
- [Delegated admin permissions](./delegated-permissions.md) - What each delegated permission opens
