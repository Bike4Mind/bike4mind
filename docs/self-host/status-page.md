# Status page

A self-host can serve a public status page at `/status` from its own app, with no extra service. It shows the same components, incidents and uptime history as a hosted status site, and it is readable without signing in, including while the instance is in maintenance mode.

## Turn it on

Two admin settings control it (Admin > Settings, group Admin):

1. **Status Page Checks** (`statusPageEnabled`): runs the checks. On a self-host the worker ticks on a schedule, probes the components, and publishes a snapshot. History accumulates while this is on.
2. **Status Page Public** (`statusPagePublicEnabled`): serves the page and its files. While it is off, `/api/status/*` answers 404.

Turn on both, wait one tick (a few minutes), then open `https://your-app.example.com/status`.

## What is served

The page reads these anonymous, read-only files:

| URL                                             | Content                            |
| ----------------------------------------------- | ---------------------------------- |
| `/api/status/summary.json`                      | Current state of every component   |
| `/api/status/status.json`                       | A small machine-readable indicator |
| `/api/status/incidents.json`                    | Incident index                     |
| `/api/status/incident-<id>.json`                | One incident with its updates      |
| `/api/status/uptime.json`                       | Daily uptime for the last 90 days  |
| `/api/status/archive-<year>.json`               | Older incidents by year            |
| `/api/status/feed.atom`, `/api/status/feed.rss` | Incident feeds                     |

Only GET and HEAD are accepted. The route returns a fixed error body and never error text. Each instance keeps a copy of each file in memory and re-reads it from the database at most every 10 seconds, giving up on a read after about 2.5 seconds. Feeds are built from the stored incident files and rebuilt only when those change.

## Pages

- `/status`: current state, active incidents, component groups with uptime bars.
- `/status/history`: past incidents.
- `/status/incidents/<id>`: one incident.

Links that older QA tooling sent to `/status?product=...`, `/status/runs/<id>` and `/status/tests/<key>` still go to the admin QA pages.

## An external status site

To host the page elsewhere, set `STATUS_PAGE_URL` on the server (a bare `https` origin such as `https://status.example.com`) and `NEXT_PUBLIC_STATUS_PAGE_URL` at build time to the same value. The app then answers `/api/status/*` with 404 and sends `/status`, `/status/history` and `/status/incidents/<id>` to that site. Incident links in feeds and notifications point at it too.

## It shares the app's fate

The in-app page is served by the app and reads the same database. If the app or Mongo is down, so is the page. The page copes with what it can:

- If the database stops answering, the app keeps serving its last copy of each file for up to 15 minutes. Because the snapshot carries the time of the last check, the page shows "delayed" first. After 15 minutes without a successful read the route answers 503 and the page shows "unavailable", never a green state.
- If the app itself is down, nothing answers.

For an outage signal that does not depend on the app, run an external checker (for example your uptime monitor or a cron on another host) against `https://your-app.example.com/api/health` and alert from there. Use a separate status site (see above) if you need a page that stays up when the app is down.
