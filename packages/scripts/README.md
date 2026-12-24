# Daily Analytics Report Script (Local Testing)

## Prerequisites

- Node.js 24 or later
- MongoDB running locally with replica set
- pnpm installed (`npm install -g pnpm`)

## Setup Steps

### Install project dependencies

From the root of the repository (lumina5):

```bash
pnpm install
```

### Configure environment variables

Make sure you have a `.env` file in the lumina5 directory with these variables:

```env
MONGODB_URI=mongodb://localhost:27017/groktool?replicaSet=rs0&directConnection=true
STAGE=development
DEBUG=true  # For local testing
APP_NAME=Bike4Mind  # Your application name
NEXT_PUBLIC_APP_NAME=Bike4Mind  # For client-side usage
```

## Running the Script

### Generate and Preview Report

From the lumina5 directory:

```bash
# Make sure you're in the lumina5 directory
cd path/to/lumina5

# Run the script in debug mode for today's report (shows only formatted message)
DEBUG=true npx tsx b4m-core/packages/core/scripts/generateUserReport.ts

# Run with verbose mode to see raw data and API responses
DEBUG=true npx tsx b4m-core/packages/core/scripts/generateUserReport.ts --verbose

# Run the script for a specific date
DEBUG=true npx tsx b4m-core/packages/core/scripts/generateUserReport.ts --date="2024-12-12"

# Run the script for a date range
DEBUG=true npx tsx b4m-core/packages/core/scripts/generateUserReport.ts --startDate="2024-12-01" --endDate="2024-12-12"

# Run the script for last N days
DEBUG=true npx tsx b4m-core/packages/core/scripts/generateUserReport.ts --days=7  # Last 7 days
```

## Debug Mode

Debug mode (`DEBUG=true`) is required for local testing because:

- It prevents accidentally sending messages to Slack
- It prints the formatted message to your terminal
- It helps verify the report formatting

## Script Options

```bash
Options:
  --date        Generate report for a specific date (YYYY-MM-DD)
  --startDate   Start date for date range (YYYY-MM-DD)
  --endDate     End date for date range (YYYY-MM-DD)
  --days        Generate reports for last N days
  --verbose     Show raw data and API responses (default: false)
  --debug       Run in debug mode (default: false)
```

## Expected Output

### Default Output (Debug Mode)

``` markdown
📈 Daily Analytics Report - Bike4Mind
Generated for December 12, 2024 at 7:54 AM CT
───────────────────────────

⚡ Core Engagement Metrics
🔥 Highest Growth: Prompt Heard
• Last 24h: `52` events
• This Week: `450` vs `391` last week ⬆️ (+15%)
• This Month: `1,850` vs `1,516` last month ⬆️ (+22%)

📊 Core KPIs (7-day trailing)
• Prompt Heard: `450` ⬆️ (+15%)
• New Users: `28` ⬆️ (+5%)
• Notebooks: `89` ⬇️ (-2%)
• Files: `32` ⬆️ (+8%)

👥 User Activity (Last 7 Days)
• Total Users: `145`
• Internal: `28` @milliononmars.com
• External: `117` other domains

🏆 Top External Users by Activity
1st sarah@company.com: `45` interactions
```

### Verbose Mode Output

In addition to the formatted message above, you'll also see:

#### 1. Raw Analytics Data

```json
{
  "metrics": {
    "Prompt Heard": {
      "last24h": 52,
      "weeklyTotal": 450,
      "lastWeekTotal": 391,
      "monthlyTotal": 1850,
      "lastMonthTotal": 1516,
      "weekOverWeekChange": 15,
      "monthOverMonthChange": 22
    }
  },
  "userActivity": {
    "totalUniqueUsers": 145,
    "internalUsers": 28,
    "externalUsers": 117,
    "topUsers": [
      {
        "email": "sarah@company.com",
        "interactions": 45
      }
    ]
  }
}
```

#### 2. API Response Data

```json
{
  "success": true,
  "statusCode": 200,
  "data": {
    // ... API response details
  }
}
```

## Troubleshooting

