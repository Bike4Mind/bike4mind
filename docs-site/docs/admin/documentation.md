---
title: Documentation Browser
description: Admin page that lists the pages of your deployment's docs site by category, with search and a link to open each one
sidebar_position: 21
last_reviewed: 2026-12-16
tags: [admin, documentation, reference]
---

# Documentation Browser

The **Docs** page in the admin console lists the pages of your deployment's docs site as a searchable grid of cards, so you can find a page and open it without leaving the admin console. Open it from **Settings > Docs** in the admin sidebar. Only full administrators can open it.

## How It Works

When the page opens, it requests the list of articles from the `/api/documentation/docusaurus-meta` endpoint. The server reads the `sitemap.xml` of the docs site at `docs.` followed by your deployment's server domain, and turns each docs page listed there into an article:

- The **title** comes from the last part of the page's URL, with hyphens turned into spaces and each word capitalized.
- The **description** reads "Documentation for" followed by the title.
- The **category** comes from the folders in the page's URL: `agents`, `features`, `security`, `databases`, `testing`, `files`, `tags`, `new-customers` (Onboarding) and `technical_docs` (Architecture, or Development, Client-side, AWS or Artifacts by subfolder) map to their tabs. A page in no recognised folder goes to General.
- The article has no tags.

If the sitemap lists no docs pages, the page shows three built-in entries instead: Getting Started, Admin Settings and API Reference. These are the only articles that can land in the **Admin settings** and **API reference** tabs, and no article lands in **Migration**.

The page header shows how many articles match the current category and search.

## Category Tabs

A row of tabs under the page header filters the articles by category. Pick a tab to show only that category, or **All** to remove the filter. When the tabs do not fit, the row scrolls sideways.

The tabs are: All, Admin settings, Architecture, Development, Migration, API reference, Agents, Features, Client-side, AWS, Artifacts, Security, Databases, Testing, Onboarding, Files, Tags search, and General.

## Searching

The search box under the tabs filters the articles as you type. Press `/` to jump to it. It matches against three fields on each article:

| Field           | Match Type                             |
| --------------- | -------------------------------------- |
| **Title**       | Case-insensitive substring             |
| **Description** | Case-insensitive substring             |
| **Tags**        | Case-insensitive substring on each tag |

Articles read from the sitemap have no tags, so only the built-in entries can match on a tag.

You can combine a category and a search. For example, picking **Security** and searching for "auth" shows only security articles that match "auth".

## Documentation Cards

Each card shows:

- The article's **title**, with an **Open** button that opens the page in a new browser tab
- The **description**
- The **category** as a chip
- Up to 3 **tags**, with a "+N more" chip for the rest

## Refresh

The **Refresh** button in the page header requests the list again. Use it when the docs site has changed since you opened the page. The articles already on screen stay visible while the refresh runs, with an "Updating" bar above them.

## Loading, Empty and Error States

| Condition                                      | What you see                                                                                                              |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| First load in progress                         | A "Loading docs" spinner where the cards will appear                                                                      |
| No server domain is configured for this deployment | "No docs found" and "This deployment has no docs site configured.", with a **Refresh** button                          |
| A search matches nothing                       | "No docs match" and your search, with a **Clear search** button                                                           |
| A category has no articles                     | "No docs in" and the category, with a **Show all docs** button                                                            |
| The request fails                              | "Docs failed to load." and the request status, for example "Request failed with status 500", with a **Try again** button. If articles were already on screen, they stay visible under the message |

"No docs found" means the deployment has no server domain configured, so there is no docs site to read; **Refresh** does not change that. "Docs failed to load." means the server could not read the docs site's sitemap, for example because the site did not answer within 10 seconds. Check that the docs site is up, then use **Try again**.

## Related Articles

- [Admin Dashboard Overview](./overview.md) - Overall admin panel layout and navigation
