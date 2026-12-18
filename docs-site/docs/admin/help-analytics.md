---
title: Help Center Analytics
description: Monitor help center usage, find documentation gaps, and review feedback on help articles and help chat answers
sidebar_position: 37
last_reviewed: 2026-12-16
tags: [admin, analytics, help-center, feedback]
---

# Help Center Analytics

The **Help analytics** page shows help article views, searches and feedback, and the questions asked in the help chat. Open it from **Overview > Help analytics** in the admin sidebar.

Full admins can open it, and so can delegated admins with the `support:read` permission. The page is read-only. Click **Refresh** in the page header to reload the data.

## Date range

Pick **Last week** (the default), **Last month**, **Last year** or **All time**. Every number and table on the page covers the range you pick.

For other dates, open the **Range** chip and choose **Custom**, then set a start date, an end date, or both. A missing date leaves that end of the range open. If the start date is after the end date, the two are swapped. Dates are read in your own time zone.

Help events are deleted automatically 90 days after they are recorded, so **All time** covers at most the last 90 days.

## Key numbers

A row of six numbers shows at the top:

| Number | Counts |
|--------|--------|
| **Total views** | Help article views |
| **Unique articles** | Distinct articles that were viewed |
| **Total searches** | Help searches |
| **Article feedback** | Feedback submitted on articles: ratings and outdated reports |
| **Chat queries** | Questions asked in the help chat |
| **Chat feedback** | Ratings on help chat answers |

## Tabs

Each tab starts with a one-line description. Long article names, search queries, questions and comments are cut short in the table; hover over one to see the full text.

When a tab has no rows, it says "Nothing was recorded in this date range." with a **Clear date range** button that switches to **All time**. On **All time** it shows a **Refresh** button instead.

### Popular articles

The 20 most-viewed help articles, ranked by views. Each row shows the article title with its slug underneath, and the view count. An article with no title shows its slug in place of the title.

### Search gaps

Searches that returned no results, grouped by query (ignoring case) and ranked by how often they were searched. The tab lists up to 50 queries, each with its **Count** and the date it was **Last searched**. Each query is a topic users looked for and found nothing on.

### Article feedback

Feedback per article, for up to 50 articles, ranked by total feedback:

- **Helpful**: thumbs-up ratings
- **Not helpful**: thumbs-down ratings
- **Outdated**: reports that the article is outdated
- **Total**: all feedback on the article

The tab suggests starting with articles that have many Not helpful or Outdated votes.

### Article comments

The 50 most recent pieces of article feedback, newest first. Each row shows the article slug, the **Rating** (**Good** or **Bad**), the **Report** (**Outdated** when the article was reported as outdated), the **Comment** and the **Date**. A `-` means the entry has no value in that column.

### Recent questions

The 50 most common help chat questions, grouped by question text (ignoring case), each with its **Count** and the date it was **Last asked**.

### Chat feedback

The 50 most recent ratings on help chat answers, newest first. Each row shows the question, a **View** link for the answer, the **Rating** (**Good** or **Bad**), any **Comment**, and the **Date**.

Click **View** to open the **Chat feedback** dialog. It shows:

- The rating and date, then the comment if there is one
- The full **Question**
- The full **Answer**, rendered as Markdown

## Errors

If the data fails to load, the page shows "Help analytics failed to load." with a **Try again** button. Each admin can load the data at most 20 times a minute; a load beyond that fails in the same way.

---

## Related Articles

- [Admin Dashboard Overview](./overview.md) - Navigation and layout
