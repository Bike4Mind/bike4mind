# Admin email campaigns API

How to drive an Email Marketing campaign from a script or an agent: draft a template, create a
campaign, preview its audience, send a test, and send to internal staff. The send to anyone else stays a
person's click in the admin console.

These are admin routes under `/api/admin/email`. They are not part of the public OpenAPI contract
(`b4m-core/common/src/api-contract`), and their shapes may change with the admin console. The source of truth
is the route handlers in `apps/client/pages/api/admin/email`; `docs/api-route-inventory.md` lists them with their
permissions.

## Who can do what

| Caller                                                  | Draft, preview, test | Send to internal staff | Send to anyone else |
| ------------------------------------------------------- | -------------------- | ---------------------- | ------------------- |
| Signed-in admin with `email:manage`                     | yes                  | yes                    | no                  |
| Signed-in admin with `email:send` only                  | no (reads only)      | yes                    | yes, typed count    |
| Signed-in admin with `settings:manage`, or a full admin | yes                  | yes                    | yes, typed count    |
| API key with `email-campaigns:write`                    | yes                  | yes                    | no: `403`           |
| API key with `admin:*`                                  | yes                  | yes                    | no: `403`           |
| Bike4Mind Desktop or the CLI, as a signed-in admin      | as the admin         | as the admin           | no: `403`           |
| MCP or chat tool                                        | as its credential    | as its credential      | no: `403`           |

- **`email:manage`** (admin permission): create and edit templates and campaigns, preview audiences, send tests,
  and send to an internal-only audience.
- **`email:send`** (admin permission): send to any audience. A send outside the staff domains needs the
  recipient count typed back (`confirmRecipientCount`).
- **`email-campaigns:write`** (API key scope): provisioned by an admin from the user's admin page, with a reason.
  The key acts with its owner's `email:manage` permission only, and only while the owner holds it. It never
  carries `email:send` or any other admin permission of its owner.
- **Agents**: every request is a person's session or an agent's. The server decides which, first match wins:

  | Actor     | Request                                                                                                                 |
  | --------- | ----------------------------------------------------------------------------------------------------------------------- |
  | `chat`    | Dispatched by a chat tool on the server                                                                                 |
  | `mcp`     | Dispatched by the hosted MCP server, or from a `b4m-mcp/*` client                                                       |
  | `apiKey`  | Authenticated by an API key, whatever its scope and whoever owns it                                                     |
  | `desktop` | From Bike4Mind Desktop: `User-Agent` or `X-B4M-Client` starts with `b4m-desktop/`, or `b4m-host/` for its headless host |
  | `cli`     | From the CLI: `User-Agent` or `X-B4M-Client` starts with `b4m-cli/`                                                     |
  | `session` | Any other signed-in request, such as the admin console. The only actor not an agent.                                    |

- **Internal-only rule**: an agent may send only to an internal-only audience: the internal staff segment, or listed
  people and addresses that are all on the staff domains. A test send counts as internal-only when every
  test address is on a staff domain. Anything else is refused with `403` and `errorCode: "internal_only_for_agents"`. The rule covers every path
  that sends: `send`, `start`, `schedule` and `test-send`.

An agent may still create or edit a campaign with any audience, so a person can review it and send it from the
admin console. An agent cannot activate a campaign bonus, re-count its max spend, or raise the max spend of a running
one; a person does that in the console too.

## Authentication

Send the key as `Authorization: Bearer <key>` or `X-API-Key: <key>`. Examples below use `$APP_URL` for the app
origin and `$KEY` for the key.

A personal key holding only `email-campaigns:write` can also connect to the hosted MCP endpoint (`/mcp`). MCP keys and
MCP connectors cannot hold that scope.

## Errors

Errors share one shape: `{ "error": "<message>", ...details }`.

