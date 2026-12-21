---
title: GitHub MCP Tools Reference
description: Complete reference for all 43 GitHub MCP tools available in Bike4Mind for AI-powered GitHub management
sidebar_position: 3
last_reviewed: 2026-12-16
tags: [github, mcp, tools, reference, api]
---

# GitHub MCP Tools Reference

This reference documents all 43 GitHub MCP tools available through the Bike4Mind integration, organized by category.

## Write actions need your confirmation

Tools that change something on GitHub (create, update, delete, merge, approve, add to a project) first return a preview. The preview asks you to click **Confirm** or **Cancel**, and the change is made only after you confirm. A confirmation expires after 15 minutes. The read-only tools run immediately.

## Selected repositories

In **Profile > Integrations > GitHub Integration** you can choose which repositories the tools may use. With none selected, all repositories your GitHub account can reach are available. A tool call for a repository outside your selection is refused, and `search_code` and `list_repositories` leave such repositories out of their results.

## User (1 tool)

| Tool | Description | Key Parameters |
|---|---|---|
| `current_user` | Get details about the authenticated GitHub user: login, name, email, bio, company, location, public repo count, followers and following | none |

## Issues (5 tools)

| Tool | Description | Key Parameters |
|---|---|---|
| `create_issue` | Create a new issue with title, body, labels, and assignees. Labels that do not exist in the repository are skipped. | `owner`, `repo`, `title`, `body`, `labels[]`, `assignees[]` |
| `update_issue` | Modify an issue's title, body, state (`open` or `closed`), labels, assignees, or type (Bug/Feature/Task). Labels and assignees you pass replace the existing ones. | `owner`, `repo`, `issue_number`, `title`, `body`, `state`, `labels[]`, `assignees[]`, `type` |
| `list_issues` | List repository issues filtered by state, labels, assignee, or type | `owner`, `repo`, `state`, `labels`, `assignee`, `type`, `per_page`, `page` |
| `get_issue` | Get an issue with its labels, assignees, milestone, type, comment count, and associated projects | `owner`, `repo`, `issue_number` |
| `create_issue_comment` | Add a comment to an existing issue | `owner`, `repo`, `issue_number`, `body` |

:::tip Issue Types
GitHub issue types (Bug, Feature, Task) belong to an organization. Use `list_org_issue_types` to see the available types before setting one.
:::

## Labels (4 tools)

| Tool | Description | Key Parameters |
|---|---|---|
| `create_label` | Create a label with a name, a 6-character hex color (without `#`), and an optional description of up to 100 characters | `owner`, `repo`, `name`, `color`, `description` |
| `update_label` | Rename a label or change its color or description | `owner`, `repo`, `current_name`, `new_name`, `color`, `description` |
| `delete_label` | Delete a label from a repository | `owner`, `repo`, `name` |
| `list_labels` | List the labels in a repository (100 per page by default) | `owner`, `repo`, `per_page`, `page` |

:::danger Destructive Action
`delete_label` removes the label from the repository. Check the preview before you confirm.
:::

## Search (1 tool)

| Tool | Description | Key Parameters |
|---|---|---|
| `search_code` | Search code using GitHub's code search query syntax | `query`, `per_page`, `page` |

Put any language or repository filter inside `query`. Example from the tool's own description: `useState in:file language:typescript repo:facebook/react`.

## Repositories (2 tools)

| Tool | Description | Key Parameters |
|---|---|---|
| `list_repositories` | List repositories you have access to, filterable by visibility and affiliation, sorted by `created`, `updated` (default), `pushed`, or `full_name` | `visibility`, `affiliation`, `sort`, `per_page`, `page` |
| `get_repository` | Get repository details: description, default branch, language, topics, license, stars, forks, open issues, and whether issues, projects, and the wiki are enabled | `owner`, `repo` |

## Branches (2 tools)

| Tool | Description | Key Parameters |
|---|---|---|
| `list_branches` | List branches with their protection status and head commit | `owner`, `repo`, `per_page`, `page` |
| `create_branch` | Create a new branch from a source branch (defaults to `main`). The branch name is validated. | `owner`, `repo`, `branch_name`, `from_branch` |

## File Contents (1 tool)

| Tool | Description | Key Parameters |
|---|---|---|
| `create_or_update_file` | Create or update one file. If you omit `sha`, the tool looks up whether the file exists. The commit message can be at most 72 characters. | `owner`, `repo`, `path`, `content`, `message`, `branch`, `sha`, `committer`, `author` |

:::warning One File Per Commit
This tool creates one commit per file. For multi-file changes, each file requires a separate tool call and creates a separate commit.
:::

## Commits (2 tools)

| Tool | Description | Key Parameters |
|---|---|---|
| `list_commits` | View commit history, optionally filtered by branch or SHA, file path, or author | `owner`, `repo`, `sha`, `path`, `author`, `per_page`, `page` |
| `get_commit` | Get a commit with its author, stats, and the files changed with their patches | `owner`, `repo`, `ref` |

## Pull Requests (8 tools)

