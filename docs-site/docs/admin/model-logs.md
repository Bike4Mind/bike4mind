---
title: Model Logs
description: View and filter model response logs with response time, token usage, execution steps and artifacts
sidebar_position: 31
last_reviewed: 2026-12-16
tags: [admin, logs, models, debugging]
---

# Model Logs

The Model logs tab lists individual AI model responses with their response time, token usage, context size, execution steps and artifacts. Use it to debug model behavior and to spot unusual response times or token use.

## Access

Full administrators can use the Model logs tab. A delegated administrator can use it when they hold the **Read restricted logs** permission (`logs:read_restricted`). See [Delegated Admin Permissions](./delegated-permissions.md).

Open the tab from the **Logs** link on a model's detail page, which filters the tab to that model, or go to `/admin?tab=model-logs`.

Searching logs and reading a log's prompt details need a support case: both are recorded against the case you enter. Browsing by date and model does not need one.

## Filters

| Filter | Description |
|--------|-------------|
| **From** / **To** | Start and end dates. The date pickers do not offer a start date later than the end date, or an end date later than today. The dates are read as UTC days, and the end date is included in full |
| **Today** / **7 days** / **30 days** | Preset ranges that end today. The tab opens on **7 days** (today and the 6 days before it) |
| **Model** | Limits the list to one model. The menu offers GPT-4, GPT-3.5 Turbo, Claude 3 Opus and Claude 3 Sonnet; with no model set, every model is listed. The **Logs** link on a model's detail page sets this filter to that model |
| **Case** | The support case reference, 3 to 200 characters. It takes effect when you press Enter or leave the field |
| **Search prompts** | Available once a case is set. A case-insensitive match against the model name, the prompt text and the execution step names |

For a delegated administrator, search results leave out logs whose owner has admin access and logs with no recorded owner.

Changing the dates, the model, the search text or the page size returns you to the first page. The date range, model, page and page size are kept in the page URL; the case and the search text are not.

The **Refresh** button in the header reloads the current page and any prompt details you have loaded.

## Log Table

Logs are sorted by time, newest first. Each row shows:

| Column | Description |
|--------|-------------|
| **Time** | When the response was generated, as `YYYY-MM-DD HH:mm:ss` in your browser's time zone |
| **Model** | The name of the model used for the response |
| **Response time** | Total response time in milliseconds |
| **Tokens in / out** | Input and output token counts |
| **Files / history** | Number of attached files and message history length |
| **Steps** | Count of completed execution steps, and of failed steps when there are any |
| **Artifacts** | Number of artifacts the response produced |

The model, response time, token counts and history length show `-` when the log did not record them.

Logs of deleted messages are not listed.

## Log Details

Click a row to open the **Model log** panel. It shows:

- **Summary**: model, time, response time, input and output tokens, attached files, message history, and steps completed and failed
- **Artifacts**: the type of each artifact, when the response produced any
- **Prompt details**: select **Show prompt details** to load the log's recorded metadata as formatted JSON, and **Hide prompt details** to collapse it. The button is disabled until you enter a support case. Tool output, tool errors and citation context are left out of this view

Prompt details are refused for a log whose owner's account is scheduled for deletion. A delegated administrator also cannot open the prompt details of a log owned by an account with admin access, and only a full administrator can open a log whose owner cannot be resolved.

## Pagination

The header shows how many logs match the filters, and the controls below the table show the range of logs on the page. Choose 25, 50, or 100 rows per page (default: 25), and use the previous and next page buttons to move through the list.

You can browse up to 10,000 pages. If more logs match, the tab says so: narrow your filters to see additional logs.

## Empty State

When no logs match the current filters, the table reads "No logs match these filters" with a **Show the last 30 days** button. If the range is already the last 30 days, the button is **Refresh** instead.

## Troubleshooting

If the list displays "Could not load model logs.", select **Try again** to request the current page again.

If the prompt details display "Could not load log details.", select **Try again** to reload them. The list remains available while you retry.

If no logs match, check the date range and model filter. The date range uses UTC days, while the Time column uses your browser's time zone.

## Best Practices

- Start with a narrow date range and widen it if needed.
- Use the model filter to compare response times and token use between models.
- Check the Steps column for failed steps to find reliability issues with specific models.

---

## Related Articles

- [Metrics](./metrics.md) - Model and event metrics analytics
- [Admin Dashboard Overview](./overview.md) - Navigation and layout