| Status | When                                                                                                                                                                                                                                                                                                                                                                                              |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 400    | Invalid body; audience with no eligible recipients; typed count missing or wrong                                                                                                                                                                                                                                                                                                                  |
| 401    | Missing, invalid or expired key                                                                                                                                                                                                                                                                                                                                                                   |
| 403    | Key lacks the scope (`required_scopes`); owner lacks `email:manage` (`required_any_of`); agent send to a non-internal audience (`errorCode: "internal_only_for_agents"`); session user without `email:send` sending to a non-internal audience; changing the content of a scheduled or sending campaign as an agent, or as a person without `email:send` (`errorCode: "campaign_content_locked"`) |
| 404    | Template or campaign not found                                                                                                                                                                                                                                                                                                                                                                    |
| 409    | The campaign already delivered to real recipients; clone it to send again; the campaign changed while a send was being checked (try again); a newsletter draft that can no longer be saved (step 8)                                                                                                                                                                                               |

## The flow

### 1. Create a template

`POST /api/admin/email/templates`

```bash
curl -sS "$APP_URL/api/admin/email/templates" -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' -d '{
  "name": "Weekly update",
  "slug": "weekly-update",
  "subject": "This week, {{userFirstName}}",
  "htmlContent": "<p>Hi {{userFirstName}},</p><p>...</p>",
  "category": "newsletter"
}'
```

Required: `name`, `slug`, `subject`, `htmlContent`, `category` (`marketing`, `product_update`, `newsletter`,
`announcement`, `transactional`). Optional: `textContent` (generated from the HTML when left out), `fromName`,
`fromAddress`, `replyTo`. Merge values available in `subject` and `htmlContent`: `userName`, `userFirstName`, `userEmail`,
`recipientEmail`, `appName`, `date`, plus the campaign's own `variables`. Update with
`PUT /api/admin/email/templates/:id`; list with `GET /api/admin/email/templates`.

### 2. Create a campaign

`POST /api/admin/email/jobs`

```bash
curl -sS "$APP_URL/api/admin/email/jobs" -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' -d '{
  "name": "Weekly update - week 51",
  "templateId": "<template id>",
  "recipientFilter": { "segment": "internal_staff" }
}'
```

Optional: `variables` (extra merge values) and `subject`, a label for the console only: the email always goes out
with the template's subject, so set the subject on the template. `recipientFilter` takes one of `segment` (`internal_staff`), `allUsers` or `allSubscribers`, and may add
`specificEmails` and `userIds`. It may be left out while drafting. Read it back with `GET /api/admin/email/jobs/:id`;
edit a draft with `PUT /api/admin/email/jobs/:id`.

### 3. Preview the audience

`POST /api/admin/email/jobs/preview-recipients` with `{ "recipientFilter": {...}, "category": "newsletter" }`
returns `totalCount`, `eligibleCount` (after unsubscribes), `excludedCount`, `internalOnly` and up to 100 sample
`recipients`. For an agent, sample addresses outside an internal-only audience are masked (`j***@example.com`).

### 4. Send a test

`POST /api/admin/email/jobs/:id/test-send`

```bash
curl -sS "$APP_URL/api/admin/email/jobs/<job id>/test-send" -H "Authorization: Bearer $KEY" \
  -H 'Content-Type: application/json' -d '{ "testRecipients": ["me@<staff domain>"] }'
```

