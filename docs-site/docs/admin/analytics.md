---
title: Analytics
description: Track active users, stickiness, real versus suspected signups, AI usage and the heaviest accounts over time in the Bike4Mind admin panel
sidebar_position: 6
last_reviewed: 2026-12-28
tags: [admin, analytics]
---

# Analytics

The Analytics page (**Overview > Analytics**) shows who uses Bike4Mind, how often, and whether they come back.

Full admins can open it, and so can delegated admins with the `support:read` permission.

All days are UTC days. By default, counts exclude internal accounts: admin accounts, system accounts, accounts flagged as automated test accounts, accounts on your internal staff email domains, accounts tagged Developer, and test personas (a `persona-` username or an email on a configured test domain). Active users and real signups also exclude accounts that are banned or cannot use AI: suspended, on a payment-dispute hold, with AI disabled by an administrator, awaiting signup review, or scheduled for deletion. The activation funnel and its user lists follow the same rule, so those accounts do not appear in any step.

## Toolbar

| Control      | Options                           | Default         |
| ------------ | --------------------------------- | --------------- |
| Range        | 7d, 28d, 90d, 12m, Custom         | 28d             |
| **Compare**  | Previous period, Off              | Previous period |
| **Signups**  | Real only, All                    | Real only       |
| **Accounts** | External only, Internal only, All | External only   |

**Custom** shows two date inputs, starting from the range on screen. Both days are included, neither can be after today, and the range can cover at most 366 days.

The toolbar is kept in the page URL (`range`, `start`, `end`, `compare`, `signups`, `accounts`), so a copied link opens the same view.

**Accounts** chooses whose activity the active-user tiles, the Active users section and the Explore section count. **Internal only** counts just the internal accounts the default view leaves out, and **All** counts everyone. A user whose account changed between internal and external during a week or month is counted once in **All**'s weekly and monthly numbers. Signups, the Usage cards and the Top organizations and users tables always exclude internal accounts, whichever option is selected.

**Last updated** shows when the newest nightly rollup for the range (and, with **Compare** on, the previous period) was computed, or "No rollup yet". When the range reaches yesterday or today, a **Stale** chip appears if that rollup is more than 30 hours old or there is none.

## Key numbers

