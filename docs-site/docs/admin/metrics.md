---
title: Metrics
description: Monitor platform performance through Model Metrics, Event Metrics, and Slack Metrics dashboards in the admin panel
sidebar_position: 27
last_reviewed: 2026-12-16
tags: [admin, metrics, analytics, monitoring]
---

# Metrics

The admin panel has three metrics pages: **Model metrics** for AI model calls, **Event metrics** for recorded product events, and **Slack metrics** for the Slack integration.

| Page              | Sidebar section | Who can open it                                                  |
| ----------------- | --------------- | ---------------------------------------------------------------- |
| **Model metrics** | **AI**          | Full administrators, and delegates with the `support:read` permission |
| **Event metrics** | **Overview**    | Full administrators                                              |
| **Slack metrics** | **Platform**    | Full administrators, and delegates with the `support:read` permission |

## Model Metrics

The Model metrics page shows per-call performance, token use and cost across models.

### Filters

The filter bar applies each filter as you pick it. There is no Apply button. Period, Model and Status are kept in the page URL, so a filtered view can be bookmarked or shared; the User filter is not. The Model and User menus list only the models and users that appeared in calls loaded during this visit.

| Filter     | Description                                                                                                                                                                                                                          |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Period** | One of Today, Last 24 hours, Last 7 days or Last 30 days. With no period set, there is no date bound. Overview, Raw data and the CSV export show at most the 500 most recent matching calls; Analytics runs its own query with a higher cap. |
| **Model**  | Filter by AI model                                                                                                                                                                                                                   |
| **User**   | Filter by specific user, listed by username                                                                                                                                                                                          |
| **Status** | Done, Error or Pending                                                                                                                                                                                                               |

A **Short names** / **Full names** control next to the filters switches between simplified model names and full identifiers. When the filters match no calls, the page says **No model calls match these filters** with a **Clear filters** button that resets them all. With no filters set and no calls, it says **No model calls yet** with a **Refresh** button.

Overview, Raw data, the CSV export and Spend read from a server cache that can be up to 12 hours old. **Refresh** in the page header reloads current data for whichever of those tabs is on screen. Analytics is not cached on the server and is not reloaded by Refresh.

### Tabs

Model metrics is organized into four sub-tabs:

| Tab           | Description                                                                                                                                                                                           |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Overview**  | Summary cards (Different Models Used, Avg Response Time, Total Requests, Total Credits Used), plus Model Usage Breakdown and Performance by Model lists                                                                        |
| **Analytics** | Charts and trends for the applied filters, including the **First Response Time** trend. Reads up to the 1,500 most recent matching calls                                                              |
| **Raw data**  | A table of individual calls. Sort by Timestamp, Model, Tokens (in/out), Credits, Response time, Context/inference time or Status. Click a row to show its details, including its TTFVT. An info button opens **Performance metrics explained**. |
| **Spend**     | Spend for the selected period, user and model (the Status filter does not apply)                                                                                                                       |

### CSV Export

Click **Export CSV** in the page header to download the calls on screen, in their current sort order, as a CSV file. The button is disabled when there are no calls, and while results for a changed filter are loading. The filename includes a timestamp (for example `model-metrics-2026-02-15-14-30-00.csv`).

### Performance Metrics Info

The **Performance metrics explained** dialog documents the performance fields. It adds a Streaming Performance section (Chunk Count, Total Stream Time, Characters/Second) when the calls on screen include streaming data.

#### Time to First Visible Token (TTFVT)

TTFVT measures how long a user waited before the transcript showed them anything. It counts only
text that actually renders: an extended-thinking model's hidden reasoning does not stop the clock,
and neither do the tool-call arguments a model writes before answering.

A turn that streamed but never rendered visible text has **no** TTFVT rather than a fast-looking
one. A row's details on the Raw data tab show those as `never rendered`, alongside the time the first chunk of any
kind arrived, which tells you the model did respond while the user saw nothing.

#### Troubleshooting: TTFVT looks better than users report

- **`never rendered` rows in Raw data.** These are frozen turns. They are left out of the
  **First Response Time** trend chart rather than averaged into it, so the chart cannot show
  them. Open rows on the Raw data tab instead, where the details show them in red. There is no TTFVT
  column, sort key, filter or counter for them, so opening rows is the only way in.
- **TTFVT far below Client first token time.** Both apply the same visibility rule, so ordinarily
  TTFVT stops at the server and the gap is network plus client render time. Compare the two before
  attributing slowness to the model.

  Two cases break that comparison. On an append-mode rapid reply the server discounts the seeded
  prefix and the client does not. On a retried turn the server clears its stamps and takes TTFVT
  from the attempt that finally answered, while the client records once per turn and so reflects
  the first attempt. Treat a large gap on either as an artifact of what each side measured, not as
  client-side slowness.

