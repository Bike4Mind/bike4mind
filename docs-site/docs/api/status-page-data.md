---
title: Status page data format
description: The public JSON files behind the Bike4Mind status page, their fields, how to tell fresh data from stale data, and how to read them from a script or monitor.
sidebar_position: 11
last_reviewed: 2026-12-16
---

# Status page data format

These files are not part of the Bike4Mind API. They are not in the [API reference](https://app.bike4mind.com/api/v1/docs), they need no API key, and the API's [shared conventions](./reference.md) do not apply to them.

The status page is rendered from a small set of public, read-only JSON files. You can read the same files from a script, a monitor or a dashboard. Files are served from `/api/status/<file>` on the app. The examples use `https://app.example.com` as the base URL; use your deployment's base URL.

Every JSON file except `status.json` carries `schemaVersion`, currently `1`. Parse defensively: a newer publisher can add fields, so ignore keys you do not know instead of failing on them.

## Files

| File                    | What it holds                                                                    |
| ----------------------- | -------------------------------------------------------------------------------- |
| `summary.json`          | Overall state, every component, active incidents and upcoming maintenance.       |
| `status.json`           | A short indicator document for tools that only need one overall value.           |
| `incidents.json`        | The incident index: open entries and any that ended inside the last 90 days.     |
| `incident-<id>.json`   | One incident with every update and its postmortem.                               |
| `archive-<year>.json`   | Incidents and maintenance that started in that year, as index rows.              |
| `uptime.json`           | Per-day state and uptime for each probed component over the last 90 days.        |
| `feed.atom`, `feed.rss` | Atom and RSS feeds of incident updates, see [Feeds](#feeds).                     |

The files are public and need no sign-in. They accept `GET` and `HEAD` only; any other method answers `405`. Responses carry an `ETag`, so send `If-None-Match` to get a `304` when nothing changed.

The route answers `404` when the status page is turned off for the deployment, or when the deployment sends readers to a separate status site. When the stored data cannot be read and no recent copy is available, it answers `503` with a fixed error body. Treat `503` as "status data unavailable", never as healthy.

## Read the overall state

```bash
curl https://app.example.com/api/status/status.json
```

```json
{
  "page": {
    "name": "Example Status",
    "url": "https://app.example.com/status",
    "updated_at": "2026-01-15T10:30:00Z"
  },
  "status": {
    "indicator": "none",
    "description": "All systems operational"
  }
}
```

`indicator` is one of `none`, `minor`, `major` or `critical`. The description that goes with each value:

| `indicator` | `description`          |
| ----------- | ---------------------- |
| `none`      | All systems operational |
| `minor`     | Degraded performance   |
| `major`     | Partial system outage  |
| `critical`  | Major system outage    |

When the overall state is unknown, `indicator` is `minor` and `description` is `Status unknown`. An unknown state looks like a minor degradation here. To tell it apart, check for the description `Status unknown`, or read `overall.state` in `summary.json`. Treat it as "do not trust this value", not as an outage.

## Summary

`summary.json` is the file the status page itself renders.

```json
{
  "schemaVersion": 1,
  "seq": 1042,
  "generatedAt": "2026-01-15T10:30:00Z",
  "probesAsOf": "2026-01-15T10:29:40Z",
  "probesTrigger": "scheduled",
  "staleAfterSeconds": 240,
  "hardStaleAfterSeconds": 900,
  "page": {
    "title": "Example Status",
    "appUrl": "https://app.example.com",
    "linkHosts": ["example.com"],
    "supportEmail": "support@example.com"
  },
  "overall": { "state": "operational", "notice": null },
  "groups": [{ "slug": "core", "name": "Core", "order": 1 }],
  "components": [
    {
      "slug": "web-app",
      "name": "Web app",
      "order": 1,
      "group": "core",
      "state": "operational",
      "baseState": "operational",
      "monitoring": "probed",
      "autoDetected": true,
      "externallyMonitored": false,
      "maintenance": null,
      "vendor": null,
      "children": []
    }
  ],
  "activeIncidents": [],
  "upcomingMaintenance": [],
  "moreActiveIncidents": 0,
  "breakglassAppliedSeq": 0,
  "externalIgnoredUntil": null
}
```

`breakglassAppliedSeq` and `externalIgnoredUntil` describe manual overrides and are only useful when you are debugging the publisher.

### Top-level fields

| Field                   | Type               | Meaning                                                                                 |
| ----------------------- | ------------------ | --------------------------------------------------------------------------------------- |
| `seq`                   | integer            | Increases with each published snapshot.                                                 |
| `generatedAt`           | timestamp          | When the file was built.                                                                |
| `probesAsOf`            | timestamp          | When the health checks behind it last ran.                                              |
| `probesTrigger`         | string or `null`   | `scheduled` or `manual`.                                                                |
| `staleAfterSeconds`     | integer            | Age after which the data counts as delayed.                                             |
| `hardStaleAfterSeconds` | integer            | Age after which the data must not be shown as healthy.                                  |
| `page`                  | object             | `title`, `appUrl`, `linkHosts` (hosts links in incident text may point to) and `supportEmail` (nullable). |
| `overall`               | object             | `state`, and `notice`, which is `offline` or `null`.                                    |
| `groups`                | array              | `slug`, `name` and `order` for each component group.                                    |
| `components`            | array              | Every component, see below.                                                             |
| `activeIncidents`       | array              | Open incidents and maintenance in progress, with their latest updates.                |
| `upcomingMaintenance`   | array              | Scheduled maintenance that starts within the next 7 days.                               |
| `moreActiveIncidents`   | integer            | How many open incidents are not listed in `activeIncidents`.                            |

### Components

| Field                 | Type             | Meaning                                                                                  |
| --------------------- | ---------------- | ---------------------------------------------------------------------------------------- |
| `slug`                | string           | Stable id: lowercase letters, digits and hyphens, starting with a letter, 3 to 41 characters. |
| `name`, `order`       | string, integer  | Display name and sort position.                                                          |
| `description`         | string, `null` or absent | Up to 200 characters.                                                                    |
| `group`               | string           | The `slug` of its group. Child components do not repeat it.                              |
| `state`               | string           | The state shown on the page.                                                             |
| `baseState`           | string           | The state before incidents and maintenance are applied.                                  |
| `monitoring`          | string           | `probed`, `manual` or `vendor`.                                                          |
| `autoDetected`        | boolean          | `true` for a probed component whose partial or major outage came straight from health checks, with no incident changing it. |
| `externallyMonitored` | boolean          | An outside check also watches this component.                                            |
| `maintenance`         | object or `null` | `incidentId` and `endsAt` while the component is in maintenance.                         |
| `vendor`              | object or `null` | For a component that depends on a third-party service: its `statusPageUrl` and the last `upstream` reading (`indicator` and `checkedAt`). |
| `children`            | array            | Child components, with the same fields except `group` and `children`.                    |

Component `state` is one of `operational`, `degraded`, `partial_outage`, `major_outage` or `unknown`.

### Tell fresh data from stale data

Measure the age of the health observations using your own clock and `probesAsOf`: `(now - probesAsOf) / 1000` seconds. `generatedAt` is when the file was built, not when those observations were made. Republishing a summary can advance `generatedAt` without refreshing `probesAsOf`.

- Up to and including `staleAfterSeconds`: the observations are current.
- Older than `staleAfterSeconds`: the observations are delayed. Show or log that they are delayed.
- Older than `hardStaleAfterSeconds`: do not treat the data as healthy. A monitor should alert on a missing or stale summary instead of on its last good value.

For example, a summary built now with `probesAsOf` one hour ago is hard-stale when `hardStaleAfterSeconds` is `900`, even though its publication time is recent. The status page allows up to 60 seconds of future clock skew; observations farther in the future are not current.

`overall.notice` is `offline` while the deployment's server status is set to offline, which shows non-admins its coming-soon page. Never infer "all clear" from a stale file.

## Incidents

An incident has the same head fields wherever it appears.

| Field                                       | Type              | Meaning                                                                                  |
| ------------------------------------------- | ----------------- | ---------------------------------------------------------------------------------------- |
| `id`                                        | string            | 10 lowercase letters and digits. It is random and carries no time information.           |
| `kind`                                      | string            | `incident` or `maintenance`.                                                             |
| `title`                                     | string            | 1 to 120 characters.                                                                     |
| `status`                                    | string            | For an incident: `investigating`, `identified`, `monitoring` or `resolved`. For maintenance: `scheduled`, `completed` or `cancelled`. |
| `impact`                                    | string            | `none`, `minor`, `major` or `critical`.                                                  |
| `components`                                | array             | Affected components: `slug` and `impact` (`degraded`, `partial_outage` or `major_outage`). |
| `startedAt`, `updatedAt`                    | timestamp         | When it began and when it last changed.                                                  |
| `resolvedAt`                                | timestamp or `null` | When it ended.                                                                         |
| `scheduledStartAt`, `scheduledEndAt`        | timestamp or `null` | The window of a maintenance entry.                                                     |
| `completedEarlyAt`                          | timestamp or `null` | When maintenance finished before `scheduledEndAt`.                                     |
| `updateCount`                               | integer           | Number of updates posted.                                                                |

A `status` that does not belong to the entry's `kind` is invalid.

Entries in `summary.json` add `latestUpdates`: up to 3 updates per incident, with bodies cut to 1,000 characters. When the summary grows too large, the publisher shrinks it in steps: 1 update per incident, bodies cut to 280 characters, at most 5 upcoming maintenance entries, then at most 20 active incidents (see `moreActiveIncidents`). Check an update's `truncated` flag. The index in `incidents.json` and the rows in `archive-<year>.json` have the head fields only.

### Incident files

`incident-<id>.json` holds the full history:

```json
{
  "schemaVersion": 1,
  "generatedAt": "2026-01-15T11:00:00Z",
  "incident": {
    "id": "a1b2c3d4e5",
    "kind": "incident",
    "title": "Elevated error rates",
    "status": "resolved",
    "impact": "minor",
    "components": [{ "slug": "web-app", "impact": "degraded" }],
    "startedAt": "2026-01-15T10:00:00Z",
    "resolvedAt": "2026-01-15T10:45:00Z",
    "scheduledStartAt": null,
    "scheduledEndAt": null,
    "completedEarlyAt": null,
    "updatedAt": "2026-01-15T10:45:00Z",
    "updateCount": 1,
    "updates": [
      {
        "id": "u_9f8e7d6c",
        "at": "2026-01-15T10:45:00Z",
        "status": "resolved",
        "body": "The fix is deployed and error rates are back to normal.",
        "edited": false,
        "truncated": false
      }
    ]
  },
  "postmortem": null
}
```

Each update has `id` (`u_` followed by letters, digits, `_` or `-`), `at`, `status`, `body` (up to 4,000 characters), `edited` and `truncated`. `truncated` is `true` when the body was shortened to fit its limit.

`postmortem` is `null` until one is published. Once it is, it has `url` (https or `null`), `body` (up to 20,000 characters or `null`) and `publishedAt`.

### Incident index and archive

`incidents.json` lists open entries and any that ended inside the last 90 days:

```json
{
  "schemaVersion": 1,
  "seq": 1042,
  "generatedAt": "2026-01-15T10:30:00Z",
  "windowDays": 90,
  "incidents": []
}
```

`archive-<year>.json` has `schemaVersion`, `year` and an `incidents` array of the same rows, for the entries that started in that year.

## Uptime

`uptime.json` covers the last 90 days:

```json
{
  "schemaVersion": 1,
  "generatedAt": "2026-01-15T10:30:00Z",
  "from": "2025-10-18",
  "to": "2026-01-15",
  "components": [
    {
      "slug": "web-app",
      "uptime": 0.99987,
      "days": [["o", 10000, 0, 0], ["m", 9930, 10, 1]]
    }
  ]
}
```

`uptime` is a fraction from 0 to 1, or `null` when there is no data. It is floored to five decimals, so it is `1` only when downtime was exactly zero.

Each entry in `days` is a four-item array, oldest day first:

| Position | Meaning                                                              |
| -------- | -------------------------------------------------------------------- |
| 0        | Day code, see below.                                                 |
| 1        | Uptime for the day in basis points (0 to 10000), or `null` for no data. |
| 2        | Downtime in minutes. Major outage time counts in full, partial outage time at 30%, degraded time not at all. |
| 3        | Number of incidents that touched the day.                            |

| Code | Meaning              |
| ---- | -------------------- |
| `o`  | Operational          |
| `d`  | Degraded             |
| `p`  | Partial outage       |
| `m`  | Major outage         |
| `x`  | Maintenance          |
| `n`  | No data              |

## Formats and values

- Timestamps are UTC ISO 8601 with a trailing `Z`, for example `2026-01-15T10:30:00Z`. Days are `YYYY-MM-DD`.
- Component states: `operational`, `degraded`, `partial_outage`, `major_outage`, `unknown`.
- Overall impact: `none`, `minor`, `major`, `critical`.
- Vendor indicator: `none`, `minor`, `major`, `critical`, `unknown`.

## Feeds

Two feeds list incident and maintenance updates:

```bash
curl https://app.example.com/api/status/feed.atom
curl https://app.example.com/api/status/feed.rss
```

- Each entry is one published update, or one postmortem. An entry's title has the incident title, the status and the time in UTC, prefixed with the impact (for example `[minor]`) when the impact is not `none`.
- Entries are newest first. A feed holds at most 50 entries, built from the 20 most recently updated incidents.
- Each entry has a stable id: the incident permalink followed by `#` and the update id, or `#postmortem`. Readers can rely on it to avoid showing an entry twice.
- Entry bodies are HTML rendered from the update text. Links are limited to the hosts listed in `page.linkHosts` in the summary, and a `mailto:` link to `page.supportEmail`.
- The feed's own timestamp is the time of its newest entry, so an unchanged feed returns identical bytes. An empty feed uses the time the incident index was built.
- Feeds are served as `application/atom+xml` and `application/rss+xml`, and may be cached for up to a minute.

## Next steps

- [API errors](./errors.md) for the error conventions of the rest of the API.
- [Common issues](../features/common-issues.md) for what to check before reporting a problem.