| Tile                                            | What it shows                                                                                                                                                                                                                                   |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Active users (MAU)**                          | Users active in the 28 days ending on the last complete day of the range that has a rollup                                                                                                                                                      |
| **Daily active (avg)**                          | The average number of users active per day                                                                                                                                                                                                      |
| **Stickiness (DAU / MAU)**                      | Average daily active users as a share of MAU                                                                                                                                                                                                    |
| **New signups (real)** or **New signups (all)** | Signups in the range, per the Signups toggle, with the number of suspected signups underneath                                                                                                                                                   |
| **Activation rate**                             | The share of judged signups that came back, per the [activation funnel](#activation-funnel), with a points comparison against the previous period. Shows a dash when the range is longer than 93 days or every signup in it is too new to judge |

A user is active on a day when they make at least one successful AI request that UTC day from the web app, the CLI, Desktop, an MCP host or an agent run. Third-party API requests (source `api`) and internal system traffic do not make a user active, so a user active only through a third-party API integration is not counted in daily, weekly or monthly active users.

The tiles cover complete days only. When the range ends today, today is still counting, so it is left out of the tiles and comparisons. With **Compare** on, each tile compares against the same number of days right before the range.

## Active users

A line chart of daily, weekly and monthly active users per day. With **Compare** on, a dashed line shows MAU for the previous period. Today is drawn dashed because it is not finished. A separate **External API users (not counted)** line shows how many external accounts used the public API each day. This series always shows external accounts regardless of **Accounts**, and is never part of the active user numbers.

Hover over any day to see its external and internal daily, weekly and monthly active users, whichever **Accounts** option is selected.

Switch to **By surface** to see AI requests per day stacked by surface as bars. System traffic is not shown.

## Signups: real vs suspected

Stacked bars of real and suspected signups. A signup is real when the account has a verified email, is not banned or held, and made a successful AI request within 7 days of signing up (system traffic does not count). Every other signup is suspected, so there is no unclassified bucket. The nightly job re-checks each day's signups for 14 days, so a signup moves from suspected to real when its first request lands inside the 7 days.

Bars are days for 7d and 28d, ISO weeks (starting Monday) for 90d, and months for 12m. For a custom range, bars are days up to 31 days, weeks up to 120 days, and months beyond that.

Click a Real or Suspected bar to open the Users list filtered to that verdict and the accounts created in that bar's window. In the table view, click a date to list all accounts created in its window. Below the chart, the signals that marked accounts in the range are listed with their counts.

## Activation funnel

Four steps, each needing the one before it:

1. **Signed up**: the account was created in the range.
2. **First AI action**: a successful AI request on the signup day or in the 7 days after it.
3. **Came back**: AI activity on a later day within those 7 days.
4. **Paid**: a completed credit purchase, or a Stripe-billed subscription (on the user's own account or an organization they own), on the signup day or within the 30 UTC days after it. Subscriptions granted by an admin do not count.

Each bar shows how many signups reached that step and what percent that is of the step before. Under each bar, **N stopped here** is the number of signups whose furthest step is that one. Click it to open the Users list with exactly those accounts. The list is judged when you open it, so a signup that turned 7 days old after the funnel loaded can also appear in it.

Signups less than 7 days old are too new to judge, so they are left out of every step and counted separately in the caption. When every signup in the range is that new, as on 7d, the section says so instead of showing bars, and the Activation rate tile shows a dash. While some signups in the range are within the paid window, the **Paid** step shows a **Pending** chip because it can still grow.

The funnel follows the **Signups** toggle: with **Real only**, suspected signups are left out of every step, and the drill-down is filtered the same way.

The funnel covers ranges of up to 93 days. For a longer range, such as 12m, it explains the limit and offers **Show last 90 days**. A range with more than 20,000 signups is not charted either; the section says so, and a shorter range will load.

## Usage

Three cards show what people use. Rankings and totals cover the complete days in the range that have a rollup; the daily charts also show today so far, drawn faded or dashed.

- **Usage by feature**: AI requests per day, stacked by feature. The six busiest features in the range get their own color, and everything else is grouped as **Other**.
- **Requests by model**: the ten models with the most requests, with each model's share of requests. **Open in Models** goes to **AI > Model metrics**.
- **Credits consumed**: credits charged per day. **Open in Credits** goes to the [Credits](./credit-analytics.md) page. If you cannot open that page (a delegated admin needs the `analytics:read` permission), the button is disabled, with the reason on hover.

## Top organizations and users

The **Top users** and **Top organizations** tables list the 10 heaviest users and the 10 heaviest organizations over the complete days of the range. Rows are ranked by active days, then by AI requests. Each row shows the level, active days, AI requests, credits and its share of all requests. Click a column header to sort, or a row to open the user's profile or the organization. A user or organization that has since been deleted is listed by its id and does not open.

Active days require first-party AI requests. API requests and credits still contribute to the usage totals. For an organization to have an active day, a first-party request must be billed to that organization; personal activity does not make an API-only organization active.

Suspected signups and suspended (banned) users are left out of both tables, and their usage is not added to any organization. The line under each table says how many accounts were left out.

An organization's numbers add up only the usage its members billed to it. A member's personal usage, or usage in another organization on the same day, is not counted toward it. Days rolled up before per-organization usage was recorded still credit a member's whole day to their most-used organization until those days are rolled up again with the `backfill:analytics-rollup` script of `@bike4mind/scripts`, run with `--execute --force`. Re-running also fills the per-organization active-day flags on older rows.

Both tables cover the complete days that have a nightly rollup. A day still waiting for its rollup is left out, and the line under each table says how many. The **Usage** cards say the same in their captions.

## Explore

How people use the Explore gallery, signed in and signed out. The chart covers signed-in people and shows, per ISO week (Monday, UTC), how many people opened someone else's page from Explore. The current week is lighter and dashed because it is still filling up. The same person can count in several weeks, so the bars do not add up to the number in the table.

The **Signed in** table covers the complete days of the range:

| Measure                               | What it counts                                                                                                           |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| People who visited Explore            | Different people who opened the gallery                                                                                  |
| People who opened someone else's page | Different people who opened a page they do not own from Explore                                                          |
| Came back the next week               | Of the people who visited in a week, the share who visited again the week after. Needs two full weeks in the range       |
| Pages added to Explore                | Different pages whose owner listed them                                                                                  |
| Pages removed from Explore            | Different pages whose owner took them out or unpublished them                                                            |
| New pages opened within 7 days        | Of the pages added at least 7 days ago, the share someone other than the owner opened from Explore in their first 7 days |
| Searches with no results              | Share of searches in Explore that found nothing                                                                          |

Opening your own page is not counted, and search text is never stored. **Pages removed** counts only the owner's own choice: a page that leaves Explore because an admin took it down, or because its notebook, message, file or account was deleted, is not counted. When the range or its comparison reaches back before recording started, a line gives the start date, and earlier days show "-" rather than zero.

The **Signed out** table counts visitors without an account, once you open Explore to them with the **Open Explore to signed-out visitors** setting:

| Measure        | What it counts                                                                           |
| -------------- | ---------------------------------------------------------------------------------------- |
| Visits         | Times someone loaded Explore. Moving between its tabs in the same page load is one visit |
| Page opens     | Times someone opened a page from Explore                                                 |
| Sign up clicks | Times someone clicked **Sign up** in Explore. It does not say whether they finished it   |

These are visits, not people: one visitor who comes back twice counts twice. The totals hold only the UTC day, the measure and the count: no IP address, browser, cookie, page or search text. The **Accounts** filter therefore does not apply to this table. A separate rate limit counter holds the IP address and expires after a minute. Requests from known crawlers are left out. The table has its own start date, because signed-out counting began later. While Explore is open to signed-in people only, one line replaces the table, unless the range already has totals.

## Acquisition & conversion

A table of the range's signups by **Source / medium / campaign**, with funnel and purchase columns. Its own controls choose **First touch** or **Last touch** attribution (default first touch), a conversion window of 7d, 30d or 90d (default 30d) and a follow-up period of 30d, 60d or 90d (default 90d). They are kept in the page URL (`acquisitionTouch`, `conversionWindow`, `followUp`). With **Real only**, suspected signups are left out. The 50 sources with the most signups get their own row; the rest are added up in an **Other campaigns** row, and signups with no recorded source are in an **Unattributed / consent unknown** row. In the **Users** column, **Signups** and **Converted** open the Users list for that row; they are disabled when the count is 0, and the **Other campaigns** row has none. The section covers ranges of up to 93 days; for a longer range it asks you to pick a shorter one.

## By country

Choose a measure (**Active users**, **New signups** or **Paying customers**) to see a world map and a table by country, which always includes an Unknown row. Click a country on the map or its table row to open the Users list filtered to that country. The measure is kept in the page URL (`countryMeasure`).

## Retention cohorts

A table of how many people come back. Each row is a signup week (weeks start on Monday, UTC) and shows the cohort size, then the share of that cohort who were active in week 0 (the signup week itself) through week 8. The percent is shown in every cell that has a value, and a darker shade means a higher share. Hover a cell to see the head count.

- **Last 12 weeks.** Only signup weeks that are over appear, so a cohort never grows after you see it. The table is read through the most recent day that has a nightly rollup and ignores the **Range** and **Compare** controls.
- **Blank cells are gaps, not zero.** A cell is blank when its week is not over yet, when the nightly rollup is missing for a day it depends on, or when the cohort is empty. A real zero is shown as 0.0%.
- **Signups toggle.** With **Real only**, the cohort leaves out suspected signups. With **All**, it counts every signup. The size and the active counts follow the same rule.
- **Active** uses the same definition as the rest of the page: at least one successful first-party AI request that UTC day.

## Export

**Export CSV** downloads a zip file with one CSV per section for the range on screen: active users, requests by surface, signups, signup signals, usage by feature, requests by model, credits consumed, top users and top organizations, plus acquisition and conversion when that section has loaded. Days are UTC `YYYY-MM-DD`, units are in the column headers, and a day with no rollup is an empty cell rather than 0. The button is disabled while the page or the top accounts tables are loading or failed to load. If the export fails, you see "Couldn't export the analytics. Try again."

## Tables and accessibility

Charts have a **View as table** button that shows the same numbers as a table you can read with a screen reader or copy.

## Gaps, empty ranges and errors

- **Missing days**: if the nightly rollup did not run for some days, a banner says how many. Those days are drawn as gaps, never as zero. Select **Show missing days** to list them. With **Accounts** set to Internal only or All, a second line counts days whose internal counts are missing or incomplete: days rolled up before internal counts were recorded, and days whose 28-day window includes one. They show as gaps until the rollup is run again for them.
- **No activity**: a section with nothing to show says "No activity in this range" and, unless the range is already 90d, offers **Show last 90 days**.
- **Errors**: a section that fails to load shows **Try again**.

## Per-user activity

The raw per-user activity log (a row per day, action and user, with organization, date, search and metadata filters and CSV export) is on **Overview > Event metrics**, in the **By user** view. See [Metrics](./metrics.md).

---

## Related Articles

- [Admin Dashboard Overview](./overview.md) - Overall admin panel navigation
- [Metrics](./metrics.md) - Event metrics and the per-user activity log
- [User Management](./user-management.md) - Managing user accounts