- If you get MongoDB connection errors, make sure your MongoDB replica set is running
- If you get module resolution errors:
  - Ensure you're running the command from the lumina5 directory
  - Try running `pnpm install` again to ensure all dependencies are installed
- If you get TypeScript errors, verify that `pnpm install` completed successfully
- If you get environment variable errors:
  - Make sure the `.env` file exists in the lumina5 directory
  - Verify that all required variables are set in the `.env` file
  - Try printing the environment variables: `cat .env`

---

# Agent Execute WebSocket Tester

End-to-end integration tester for the `agent_execute` WebSocket route. Automates login, session/quest creation, and the full WS protocol — no manual setup beyond a base URL and credentials.

Originally built for [PR #8191](https://github.com/MillionOnMars/lumina5/pull/8191) (Phase 2 PR 1: subagent execution + concurrent cap), but designed to be reusable for any future PR that touches this flow.

**Source:** [`testAgentExecuteWs.ts`](./testAgentExecuteWs.ts)

## What it tests

| Test | What it verifies |
|---|---|
| `basic` | Pre-fix regression: `start` → `execution_started` → `iteration_step` → `completed` |
| `delegate` | Subagent lifecycle: `subagent_started` → `subagent_iteration_step` → `subagent_completed`, with matching `childExecutionId` and credit rollup into the parent's `totalCreditsUsed` |
| `concurrent-cap` | Per-user concurrency cap of 3: 4th `start` returns `agent_error { reason: 'concurrent_limit' }` |

## Usage

Default: runs all three against the default test user (`test@test.com`).

```bash
# Against a PR preview env
pnpm --filter @bike4mind/scripts test:agent-execute-ws -- \
  --base-url=https://app.pr8191.preview.bike4mind.com

# Against staging
pnpm --filter @bike4mind/scripts test:agent-execute-ws -- \
  --base-url=https://app.staging.bike4mind.com

# Single test
pnpm --filter @bike4mind/scripts test:agent-execute-ws -- \
  --base-url=https://app.pr8191.preview.bike4mind.com basic
```

Or invoke `tsx` directly with env vars (handy from outside the workspace):

```bash
BASE_URL=https://app.pr8191.preview.bike4mind.com \
  EMAIL=test@test.com PASSWORD='Testing12345!' \
  tsx packages/scripts/testAgentExecuteWs.ts            # all
```

### CLI flags / env vars

| Flag | Env var | Default | Notes |
|---|---|---|---|
| `--base-url=<url>` | `BASE_URL` | — | **Required.** Preview or staging URL. |
| `--email=<email>` | `EMAIL` | `test@test.com` | Test account; must NOT have MFA enforced. |
| `--password=<pw>` | `PASSWORD` | `Testing12345!` | |
| `--model=<id>` | `MODEL` | `gpt-5` | Model passed to `start`. |
| `--ws-url=<wss>` | `WS_URL` | (auto) | Skips the `/api/settings/serverConfig` lookup. |
| `--delegate-query=<q>` | `DELEGATE_QUERY` | bike-fact research prompt | Override the prompt used for `delegate` and `concurrent-cap` tests. |
| `--timeout=<ms>` | `TIMEOUT_MS` | `120000` | Per-event wait timeout. |
| `--quiet` | `QUIET=1` | off | Suppress per-event log lines. |
| (positional) | — | `all` | One of: `basic`, `delegate`, `concurrent-cap`, `all`. |

## Cost expectations

Roughly per full `all` run:

| Test | Approx credits |
|---|---|
| `basic` | ~3–10 |
| `delegate` | ~50–150 (1–2 subagents) |
| `concurrent-cap` | ~30–80 (3 subagents launched, executions aborted shortly after) |

The `concurrent-cap` test aborts the 3 long-running parents as soon as the 4th's verdict arrives, so runaway billing is bounded. Real numbers depend on the model.

## Adding a new test

1. Add a function `testFoo(ctx: Ctx): Promise<void>` near the existing tests.
2. Use `ctx.token`, `ctx.wsUrl`, and the helpers (`createSession`, `createQuest`, `openSocket`, `send`, `startMsg`).
3. Use `sock.waitFor(predicate, label, timeoutMs)` for event-driven waits — it replays already-received events and resolves the moment a match arrives.
4. Throw `SkipError` to mark the test as `SKIP` instead of `FAIL` (e.g., for non-deterministic conditions like "parent didn't choose to delegate").
5. Register it in the `TESTS` map and the `CliArgs['test']` union.

## Known caveats

- **`concurrent-cap` is timing-sensitive.** The cap relies on parents staying in `running` status long enough for the 4th's `countActiveByUserId` query to see count=3. The default delegate query asks for 5 facts with sources to keep the subagent busy ~10–15s. Custom prompts that finish faster may make the test flaky.
- **`delegate` is best-effort.** If the parent agent decides to answer directly without delegating, the test marks itself `SKIP` rather than `FAIL`. Adjust `--delegate-query` if needed.
- **MongoDB inspection is out of scope.** The script prints the exact `db.agentExecutions.findOne(...)` queries to run for parent/child linkage and credit-rollup verification — these need direct DB access.
- **MFA test users.** The script fails fast if the test user has MFA configured. Use a non-MFA account for automated testing.

## Seed a preview's admin settings

A fresh preview never receives sensitive admin settings from staging (the preview data sync skips
them), so provider-key-gated tools start out unavailable. `preview:seed-settings` fills them in from
your shell environment in one command:

```bash
pnpm --filter @bike4mind/scripts preview:seed-settings --pr 1234 --dry-run
pnpm --filter @bike4mind/scripts preview:seed-settings --pr 1234
```

- **Target:** `--pr <N>`, `--stage pr<N>` or `--stage opti<N>`. Anything that is not exactly `pr<N>` or
  `opti<N>` (staging, production, a typo) is refused before any network call.
- **Write path:** the admin `PUT /api/settings/update` route, so each value is schema-validated,
  encrypted at rest, audited and cache-invalidated exactly as an admin save from the UI. It needs no
  `sst shell`, AWS session or database access.
- **Auth:** `B4M_PREVIEW_ADMIN_TOKEN` (an admin bearer token on that preview), or
  `E2E_CLEANUP_SECRET`, with which the script mints a throwaway emailless `settings:manage` delegate
  (`qa-settings-seed-*-e2e`) for the run.
- **Values come only from env vars**, never from flags, and are never printed. `--help` lists the
  env var -> setting table (for example `OPENAI_API_KEY -> openaiDemoKey`,
  `FIRECRAWL_API_KEY -> FirecrawlApiKey`, `OPENWEATHER_API_KEY -> OpenWeatherKey`). An unset env var
  is reported as `skipped`, not an error.
- **Idempotent:** each setting reports `set`, `unchanged` or `skipped`. A secret counts as unchanged
  when its stored last 4 characters match; pass `--force` to re-send secrets anyway. `--only` takes a
  comma-separated list of setting keys.
- Other Lambda instances cache settings for up to 5 minutes, so a new key can take that long to show
  up everywhere.

## Signup baseline and census

`report:signup-baseline` is a read-only operator query pack. It emits JSON with signup and
first-message counts, first-notebook sends, D7+ activity, signup-path breakdowns, Wilson 95%
intervals, recorded signup grants, and a first-day event timeline per external account.
Signup paths come from `acquisition.signupMethod`; missing consented acquisition data is reported
as unknown rather than inferred from linked OAuth providers.
Accounts without any activity stay in the signup denominator. Admins, flagged synthetic accounts, configured staff domains
and test-email matches use the same exclusion functions as `report:external-active-users`.
Staff domains are required; a missing configuration aborts the baseline instead of including staff.

Run inside an SST shell with the agreed post-fix cutoff, retaining the JSON in private storage:

```sh
NEXT_PUBLIC_INTERNAL_STAFF_DOMAINS=staff.example.org \
  pnpm exec sst shell --stage production \
  pnpm --filter @bike4mind/scripts report:signup-baseline \
  --since 2026-10-20T00:00:00Z --until 2026-10-27T00:00:00Z
```

The dates above are examples, not an agreed production baseline. The signup window is
`[since, until)`. `until` defaults to now; use explicit cutoffs for comparisons. D7+ is activity
on or after UTC signup day + 7 through the last completed UTC day, among accounts old enough
to observe that day. It is distinct from the exact-day D7 shown by the external activity report.
Activity means successful usage events, original message attempts (including failed sends),
or non-API agent activity. Logins and navigation events appear in the census timeline but do
not count toward D7+ retention. Treat this definition as the post-fix baseline; exact comparison
with older published numbers requires their original query definitions.
A cohort can gain first messages and D7+ returners as observation time grows; compare cohorts
with equivalent follow-up. Counts are descriptive, with cohort/path mix and concurrent changes
printed as caveats. Do not attribute changes in retention to a rollout from these counts alone.

Starting balances were not historically snapshotted. They are explicitly unknown. The pack
separately groups known signup grants recorded in the first 24 hours by signup path, using
`verify-grant:` and legacy `otc-register-grant:` transaction ids. Missing evidence is unknown,
not zero; a later backfill cannot rewrite the observed first-day grant. This does not reconstruct
balances from today's balance, infer unrecorded grants or prove that a grant reached the account.

For the census, the first session is the earliest retained, non-API, non-cloned/forked notebook.
The timeline covers account creation and allowlisted product events, notebook creation and
original sent turns (including failed attempts) in the first 24 hours after signup (bounded by `until`). A first-session send
must belong to that first notebook within this window. Product events lack a reliable session
identifier, so their account-level window is explicit. Prompt/reply content, arbitrary event
metadata and notebook names are never projected or emitted. Emails are read only for exclusion
and never emitted. Missing telemetry, deleted
records and activity-source classification gaps are disclosed; FlowProgress history will need
wiring when that model exists.

- **Cron.** The production-only `signupBaselineReport` cron runs Mondays at 06:00 UTC after
  deployment, with the window ending at 00:00 UTC that day. It writes the summary and
  per-account census to its Lambda logs (kept for one week), never to Slack or a public artifact. Operators can find
  the function through the SST console and filter its logs on `signup-baseline`,
  `signup-baseline-census` or `signup-baseline-event`. Reports include user ids, so keep logs and
  CLI outputs private.
- **Configuration.** Set `SIGNUP_BASELINE_SINCE` at deploy time to the agreed post-fix signup
  start. Missing or invalid cutoffs fail before database access; there is no historical-window
  fallback. Set `ANALYTICS_TEST_PATTERN` at deploy time (or `--test-pattern` for a CLI run) to
  override the default test-email regex. Both cron and CLI require
  `NEXT_PUBLIC_INTERNAL_STAFF_DOMAINS`. No schedule or production query is executed by running
  tests. The trailing-90-day external signup count flags the 300- and 1,000-signup measurement
  thresholds, independently of the chosen baseline window.

## Signup cohort sweep

`report:signup-cohorts` is a read-only operator report of candidate signup groups. It reads stored
email domains, local-part shapes, signup times and signup ASN/datacenter metadata, optionally adds
precomputed domain facts, and writes a CSV. It performs no live DNS/RDAP lookups, database writes
or account actions. A shared signal is a review candidate, not evidence that an account is abusive.

Run inside an SST shell, keeping the CSV in private storage because it contains user ids and domains:

```sh
pnpm exec sst shell --stage staging \
  pnpm --filter @bike4mind/scripts report:signup-cohorts \
  --out signup-cohorts.csv \
  --since 2026-10-01T00:00:00Z --until 2026-10-26T00:00:00Z --max-users 2000
```

Use explicit UTC timestamps for the `[since, until)` signup window. Omitted date limits are
unbounded. `--max-users` reads only the earliest signups in the window (by `createdAt`, then id) and warns
when the cap is hit; it does not produce a random or complete sample of each domain. The example is a bounded staging run, not production tuning.
All tuning defaults are placeholders: set thresholds and shared-provider exclusions deliberately
before interpreting a report. `--help` lists every option. Without `--facts` or `--shapes`, only
stored signup ASN and time-window keys can link domains.

Optional `--facts domain-facts.json` accepts this shape; every fact field is optional:

```json
{
  "example.com": {
    "mxHosts": ["mx.example.com"],
    "nameservers": ["ns.example.com"],
    "registrar": "Example Registrar",
    "registeredAt": "2026-10-01T00:00:00Z"
  }
}
```

Fact keys and `--mailbox-domains` entries normalize to registrable domains. Use `--ignore-hosts`
for shared MX/NS host suffixes and `--shapes alpha+digits,hex` (or `--shapes any`) to enable local-part
shape signals. `--max-domains-per-key` caps ASN/time keys; `--max-domains-per-infra-key` separately
caps MX, nameserver, registration and shape keys. Keys exceeding their cap appear as `common_key`
rows and do not link domains.

The CSV has one `member` row per grouped user, including edges and reasons. A `too_broad` status
means the connected cohort exceeds `--max-cohort-domains`; inspect its edges rather than treating
it as one actionable group. Missing facts, widespread capped keys, excluded mailbox providers or
insufficient shared key kinds can produce no candidate cohorts. Check the `common_key` rows and
chosen options before interpreting an empty report as absence of related signups. Invalid inputs
or database failures exit unsuccessfully and log `[signup-cohort-sweep] failed`.

## Curated model list (Desktop and CLI)

`curated:keygen`, `curated:sign`, `curated:publish` and `curated:check-build` manage the signed list in `catalog/model-hub/curated-v2.json` (see each script's header for usage). `curated:publish` trusts the keyring on the canonical repo's `main`, while Desktop and the CLI trust the keyring shipped in their own builds, so a new key must ship in a Desktop or CLI release before lists signed only by it reach users.

`curated:v2 [--check | --bump]` regenerates `curated-v2.json` from the `v2Channel` of `catalog/model-hub/curated-v3.json`; edit v3 and regenerate rather than editing v2 by hand. When the v2 content changes, add a `v2Channel.changelog` item for the next sequence and run `--bump`, which moves `v2Channel` to that sequence and records the new content hash.

If the live list no longer verifies (corrupt bytes, or its key was dropped from `keys.json`), `curated:publish` refuses everything except a recovery-signed list: co-sign the replacement with the recovery key and give it a sequence above the one the live `latest.json.sig` names, which the script prints as a warning otherwise.

## Database state snapshot

`db:state` records a database's structural state to a JSON file and diffs two such files. Run a
snapshot before and after maintenance or a large migration, then compare them. It connects with
`autoIndex`/`autoCreate` off and is meant to send only the read commands listed in
`src/dbState/readOnlyGuard.ts`. The guard watches commands as the driver sends them, so it detects
a non-read command after it has reached the server; it cannot stop it. When it sees one, the run
fails (exit 3) and no file is written. To make the run truly read-only, point `MONGODB_URI` at a
database user that has only the `read` (or `readAnyDatabase`) role, especially on production: the
default `MONGODB_URI` under `sst shell` is the app's read-write user. The connection string comes
from `MONGODB_URI` (SST resource under `sst shell`, else the environment) and is never printed. The
snapshot file holds no document data, but keep it out of the repo.

```bash
pnpm --filter @bike4mind/scripts db:state snapshot --out /tmp/before.json
pnpm --filter @bike4mind/scripts db:state compare /tmp/before.json /tmp/after.json
```

`snapshot` writes: server version and replica set member count; per collection the type and
options, estimated document count, every index with all of its options, and the search and
vector search indexes (or why the server could not list them). Checks: TTL indexes whose
`expireAfterSeconds` is not a finite number between 0 and 2147483647, and indexes declared in the
Mongoose schemas but missing from the database, present but undeclared, or present with different
options. Two snapshots of an unchanged database differ only in `takenAt`.

| `snapshot` flag | Meaning |
|---|---|
| `--out <file>` | Required. Where to write the snapshot (mode 0600). |
| `--exact-counts` | Also count every document per collection. Slow on large collections. |
| `--no-schema-check` | Skip loading the Mongoose models and the schema-versus-database index check. |
| `--undefined-scan <off\|top-level\|nested>` | Count documents holding a BSON `undefined` value. `off` by default; `top-level` counts on the server, `nested` walks every document. Reads from a secondary. |
| `--scan-time-limit-ms <n>` | Time limit per collection for the undefined scan (default 60000). Collections that do not finish are listed as unfinished. |

`compare` prints added (`+`), removed (`-`) and changed (`~`) collections, indexes, search
indexes, count changes and check findings, then every finding in the after snapshot. Server
version and differing snapshot settings are printed as notes. Exit code: 0 no differences, 1
differences, 2 error.

| `compare` flag | Meaning |
|---|---|
| `--count-tolerance <n>` | Ignore a document count change of up to `n` documents (default 0). |
| `--count-tolerance-percent <p>` | Ignore a document count change of up to `p` percent of the before count (default 0). A change within either tolerance is ignored. |

## Hosted MCP smoke run and usage report

`smoke:mcp-release` runs the live-artifact flow on the hosted MCP server of a deployment, step by
step: connect, publish a private page, widen it to the organization, a second account comments,
the comment shows in the owner's inbox with its anchor text, republish with edits, reply and
resolve, restore, and unpublish. It prints `PASS <step>` per step, or `FAIL <step>: <reason>` and
exits 1. Bad configuration exits 2. After a failure the run withdraws any confirmation it left
waiting and unpublishes its page. That unpublish needs a confirmation too: with
`B4M_SMOKE_OWNER_TOKEN` it is approved through the API, and otherwise the owner must approve it on
the confirm page within two minutes, or the run names the page to remove by hand. Each HTTP request
waits at most `REQUEST_TIMEOUT_MS` (default 30 s), and the cleanup's requests share its two minutes.

```bash
BASE_URL=https://<deployment> B4M_SMOKE_MCP_KEY=b4m_... B4M_SMOKE_COMMENTER_KEY=b4m_... \
  B4M_SMOKE_ORG_ID=<organization id> pnpm --filter @bike4mind/scripts smoke:mcp-release
```

- `B4M_SMOKE_MCP_KEY`: an MCP key with `artifacts:publish` and a private exposure ceiling, owned by
  an organization member. The private ceiling makes each widen, republish, comment write, restore
  and unpublish wait for the owner's confirmation.
- `B4M_SMOKE_COMMENTER_KEY`: an API key with `artifacts:publish` from a second account in the same
  organization. Before running the smoke, verify which account owns each key. Two different
  keys can belong to the same account.
- `B4M_SMOKE_ORG_ID`: the id of that organization. The page is published at organization tier under
  it, and the keys must be minted by members of it with it as their active organization.
- Confirmations: by default the run prints each confirm page URL and waits (`CONFIRM_TIMEOUT_MS`,
  default 10 minutes) while the owner approves it there. With `B4M_SMOKE_OWNER_TOKEN`, a signed-in
  owner's access token, the run approves through the API instead and needs no one at the keyboard.

Keys and tokens are read from the environment and never printed.

`report:mcp-usage` is the saved query for the hosted MCP server's usage: weekly active users,
calls per day by tool, the republish-after-comment rate, confirmation approve and decline rates,
error rate by tool and cause (missing-scope errors split out), and p95 latency per tool. It reads
`ApiKeyUsageLog`, `Annotation` and `McpConfirmation` with `MONGODB_URI` (use a read-only user) and
leaves out the keys the smoke run used. It counts calls made with an API key and through a connector,
and leaves out `tasks/*` polling. Confirmation decision rates use the shared MCP confirmation
records across calling surfaces. A week the window covers only in part is marked `partial`. The
republish-after-comment rate counts other people's comments (thread roots, not replies) on any page
its owner, the page record's `ownerId`, published or edited through MCP in the last 90 days (the
log's retention), and only the owner's republish answers one: an org manager or admin working on
someone else's page is neither. Comments less than 7 days old are still inside their answer window,
so they are reported as `notYetDue` and left out of the rate. `--print-query` prints
the pipelines without connecting; `--help` lists the window and output flags.

```bash
MONGODB_URI=<read-only uri> pnpm --filter @bike4mind/scripts report:mcp-usage --days 28
```