- **Turns with no TTFVT and no first-chunk time.** Usually the response was not streamed at all
  (for example a media generation, or a failure before the first chunk). A retry also clears both
  stamps, so this alone does not prove nothing streamed.

### Record Count

The page header shows how many calls match the current filters. The count is hidden while the calls load, when they fail to load, and once a query reaches the 500-call cap, because it would then be a floor rather than a total.

## Event Metrics

The Event metrics page shows recorded product events by date, category, event and user. An **Adoption** / **Events** / **By user** switch at the top picks the view; **Events** is the default and is described here.

### Filters

| Filter         | Description                                                                                                                                                     |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Date Range** | Quick ranges **7d**, **30d**, **90d** and **All time**, plus a **Range** chip with Today, Yesterday, This month, Last month and Custom (whole From and To days) |
| **Category**   | Filter by event category (for example Slack, Auth or File)                                                                                                       |
| **Event**      | Filter by event name                                                                                                                                             |
| **User**       | Filter by specific user                                                                                                                                         |

A filter applies as soon as you pick it. **Clear filters** resets the range to All time and removes the other filters. The filters apply to both sub-tabs. The Event and User menus list only the events and users among the events currently loaded.

The page loads at most the 1,000 most recent events that match the date, event and user filters. The Category filter is then applied to those events.

Results come from a server cache that can be up to 12 hours old. **Refresh** in the page header reloads current data. Event metrics and Slack metrics data requests are limited to 30 per minute for each administrator.

### Tabs

Event metrics is organized into two sub-tabs:

| Tab                    | Description                                                                         |
| ---------------------- | ----------------------------------------------------------------------------------- |
| **Overview**           | Charts for the filtered events, including Events over time, Events by category and Top 10 events |
| **Curation breakdown** | Curation types by file type and Export formats by file type                         |

When no curation events were recorded, the **Curation breakdown** tab says **No curation events yet** with a **Refresh metrics** button. When a range or filter is set, it says **No curation events in this range** with a **Clear filters** button instead.

### Key numbers

A row of key numbers above the tabs shows Total events, Filtered, Unique events and Unique users for the events loaded with the current filters.

### By user

The **By user** view is the per-user activity log. Each row is one day, action and user (split further by the `reportId` metadata value when events carry one), with the columns Date, Action, User Email, Metadata (a sample from the grouped events) and Count. The selected view is kept in the page URL. The view opens on the last 7 days with both account exclusions on, 25 rows per page (25, 50 or 100).

| Control                       | Description                                                                                                         |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| **Organizations**             | Limit rows to one or more organizations                                                                             |
| **Accounts**                  | **Exclude users without an org** (applies only while all organizations are selected) and **Exclude staff and test accounts** |
| **Show Advanced Filters**     | Date presets, search by counter name and by user email, and metadata filters                                        |
| **Export CSV**                | Download every row that matches the filters, not just the current page, up to the first 50,000 rows                 |

## Slack Metrics

The Slack metrics page shows usage of the Slack integration. It uses the Event metrics filters and data, always scoped to the Slack event category; the Category filter is hidden. Because the category is applied after the 1,000-event limit described above, the page counts only the Slack events among the 1,000 most recent events that match the other filters.

### Filters

| Filter         | Description                                                                                                                                                     |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Date Range** | Quick ranges **7d**, **30d**, **90d** and **All time**, plus a **Range** chip with Today, Yesterday, This month, Last month and Custom (whole From and To days) |
| **Event**      | Filter by event name                                                                                                                                             |
| **User**       | Filter by specific user                                                                                                                                         |

### Visualizations

The Slack metrics page shows the same key numbers as Event metrics, then these charts:

| Chart                    | Description                                                                                          |
| ------------------------ | ---------------------------------------------------------------------------------------------------- |
| **Slack event activity** | Horizontal bar chart of event counts by type                                                         |
| **Agent usage**          | Donut chart of the agents named in Slack command events                                              |
| **Intent breakdown**     | Donut chart of the intents recorded on Slack command events                                          |
| **Export formats**       | Donut chart of the formats of started channel exports (json, csv, markdown)                          |
| **Export success rate**  | Pie chart of completed versus failed channel exports, with the percentage that succeeded             |

When no Slack data is available, the page says **No Slack events yet** with a **Refresh metrics** button. When a range or filter is set, it says **No events match these filters** with a **Clear filters** button instead.

### Error Handling

If Event metrics or Slack metrics data fails to load, an error message is shown with a **Try again** button that loads the data again. On those two pages, if data is already on screen, the message appears above it. Model metrics shows "Could not load model metrics." with the same button on the Overview and Raw data tabs when no calls are loaded.

## Related Articles

- [Slack Workspaces](./slack-workspaces.md) - Managing Slack workspace connections
- [Model Logs](./model-logs.md) - Detailed model execution logs
- [Admin Dashboard Overview](./overview.md) - Navigation and layout