| Tool | Description | Key Parameters |
|---|---|---|
| `list_pull_requests` | List PRs filtered by state (default `open`), author, and labels | `owner`, `repo`, `state`, `author`, `labels[]`, `per_page`, `page` |
| `get_pull_request` | Get a PR with its branches, draft and merged state, mergeability, and counts of additions, deletions, changed files, comments, review comments, and commits | `owner`, `repo`, `pull_number` |
| `get_pull_request_files` | List the files changed in a PR with patches, additions, and deletions | `owner`, `repo`, `pull_number`, `per_page`, `page` |
| `get_pull_request_diff` | Get the raw unified diff for a PR. It fails for diffs that exceed GitHub's size limits. | `owner`, `repo`, `pull_number` |
| `create_pull_request` | Create a PR. Defaults to a draft against `main`. If a PR already exists for the same branches, the tool returns it instead of creating another. | `owner`, `repo`, `title`, `body`, `head`, `base`, `draft`, `maintainer_can_modify` |
| `update_pull_request` | Update a PR's title, body, state (`open` or `closed`), base branch, draft status, or maintainer permissions | `owner`, `repo`, `pull_number`, `title`, `body`, `state`, `base`, `draft`, `maintainer_can_modify` |
| `merge_pull_request` | Merge a PR with `merge` (default), `squash`, or `rebase`, with an optional custom commit title and message and an optional head SHA check | `owner`, `repo`, `pull_number`, `merge_method`, `commit_title`, `commit_message`, `sha` |
| `search_pull_requests` | Search PRs by state (`open`, `closed`, `merged`, `all`), closed-since date, author, labels, and sort order | `owner`, `repo`, `state`, `since`, `author`, `labels[]`, `sort`, `order`, `per_page`, `page` |

## Reviews (3 tools)

| Tool | Description | Key Parameters |
|---|---|---|
| `create_review` | Create a review (`APPROVE`, `REQUEST_CHANGES`, or `COMMENT`) with optional inline comments on specific lines | `owner`, `repo`, `pull_number`, `event`, `body`, `comments[]`, `commit_id` |
| `approve_pr` | Approve a pull request with an optional message | `owner`, `repo`, `pull_number`, `body` |
| `request_changes` | Request changes with a required explanation and optional inline comments | `owner`, `repo`, `pull_number`, `body`, `comments[]` |

## Projects v2 (5 tools)

| Tool | Description | Key Parameters |
|---|---|---|
| `list_org_projects` | List the GitHub Projects v2 of an organization (20 per request by default, up to 100) | `org`, `first`, `after` |
| `list_project_fields` | List a project's fields (Status, Priority, Size, and so on) with their available options | `project_id`, `first` |
| `get_project_item` | Get an issue as a project item with its field values. Scans up to 1,000 project items. | `project_id`, `issue_node_id` |
| `add_issue_to_project` | Add an issue to a project. Required before updating project fields. | `project_id`, `issue_node_id` |
| `update_project_item_fields` | Update several fields at once on a project item (single-select, text, number, date, iteration) | `project_id`, `item_id`, `updates[]` |

Project IDs start with `PVT_`. Issue node IDs start with `I_`; `get_issue` returns an issue's node ID.

:::tip Projects v2 Workflow
To update an issue's project fields: (1) `add_issue_to_project` first, then (2) `update_project_item_fields`. You cannot update fields on an issue that isn't in the project.
:::

## Milestones (4 tools)

| Tool | Description | Key Parameters |
|---|---|---|
| `create_milestone` | Create a milestone with a title, description, due date (ISO 8601), and state | `owner`, `repo`, `title`, `description`, `due_on`, `state` |
| `update_milestone` | Update a milestone's title, description, due date, or state. Can reopen a closed milestone. | `owner`, `repo`, `milestone_number`, `title`, `description`, `due_on`, `state` |
| `list_milestones` | List milestones filtered by state (default `open`) and sorted by `due_on` or `completeness`, with a progress percentage | `owner`, `repo`, `state`, `sort`, `direction`, `per_page`, `page` |
| `close_milestone` | Close a milestone. Use `update_milestone` with `state="open"` to reopen it. | `owner`, `repo`, `milestone_number` |

## Workflows / GitHub Actions (4 tools)

| Tool | Description | Key Parameters |
|---|---|---|
| `list_workflow_runs` | List GitHub Actions runs filtered by branch, status, or trigger event (10 per page by default). Includes associated PRs. | `owner`, `repo`, `branch`, `status`, `event`, `per_page`, `page` |
| `get_workflow_run_details` | Get a run with its jobs and steps and a failure summary | `owner`, `repo`, `run_id` |
| `get_workflow_run_logs` | Get and summarize the logs for a run, 100 lines per job by default. For a failed run, only failed jobs are included unless you set `failed_only` to false. | `owner`, `repo`, `run_id`, `max_lines`, `failed_only` |
| `get_job_logs` | Get logs for one job, optionally for one step. Returns the last 100 lines and summarizes errors by default. | `owner`, `repo`, `job_id`, `step_name`, `tail_lines`, `summarize_errors` |

## Issue Types (1 tool)

| Tool | Description | Key Parameters |
|---|---|---|
| `list_org_issue_types` | List the issue types (such as Bug, Feature, Task) available for an organization | `org` |

## Permissions Required

The tools use your GitHub OAuth connection, which requests the scopes listed in [GitHub Integration](./github-integration.md#permissions-and-scopes).

## Rate Limits

| API Type | Limit | Affected Tools |
|---|---|---|
| REST API | 5,000 requests/hour | Most tools |
| Search API | 30 requests/minute, 10 requests/minute for code search | `search_code` |
| GraphQL API | 5,000 points/hour | Projects v2 tools, draft PR conversion |

Source for the limits: GitHub's REST, search, and GraphQL rate limit documentation.

## Errors

When GitHub rejects a call, the tool returns GitHub's error message together with the HTTP status. GitHub answers an exceeded primary rate limit with `403` or `429`. `search_code` reports a rate limit as "GitHub API rate limit exceeded. Please wait a moment and try again."

## Related Documentation

- [GitHub Integration](./github-integration.md) - Setup and getting started
- [GitHub Webhooks](./github-webhooks.md) - Real-time event notifications
- [External Integrations Overview](./index.md) - All integrations at a glance