Needs no audience. Each address (up to 10; the caller's own address when the list is left out) gets one copy
with `[TEST]` in the subject, rendered with that address's own details, never with a real recipient's. Test sends
never count toward the no-resend rule. From an agent, every address must be on a staff domain; the same holds for a
template test (`POST /api/admin/email/templates/:id/test`).

### 5. Send to internal staff

`POST /api/admin/email/jobs/:id/send` with `{ "recipientFilter": { "segment": "internal_staff" } }` sends to the
staff segment. An internal-only audience needs no typed count. `start` (`POST .../start`, the stored audience)
and `schedule` (`POST .../schedule` with `scheduledAt`) follow the same rules. A send checked as internal-only is
checked again on its final recipients when it goes out; if anyone outside the staff domains is among them, the
run fails and nothing is sent.

Once a campaign is scheduled or sending, its template's content and its `variables` are locked: only a person with
`email:send` changes them. An agent cancels the schedule first.

### 6. Read the results

- `GET /api/admin/email/jobs/:id/summary`: attempt counts by status.
- `GET /api/admin/email/jobs/:id/analytics`: delivery, open and click rates.
- `GET /api/admin/email/jobs/:id`: the campaign, with `overallStatus` (`sending`, `complete`, `partial`, `failed`).

For an agent, addresses outside the staff domains are masked in the campaign list and detail, the `analytics` attempts,
`GET /api/admin/email/jobs/:id/recipients` and `GET /api/admin/email/attempts/:id`. Attempts leave out the rendered body
and tracking token. For a recipient outside the staff domains they also leave out the rendered subject and clicked
links, and mask the address in the error text. `analytics` and `recipients` take no `search`.
`GET /api/admin/email/jobs/:id/preview-for-user` returns the rendered email for the one user it is given.

An API key needs `admin:*` for `recipients`, `attempts/:id` and `preview-for-user`; `email-campaigns:write` does not
reach them.

When a send finishes, one summary (name, category, sender, counts) is posted to the email-audit Slack channel.

### 7. Upload a library image

`POST /api/admin/email/assets/upload` adds an image to the email image library, so a template can link to it.

```bash
curl -sS "$APP_URL/api/admin/email/assets/upload" -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' -d '{
  "fileName": "hero.png",
  "product": "newsletter",
  "contentBase64": "<standard base64 of the image, one line, no data: prefix>"
}'
```

Provide `fileName` and `contentBase64` for a PNG, JPEG or GIF of at most 1 MiB (1,048,576 bytes). An optional
`product` tags the image for library filtering. Use up to 40 lowercase letters, digits and hyphens, starting
with a letter or digit. The response includes `id`, `key`, `url`, `bytes`, `width`, `height`, `sizeWarning`
and `deduped`. Put `url` in the template's `htmlContent`.

- `201`: a new image.
- `200` with `deduped: true`: the same bytes were uploaded before, so you get that image back. It shows in the library again if it was hidden.
- `400`: invalid fields or base64, an unsupported or corrupt image, or an image the scanner cannot process.
- `409`: the matching image is being deleted or disappeared during upload. Retry the upload after a short wait.
- `413`: larger than 1 MB.
- `422`: blocked by content moderation.
- `429`: the daily image-scan allowance is used up; retry tomorrow.
- `503`: the image could not be checked now; retry shortly.

### 8. Save a newsletter issue as a draft

`POST /api/admin/email/newsletter/draft` renders an authored issue (the JSON that
`POST /api/admin/email/newsletter/render` takes) and saves it as one template and one draft campaign. It sends nothing.

```bash
curl -sS "$APP_URL/api/admin/email/newsletter/draft" -H "Authorization: Bearer $KEY" \
  -H 'Content-Type: application/json' -d '{
  "issue": {
    "id": "2026-week-51",
    "layout": "dispatch",
    "subject": "This week at Example",
    "title": "A new release",
    "intro": ["The introductory offer ends {{offerEndsAt}}."],
    "cta": { "label": "See the release", "url": "https://example.com/releases" },
    "footer": { "entity": "Example Co", "postalAddress": "1 Example Street" }
  },
  "segment": "internal_staff",
  "offerEndsInHours": 72
}'
```

- `issue.id` (required, up to 300 characters) identifies the issue. Posting the same id again updates the same
  template and campaign, so a retry never makes a second one.
- `segment` (required) is the audience. Other recipient filters are not accepted here.
- `sources` (optional, up to 20) on the issue itself, for its lead story, and on each item of `anchorSteps`,
  `features`, `siblings` and `industry`, and on `longform` and `fofPick`: what the item is based on. Each is
  `github:<owner>/<repo>#<number>`, `release:<owner>/<repo>@<tag>`, `whats-new:<id>` or an http(s) URL. They are never
  rendered; step 9 reports them once the issue is sent.
- `offerEndsInHours` (optional, 1 to 8760) fills `{{offerEndsAt}}` with the send start plus that many hours. An issue
  that uses the token needs it.

The sender name comes from the caller (for a key, its owner) as `<name> at <app name>`, with replies going to the
caller's account address. The From address comes from the global sender unless the existing template already has
an allowed override. The issue is signed with the caller's name, and a supplied sign-off name must match the
account. A name or reply-to address that cannot be used falls back to the global sender, with a warning.

The response has `templateId`, `campaignId`, `status`, `audienceCount` (a count, never addresses), `adminUrl` (opens
the campaign in the admin console) and `warnings`. `status` stays `completed` after a test send, or
`failed` after a test send that failed or a scheduled send that the send checks refused before it started. The
campaign can still be saved again. A rewrite cancels unclaimed test attempts for the previous content and
preserves past attempts. Wait for any test email already being processed to finish before saving again.

- `201`: a new campaign. `200`: the existing one was updated.
- `400`: an invalid body (`issues` lists the fields), or `errorCode: "newsletter_not_ready"` with every reason in
  `problems`: unfilled copy, unknown merge values, an image that does not load over https from the app's own hosts, a
  sign-off that does not match the sender, or no usable sender. Nothing is saved.
- `409` with an `errorCode`, and nothing is changed:
  - `campaign_not_draft`: the campaign is scheduled, sending or cancelled, or it has any send to real recipients, even
    a failed one; or another campaign on the same template is scheduled, sending or has such a send. The message
    names which. Test sends do not count. Use a new issue id.
  - `issue_id_taken`: another admin already uses this issue id. Choose a different one.
  - `slug_taken`: another template already uses the slug this issue id needs. Change that template's slug or use a new
    issue id; saving again does not help.
  - `campaign_changed`: the campaign or its template changed during the save. Save again.

Saving also stores the issue and its sources on the campaign, and a later save replaces both. A clone of the campaign
keeps the issue but not its id or sources, so history lists the issue once. Giving the campaign another template
before it is sent drops its sources, so history leaves it out; save the issue again to restore both.

### 9. See what past issues covered

`GET /api/admin/email/newsletter/history` lists the newsletter issues that reached real recipients, newest first. It
needs a permission that can read campaigns. Drafts, test sends and cancelled campaigns are left out.

```json
{
  "since": "2026-12-18T16:00:00.000Z",
  "issues": [
    {
      "campaignId": "...",
      "issueId": "2026-week-51",
      "subject": "This week at Example",
      "sentAt": "2026-12-18T16:00:00.000Z",
      "featuredSources": ["github:example/app#12"],
      "otherSources": ["https://example.com/post"]
    }
  ]
}
```

`subject` is the campaign's own subject if it has one, else the issue's. `since` is the latest `sentAt`, or `null` when no issue was sent. Pass it to
`GET /api/admin/email/whats-new-content?since=<since>&limit=20` for what was published after it. `limit` defaults to
1, so set it above the number of entries you expect: nothing in the response says the list was cut. `featuredSources` come from the lead
story and its `anchorSteps`; every other source is in `otherSources`. A send to internal staff counts as sent.

`POST /api/admin/email/newsletter/history` with `{ "campaignId": "...", "issue": {...} }` adds an issue sent before its
sources were stored. It needs `email:manage`, and `issue.id` is required. It works once per campaign and changes neither
the template nor what the campaign sent. The response is the new history entry.

- `400`: an invalid body (`issues` lists the fields). `404`: no such campaign.
- `409` with an `errorCode`, and nothing is changed:
  - `campaign_not_sent`: no email of the campaign reached a real recipient, or it was cancelled.
  - `issue_already_attached`: the campaign already has an issue with its sources, or was saved from another issue id.
  - `issue_id_taken`: another campaign already has this issue id.

## Runbook: a weekly newsletter

1. **Compose** the copy (step 9 shows what past issues covered), upload its images (step 7), and create or update the template (step 1). For an
   authored newsletter issue, step 8 makes both the template and the draft campaign. Use merge values, not names. A template
   that a scheduled or sending campaign still uses is locked; create a new one for this week instead.
2. **Draft** the campaign with no audience, or with the real one for a person to review (step 2).
3. **Test to yourself** (step 4) and read it in your inbox: subject, links, unsubscribe footer, sender.
4. **Staff wave**: send to `internal_staff` (step 5) and wait for replies or corrections.
5. **Audience wave**: a person with `email:send` opens the campaign in Admin > Email Marketing, picks the real
   audience, checks the preview count, clicks Send and types the count. No agent can do this step.
6. **Results**: check the Slack summary and the campaign's analytics (step 6). A completed campaign is never
   sent again; clone it for next week. For a newsletter issue, do not clone: save the next one through step 8 with a
   new issue id. A clone that is sent is not listed in the history (step 9) and does not move `since`.
