# Docs style guide

How to write a page for docs.bike4mind.com. Every page follows the same template so readers always know where to look. [CLAUDE.md](./CLAUDE.md) covers what must never be published and the content guard; this file covers how a page reads.

## The evidence rule

Every fact on a page is backed by evidence: a file and line in this repository, or a public URL you opened. That covers commands, flags, env vars, ports, versions, UI labels, limits and feature claims.

- Copy commands, flags and output from the code or config that defines them. Do not retype them from memory.
- If two copies disagree, the code decides.
- If you cannot find evidence for a fact, leave it out. Do not guess, and do not describe planned or unreleased work.
- Put the evidence in the PR description (a table of fact and source works well), so a reviewer can check it.

## Page template

```md
---
title: Configure your instance
description: Set the environment variables your self-hosted instance needs.
sidebar_position: 2
last_reviewed: 2026-12-15
---

# Configure your instance

One sentence that says what this page helps you do.

## Prerequisites

- What the reader needs before starting. Leave the section out if there is nothing.

## 1. First step

Steps for a task, numbered in the heading. Sections with plain headings for reference pages.

## Next steps

- [Related page](./related-page.md) - one line on why to go there.
```

1. **Front matter**: `title`, `description`, `sidebar_position` and `last_reviewed`. The `description` is one sentence written from the page's own content; it shows in search results and link previews. See [Keeping pages current](#keeping-pages-current) for `last_reviewed`.
2. **H1**: exactly one, matching `title`.
3. **Intro**: one sentence directly under the H1.
4. **Prerequisites**: only when the reader needs something first.
5. **Steps or sections**: `##` and `###`, never skipping a level.
6. **Next steps**: the last section, with relative links to the pages a reader goes to next.

## Prose

- Second person, present tense: "You create a notebook", not "The user creates" or "We will create".
- Short sentences and short paragraphs. Plain and factual: no marketing tone, no hype words.
- ASCII only: `-` instead of dashes, straight quotes, `->` instead of arrows.
- No emoji in headings. Avoid them in body text too.
- Never write "coming soon" or list roadmap items. Document what ships today.

## UI labels and code

- Cite a UI label in bold, exactly as the code renders it, including case: select **New Chat**, then **Send Message**.
- Write a menu path in one bold span, separated by `>`: **Settings > Models**.
- Quote messages the product shows in straight double quotes: you see "Sign-ups are invite-only right now."
- Put commands, file names, env vars and values in code: `pnpm build`, `.env.selfhost`, `APP_URL`.
- Tag every code fence with a language (`bash`, `json`, `ts`, `yaml`, `text`).

## Links

- Link between docs pages with relative `.md` paths (`./page.md`, `../dir/page.md`).
- Link to repository files with `https://github.com/bike4mind/bike4mind/blob/main/<path>`.
- Do not link to GitHub issues or pull requests.
- Repository markdown files that cover a docs topic (for example `SELF_HOST.md` or `BIKE4MIND_CLI.md`) are short pointers to the docs page. Change the docs page, not the pointer.

## Keeping pages current

`last_reviewed` is the date (`YYYY-MM-DD`) someone last checked the whole page against the code and the product, under the evidence rule above.

- Set it only when you reviewed the whole page. Editing one line is not a review, and neither is a formatting or link fix.
- Never stamp a date on a page you did not review. A missing date is honest; a false one hides a stale page.
- Run `pnpm report:freshness` to list every page with its `last_reviewed` date (or `never`) and its last commit date, oldest first. Pages never reviewed, or last reviewed more than 6 months ago, are flagged (`--months <n>` changes the threshold, `--json` prints JSON).
- The report is not a CI gate. A monthly workflow (`.github/workflows/docs-freshness-report.yml`) posts it to one tracking issue and updates that issue in place.
- Page owners are the teams in `.github/CODEOWNERS`. Do not name people on pages.

## What CI checks

`pnpm check:content` runs `scripts/check-docs-content.mjs`, which fails a page that:

- has no front-matter `description`;
- contains "coming soon" (any case);
- has an emoji in a heading (code blocks are skipped);
- contains a sensitive shape, such as an account id, key, token, internal hostname or real email address (see [CLAUDE.md](./CLAUDE.md)).

For a verified false positive only, put `<!-- docs-guard-ignore-next-line -->` on the line directly above it.
