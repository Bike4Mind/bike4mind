---
title: GitHub Integration
description: Connect GitHub to Bike4Mind for AI-powered repository management, issue tracking, and code search
sidebar_position: 1
last_reviewed: 2026-12-16
tags: [github, integration, oauth, mcp]
---

# GitHub Integration

Connect your GitHub account to Bike4Mind and let AI agents manage issues, review pull requests, search code, and monitor CI/CD workflows through natural conversation.

## Overview

With the GitHub integration, you can:

- **Search code** using GitHub's code search query syntax
- **Manage issues** - create, update, comment, and track issues with labels and milestones
- **Work with pull requests** - create, review, approve, request changes, and merge PRs
- **Browse repositories** - list repos, branches, and commits, and create or update files
- **Manage projects** - add issues to GitHub Projects v2, update field values
- **Monitor CI/CD** - view workflow runs, check job logs, diagnose failures
- **Organize work** - create labels and milestones, and set issue types

## Getting Started

### Step 1: Connect Your GitHub Account

1. Navigate to **Profile > Integrations** in Bike4Mind
2. In the **GitHub Integration** section, click **Connect with GitHub**
3. You'll be redirected to GitHub to authorize access
4. Review the requested permissions and authorize
5. You'll be redirected back to Bike4Mind, where the section shows **Connected** and your GitHub login

:::tip Organization Access
If you need access to organization repositories, your GitHub account needs the necessary organization membership. When an organization restricts OAuth app access, members can request owner approval for an app, and the organization's owners are notified of the request ([GitHub documentation](https://docs.github.com/en/organizations/managing-oauth-access-to-your-organizations-data/about-oauth-app-access-restrictions)).
:::

### Step 2: Choose Repositories (optional)

Once connected, the section lists your repositories under **Select Repositories for Integration**. Select the repositories AI tools may use and click **Save Selection**. With none selected, all repositories are available.

### Step 3: Start Using GitHub Tools

Once connected, AI agents can access your GitHub data. Simply ask in a conversation:

- *"Search for authentication-related code in our frontend repo"*
- *"Create an issue for the login bug we discussed"*
- *"Show me the failing CI workflow on the main branch"*
- *"List open PRs that need review"*

Actions that change something on GitHub show a preview first, and run only after you click **Confirm**.

To disconnect, click **Disconnect** in the same section. **Manage on GitHub** opens your GitHub authorized applications settings.

## Key Features

### Issue Management

| Action | What It Does | Example Prompt |
|---|---|---|
| Create issue | Opens a new issue with title, body, labels, assignees | *"Create an issue titled 'Fix login timeout' with bug label"* |
| Update issue | Modifies title, body, state, labels, assignees, type | *"Close issue #42 and add the 'resolved' label"* |
| List issues | Filters by state, labels, assignee, or type | *"Show open bugs assigned to me"* |
| Get issue details | Retrieves an issue with labels, milestone, and projects | *"Get details on issue #123"* |
| Comment on issue | Adds a comment to an existing issue | *"Comment on issue #42 with our findings"* |

### Pull Request Workflows

| Action | What It Does | Example Prompt |
|---|---|---|
| List PRs | Filter by state, author, labels | *"Show open PRs in the frontend repo"* |
| Get PR details | View branches, mergeability, and change counts; fetch the files or the diff separately | *"Show me the changes in PR #55"* |
| Create PR | Open a new PR with title, body, head/base branches (draft by default) | *"Create a draft PR from feature-branch to main"* |
| Review PR | Approve, request changes, or comment with inline notes | *"Approve PR #55 with a note about the API change"* |
| Merge PR | Merge with configurable method (merge/squash/rebase) | *"Squash merge PR #55"* |

### Code Search

Search code with GitHub's search syntax, within the repositories you selected:

- *"Search for 'useAuth' in TypeScript files"*
- *"Find all API route handlers in the server package"*
- *"Search for TODO comments in the frontend repo"*

### GitHub Projects v2

| Action | What It Does |
|---|---|
| List projects | List an organization's Projects v2, a page at a time |
| List fields | See project fields (Status, Priority, Size, etc.) with available options |
| Get project item | View an issue's project field values |
| Add to project | Add an issue to a project (required before updating fields) |
| Update fields | Set Status, Priority, Size, and other fields on project items |

### CI/CD Monitoring

| Action | What It Does |
|---|---|
| List workflow runs | View recent runs filtered by branch, status, or trigger |
| Get run details | See jobs and steps with failure summaries |
| Get run logs | Summarize the logs of a run, with error extraction |
| Get job logs | View logs for a specific job with optional step filtering |

## Permissions and Scopes

The GitHub OAuth integration requests the following scopes:

| Scope | Purpose (GitHub's description) |
|---|---|
| `repo` | Full access to public and private repositories, including read and write access to code |
| `read:org` | Read-only access to organization membership, organization projects, and team membership |
| `read:user` | Read a user's profile data |
| `project` | Read and write access to user and organization projects |
| `user:email` | Read access to a user's email addresses |

Source: [GitHub OAuth scopes](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps).

## Rate Limits

GitHub enforces these limits on the connected account:

| Type | Limit |
|---|---|
| Authenticated REST API | 5,000 requests/hour |
| Search API | 30 requests/minute; 10 requests/minute for code search |
| GraphQL API (Projects v2) | 5,000 points/hour |

GitHub answers an exceeded primary REST limit with `403` or `429`. Wait for the limit to reset or reduce request frequency.

## Known Limitations

- **GitHub Enterprise Server**: the integration connects to github.com and api.github.com; there is no setting for another host
- **File creation** is limited to one file per commit (no multi-file commits)
- **Large diffs** may fail if the diff exceeds GitHub's size limits; use the changed-files tool instead
- **Draft PR conversion** uses the GraphQL API, which has its own rate limit
- **Projects v2** tools scan up to 1,000 items per project when looking up an issue

## Troubleshooting

For common issues, see the [Troubleshooting Guide](./troubleshooting.md#github).

**Quick fixes:**

- **Cannot access a repository** - Confirm the repository is included in your **Select Repositories for Integration** selection, and that you have access to it on GitHub
- **Organization resources unavailable** - Request owner approval for the OAuth app in the organization
- **Rate limit exceeded** - Wait for the limit to reset

## Related Documentation

- [GitHub Webhooks](./github-webhooks.md) - Set up real-time event notifications
- [GitHub MCP Tools Reference](./github-mcp-tools.md) - Complete tool documentation
- [GitHub Slack Notifications](../github-slack-notifications.md) - Get GitHub events in Slack DMs
- [External Integrations Overview](./index.md) - All integrations at a glance
