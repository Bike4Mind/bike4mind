# Newsletter Composer in Bike4Mind Desktop - Design

Status: proposed. No product code in this document's PR.

## Goal

An admin composes the weekly product newsletter from Bike4Mind Desktop with the model of their
choice, sees exactly what will be sent, sends a test to internal staff, and hands the campaign to
the admin console, where a person makes the real send. The web chat gets the same tools without
local file or shell access.

The core loop, which every section below serves:

1. **Suggest.** Desktop opens with a short brief of what happened since the last issue was sent,
   skipping anything a past issue already featured, with a suggested feature and alternatives.
2. **Instruct.** The admin picks a suggestion or says what to market instead ("feature the new X").
3. **Gather.** Desktop collects material inside the since-last-issue window: local code, GitHub
   (merged PRs, releases), What's New entries, new screenshots, the past week's industry news, and
   other sources the admin points at.
4. **Draft.** The AI writes the issue in the newsletter format (the issue JSON).
5. **Iterate.** The admin edits, or instructs the AI to tweak it and add their own voice, as many
   rounds as they like. The issue goes out under that admin's name.
6. **Preview.** The exact server render, in the chat.
7. **Test.** A test send to internal staff.
8. **Hand off.** The real send is a person in the admin console.

Each weekly issue is created by hand. Nothing auto-repeats, and a skipped week sends nothing:
there is no recurring campaign, no scheduled draft and no tool that schedules a send. The expected
rhythm is that the admin drafts the day before or the day of the send, and the weekly send slot
prefills the schedule in the admin console's send step, where the person confirms it.

Hard rules this design keeps:

- An AI or agent may draft, preview and send tests to internal staff only. The real send to an
  audience is always a person clicking Send in the admin console, with the typed recipient count.
- Nothing in the flow lists or exports recipient addresses.
- What Desktop previews, what the web chat previews and what the admin console previews come out
  of the same server-side render.

## Where things stand

Merged on `main`:

- Audiences: internal staff and active users (#10689, #10698), send safeguards and typed-count
  confirmation (`assertCampaignSendAllowed`, `packages/server-utils/src/email/campaignSendSafeguards.ts`).
- Plain-text part, one-click unsubscribe, sender per campaign (#10690).
- Audience-free test send and one Slack summary per run (#10706).

In flight, and assumed by this design:

- #10708: admin permissions `email:manage` / `email:send`, the confined `email-campaigns:write` key
  scope, and an explicit sender actor (`CampaignSendActor = 'session' | 'apiKey' | 'mcp' | 'chat'`).
  Any non-session actor may only send to internal staff (`internal_only_for_agents`).
- #10711: one shared campaign render (`packages/server-utils/src/email/renderCampaign.ts`) for the
  preview and the worker, a template `preheader`, job variables and a computed offer end.
- #10716: `POST /api/admin/email/assets` (png/jpeg/gif/webp, 1 MiB, magic bytes, permanent CDN URL)
  and `POST /api/admin/email/image-preflight`.
- #10709: bounce and complaint suppression. #10734: admin preview CSP fix.
- Separately designed: weekly send slot, re-subscribe, and gear promotions (a draft-only promotion
  record on top of the existing gears catalog).

Today the issue is written as JSON by a model following a newsletter skill, rendered to email HTML
by scripts in a private tooling repository, and pasted into the admin Email tab by a person.

## What Desktop already gives us

Read from `apps/desktop/src` (`D/` below):

- **Auth.** OAuth device flow; the user's own JWT is sent as `Authorization: Bearer`
  (`b4m-core/client-auth/src/AuthenticatedApiClient.ts`), tokens in an OS-keychain-encrypted vault
  (`D/main/auth/tokenVault.ts`). No API key. Every request carries `X-B4M-Client: b4m-desktop/<version>`
  (`D/main/auth/AuthService.ts`), which the server already reads (`resolveClientSurface`,
  `b4m-core/common/src/types/analytics.ts`). The model never sees the token: tools run in the main
  process.
- **Consequence.** Desktop calls are classified as the `desktop` agent actor, internal-only sends
  (see Actor model).
- **Tools.** Desktop runs its own agent loop (`D/main/chat/ChatService.ts`) with a local registry
  (`D/main/chat/tools/registry.ts`): file read/write, grep, glob, shell (through which `gh` runs),
  media, productions and more. It is an MCP client for servers the user configures, but it does not
  call the hosted `/api/mcp`. Write, shell and cost-bearing tools go through `ApprovalGate`
  (`D/main/chat/tools/ApprovalGate.ts`, `permissions/decideCall.ts`); reads are ungated.
- **Skills.** `D/main/chat/skills/SkillCatalog.ts` loads project and global skill folders and
  server-synced account skills from `/api/skills` (`accountSkills.ts`), cached per account. No skill
  ships inside the app bundle today.
- **HTML preview.** `D/renderer/src/chat/HtmlArtifactFrame.tsx` renders HTML in an iframe with
  `sandbox="allow-scripts"` from the `b4m-artifact://` protocol under a `default-src 'none'` CSP.
- **Drafting precedent.** #10138 (open, behind a flag) keeps marketing drafts as server-side Studio
  compositions with a Needs review state, and keeps a local JSON file when a save fails.
- **Admin gating.** None client-side; `DesktopUser` has no role. Admin rights apply only on the
  server through the user's JWT.

The hosted MCP server (`b4m-core/mcp-server`) defines each tool once (`defineTool`, `src/tool.ts`)
over an `ApiTransport` seam (`src/transport/types.ts`): `stdio.ts` calls the HTTP API with a key, the
hosted route dispatches in-process (`apps/client/server/mcp/hosted/inProcessTransport.ts`). There is
no admin toolset today, and `MCP_ROUTE_SCOPES` (`apps/client/pages/api/mcp/index.ts`) excludes
`admin:*`.

## Decisions

### 1. The renderer becomes a shared server-side service

Recommendation: port the private renderer to TypeScript in this repository and call it from every
surface through one route. Desktop, web chat and admin then render byte for byte the same email,
and the issue format is validated once.

What moves:

| From the private tooling | To | Notes |
| --- | --- | --- |
| Issue shape (README, hand-written checks) | `b4m-core/common/src/schemas/newsletterIssue.ts` | Zod `NewsletterIssueSchema`; required: layout, subject, title, CTA label and URL, footer entity. Errors vs warnings kept as `problems[]` with a severity. |
| `render.mjs` (pure string building, no npm deps) | `packages/server-utils/src/email/newsletter/renderNewsletterIssue.ts` (+ `layouts/`, `markdown.ts`, `utm.ts`) | `renderNewsletterIssue(issue, options) -> { subject, preheader, html, text, problems }`. Pure; no file system. |
| `logos.mjs` | `.../newsletter/logos.ts` | Logo keys resolve to uploaded asset URLs, not repo paths. |
| `export-campaign.mjs` checks | `.../newsletter/campaignReadiness.ts` | Unfilled `[LABEL: ...]` slots, unknown tokens, relative links or images, missing unsubscribe token, empty subject, size over ~100 KB. Token mapping to the campaign variables (`unsubscribeUrl`, `userFirstName`) happens in the renderer, so no post-processing step remains. |
| Image size sniffing (`build.mjs`) | the assets route from #10716 | The upload returns `{ url, width, height }`; the issue carries the dimensions. |
| Themes | `.../newsletter/themes.ts` | The Bike4Mind theme ships. Other product themes are data in the same registry; whether they live in this public repo is an owner call. |

What does not move: the issue JSONs, source digests, editorial brief and owner questions, the
gallery, the direct-SES send script and anything with recipient lists. They stay private or are
retired. The private scripts then call the shared route (or are deleted) so there is one renderer.

Layering with #10711: `renderNewsletterIssue` produces the template (subject, preheader, HTML, text
with `{{unsubscribeUrl}}` and friends). `renderCampaign` then does the per-recipient substitution,
tracking and unsubscribe links at preview and send time. Offer end stays a computed job variable
(`offerEndsAt`), never a literal filled at export time.

Images: the issue may only reference absolute `https` URLs on the email-assets CDN prefix. Relative
paths are a render error, and the image preflight from #10716 runs before a draft is saved.

### 2. Actor model: every agent call is internal-only, Desktop included

`campaignSenderOf(req)` from #10708 grows to derive the actor from the request, not from the tool's
good behaviour:

| Request | Actor | Source of truth |
| --- | --- | --- |
| API key | `apiKey` | `req.apiKeyInfo` (as today) |
| Hosted MCP in-process dispatch | `mcp` | `markInProcessDispatch(req)` / `b4m-mcp/` user agent |
| Web chat tool dispatch | `chat` | set by the chat tool adapter, never by the client |
| `X-B4M-Client: b4m-desktop/*` | `desktop` (new) | the client header, via `resolveClientSurface` |
| `User-Agent: b4m-cli/*` | `cli` (new) | the user agent, via `resolveClientSurface` |
| Anything else | `session` | a person in the web admin console |

`resolveClientSurface` is a classifier, not an authorization signal, so it is only used to narrow a
sender's rights, never to widen them. The admin's own permissions still apply to every actor.

`desktop` and `cli` are treated like the other agent actors: internal-only sends, masked audience samples,
redacted attempts (`campaignRedaction.ts`), and `assertMayChangeLiveCampaignContent` refuses it.
Desktop has no human Send button by design, so this costs nothing: a Desktop tool only sends tests
to internal staff, even if a model asks for more.

Two scope changes in the same PR:

- `MCP_ROUTE_SCOPES` admits `email-campaigns:write` through an explicit family rule (the scope stays
  confined: a key holding it holds nothing else).
- The assets route is `jwtOnly` in #10716. This design makes it also accept the confined scope, so
  the hosted MCP tool can upload images. Desktop and web chat already use a JWT or in-process dispatch.

### 3. One toolset, three adapters

The tools are defined once as an `email` toolset in `b4m-core/mcp-server/src/toolsets/email/`
(opt-in, not in `DEFAULT_TOOLSETS`), each over a new `OPERATIONS` entry. Adapters:

- **Hosted MCP**: as every other toolset, gated by `email-campaigns:write`.
- **Desktop**: registers the same tool definitions in its registry with an `ApiTransport` built on its
  `AuthenticatedApiClient` (so `X-B4M-Client` is sent and the actor is `desktop`).
- **Web chat**: the admin-assistant tool registry (`apps/client/server/adminAssistant/`) wraps the same
  definitions with the in-process transport and the `chat` actor.

| Tool | What it does | Route | Admin permission | Desktop approval |
| --- | --- | --- | --- | --- |
| `newsletter_render` | Issue JSON in; subject, preheader, HTML, text and `problems[]` out. No write. | `POST /api/admin/email/newsletter/render` (new) | read (`EMAIL_CAMPAIGNS_READ`) | none |
| `newsletter_save_draft` | Render, run the image preflight, upsert the template (keyed by issue id) and create or update a draft campaign with a named audience segment. Sender from the signed-in admin (section 6). Stores the issue and its coverage on the campaign (section 5). Refuses a campaign that is not a draft. | `POST /api/admin/email/newsletter/draft` (new) | manage (`EMAIL_CAMPAIGNS_MANAGE`) | yes |
| `campaign_preview` | Exact render for the caller or a sample recipient, through `renderCampaign`. | `GET jobs/:id/preview-for-user` | read | none |
| `campaign_audience_count` | Count only for the campaign's audience; the tool drops the route's `recipients` samples, so no addresses. | `POST jobs/preview-recipients` | manage | none |
| `campaign_test_send` | Audience-free test to the caller or listed staff addresses. | `POST jobs/:id/test-send` | manage; internal-only by actor | yes |
| `campaign_list`, `campaign_get` | Status, counts, admin URL. Redacted for agents. | `GET jobs`, `GET jobs/:id`, `summary` | read | none |
| `email_upload_image` | Upload a local or generated image; returns URL and size. Permanent. | `POST /api/admin/email/assets` (#10716) | manage | yes |
| `gear_promotion_draft` | Create a draft gear promotion linked to the campaign. Drafts only; activation is a person in admin. | the gear promotions admin route | the gears admin permission | yes |
| `newsletter_history` | Past sent issues: date, subject, campaign id, what each featured and the sources it cited; and the since-last-issue start date. | `GET /api/admin/email/newsletter/history` (new) | read | none |
| `whats_new_since` | What's New entries published after a date (titles, dates, links). | `GET /api/admin/email/whats-new-content?since=` (extended) | read (`EMAIL_CAMPAIGNS_READ`; today the route needs `support:read` and the admin key scope, so step 3b moves it to the email read gate and the confined scope) | none |
| `campaign_handoff` | Return the admin console URL for the campaign's send step. No server call beyond a read. | `GET jobs/:id` | read | none |

There is no send, start or schedule tool on any surface. Every tool description states that and
names the hand-off.

Visibility: on Desktop the tools are only offered to a user who holds `email:manage` (or full admin);
web chat is full admin only (see section 8). Desktop
learns this from one call at sign-in and on account switch (the existing `/api/v1/me` response gains
the caller's admin permissions, or a small `GET /api/admin/email/capabilities`); a 403 hides the
toolset rather than failing a turn.

### 4. How the skill and design language ship

The current skill and design-language document carry private material (audience sizes, the postal
address, cross-entity rules, internal notes). They cannot ship in the public app bundle.

Recommendation: publish them as an **account skill shared with the Bike4Mind organization**
through `/api/skills`, which Desktop already syncs per account (`accountSkills.ts`) and the web chat
can read. The private tooling repository keeps the source and publishes updates. The skill is
`/newsletter`, and its references (design language, the issue JSON example) travel with it; if
account skills cannot carry reference files, the design language becomes a second skill the first one
loads by name.

What the skill keeps: gathering sources, choosing the pieces, the fact-check and avoid-list rules,
the takes. What it loses: rendering, exporting and sending steps (now tools), and private facts that
belong in data (the postal address and footer entity move to the campaign sender settings, so the
renderer fills them and no prompt carries them).

The tool descriptions carry the non-negotiable rules (schema, internal-only tests, no send), so a
model without the skill still cannot do the wrong thing.

### 5. Issue history and freshness

Every issue saved through `newsletter_save_draft` is stored **on its campaign**: the email job gains a
`newsletter` subdocument with the issue id, the issue JSON as saved, and a coverage list. The campaign
is the obvious home: it already has the send state, `startedAt` and the delivered counts, there is no
second record to keep in step. A clone copies the issue JSON but clears its coverage, so a clone sent
from the console without a re-save never records the original's sources as a new sent issue. An issue counts as sent when
its campaign delivered to real recipients (the existing `hasDeliveredToRealRecipients` check); its send
date is the run's `startedAt`. Drafts, tests and cancelled campaigns are never history.

Coverage is what makes "already featured" exact rather than a guess from prose. Each issue item
(feature, anchor steps, news, cross-promos, picks) gains an optional `sources` list in the issue schema:
stable keys such as `github:<owner>/<repo>#<pr>`, `release:<owner>/<repo>@<tag>`, `whats-new:<id>`, or a
canonical URL. The model fills them while drafting from what it gathered; save stores the union, with
the featured item's sources marked as `featured`. A sent issue that predates this (the first issues,
pasted into admin by hand) can be attached once to its sent campaign through the history route, which
records the issue JSON and coverage without touching the campaign's content. That attach path needs
`EMAIL_CAMPAIGNS_MANAGE`, is not an agent tool, refuses a campaign that already has an issue, and is
audited with `recordAdminActionFromRequest`.

`newsletter_history` returns, newest first, the sent issues (send date, subject, campaign id, featured
sources, other sources) and `since`: the last send date. Nothing in it lists recipients.

The **since-last-issue window** runs from `since` to now. The gather step only collects items dated
inside it: merged PRs and releases (`gh` with `merged:>=<since>`), What's New entries
(`whats_new_since`), screenshots added to the admin's folder after `since`,
and industry news from the past week (the model's web tools). Older items are excluded by default; the
admin can name an older item explicitly. Any gathered item whose source key is already `featured` in a
past issue is dropped from the suggestions; one that only appeared as a minor mention may be suggested,
marked as such.

### 6. The issue goes out under the composing admin's name

The admin who composes the issue is its author. `newsletter_save_draft` takes the sender from the
signed-in admin, not from the model:

- **From name**: "<display name> at Bike4Mind" (for example "Ada at Bike4Mind"), built to fit the
  campaign sender rules (no `@`, `<`, `>` or line breaks, at most 100 characters). When the display
  name is empty or does not fit, it falls back to the configured newsletter from name. The from
  address stays the campaign sender configured for newsletters, because only authenticated sending
  domains may be used (#10690).
- **Reply-to**: the admin's own address, so replies reach the author.
- **Sign-off**: the issue's `signoff.name` and `signoff.role` default to the admin's profile; the
  model may not invent another author, and the readiness checks flag a sign-off whose name differs
  from the admin's display name.

The admin's voice is part of the iterate step, not a setting: the skill tells the model to keep the
admin's own edits verbatim and to ask before rewriting a paragraph the admin wrote.

### 7. End-to-end flow in Desktop

The flow is chat-first: no new Desktop window. One new UI piece, the newsletter card, shows the
preview and the campaign state in the transcript. The issue JSON is a file in the admin's folder
(`newsletters/<date>/issue.json`), so the admin can also edit it by hand between rounds; the next
render picks the edits up.

**Step 1. Suggest.** The admin opens Desktop in a folder with the product repositories and types
`/newsletter`. Nothing starts on its own: no issue exists until an admin asks. The model calls
`newsletter_history`, scans the since-last-issue window (merged PRs and releases through `gh`, which
is gated as today; `whats_new_since`; new screenshots; the past week's news) and opens with a brief.
Items a past issue already featured are left out.

```
You:  /newsletter
B4M:  Since the last issue (Dec 11): 4 shippable features, 6 notable fixes, 3 news items.
      Suggested feature: Voice mode (3 PRs, release v4.2, What's New Dec 15, 2 new screenshots).
      Alternatives: Project templates (2 PRs); Faster exports (1 PR, What's New Dec 16).
      Left out: Shared notebooks (featured Dec 11).
      Pick one, or tell me what to feature.
```

**Step 2. Instruct.** The admin picks one or overrides.

```
You:  voice mode; mention the two export fixes
```

**Step 3. Gather.** The model reads the chosen items in depth with the ungated read tools and `gh`,
plus any file or link the admin names. It reports what it could not confirm before writing anything.

```
B4M:  Voice mode: 3 PRs, release v4.2 (CONFIRMED). Export fixes: 2 PRs (CONFIRMED).
      Not confirmed: launch pricing for voice mode. I will leave it out unless you tell me.
```

**Step 4. Draft.** The model writes the issue JSON in the newsletter format (approval card for the
file write) and calls `newsletter_render`; the card shows the exact HTML in the sandboxed frame,
the subject and preheader, and the problems.

```
      [Approval] Write newsletters/2026-12-18/issue.json   [Allow] [Deny]

+-- Newsletter: "Talk to Bike4Mind" ----------------------------+
| Subject   Talk to Bike4Mind, hands free                       |
| Preheader Voice mode is here, plus two fixes you asked for    |
| [ Email | Plain text ]              [ Desktop | Mobile ]      |
| +---------------------------------------------------------+   |
| |  (rendered email, sandboxed)                            |   |
| +---------------------------------------------------------+   |
| ! 2 problems: [LABEL: hero alt] unfilled; image not hosted     |
| Not saved                                                      |
+----------------------------------------------------------------+
```

**Step 5. Iterate.** The admin edits the file, or instructs the model ("shorter intro, say it the
way I would: 'we built this because...'", "swap the hero for this screenshot"). Each round rewrites
the JSON and re-renders; the newest card is full and earlier ones collapse to one line. Local or
generated images are uploaded with `email_upload_image` (approval card names the file and says the
upload is permanent); the issue JSON gets the CDN URL and size.

```
You:  make the intro sound like me, and use ~/Desktop/voice-hero.png
B4M:  [Approval] Upload voice-hero.png to email images (permanent)   [Allow] [Deny]
      Intro rewritten; your sentence "we built this because..." kept as written.
      [card re-renders: 0 problems]
```

**Step 6. Preview and save.** With no problems left, `newsletter_save_draft` (approval card) creates
or updates the template and a draft campaign for the chosen audience, under the admin's name. The
card switches to the saved state and shows the audience count.

```
| Draft saved   Campaign "Weekly 2026-12-18"   Audience Active users (about N) |
| From: Ada at Bike4Mind     Rendered by the server, as admin will send it.    |
| [Send me a test]   [Open in admin to send]                                    |
```

**Step 7. Test.** "Send me a test" (or the model calling `campaign_test_send`, approval card) sends
to the admin's own address or listed staff addresses. A non-staff address is refused by the server
with `internal_only_for_agents`, and the card says why. Further iteration after a test re-saves the
same draft.

```
| Test sent to you at 10:42. Check your inbox, then open in admin to send.      |
```

Optional: `gear_promotion_draft` attaches a draft gear promotion; the card shows
"Gear promotion: draft, activate in admin".

**Step 8. Hand off.** "Open in admin to send" opens the campaign's send step in the browser. There
the person previews, sees the count and types it to send. Desktop shows the campaign status on the
card when it is reopened (`campaign_get`).

```
| Sent from admin on Dec 18: N delivered, M bounced           [Open in admin]   |
```

If the save fails, the issue JSON stays on disk (as in #10138), so nothing is lost.

### 8. What the web chat gets

- The same tools through the admin-assistant surface, offered only to full admins, because that
  gate opens for admins only. Extending it to `email:manage` is a later decision.
- The same skill from `/api/skills`.
- No local reads, file writes or shell: sources come from the chat itself and attached files.
  The admin-assistant gate withholds other built-in tools and MCP servers today, so a composing turn
  there is narrower than a normal chat. The first version
  accepts that; widening it is a later decision.
- Preview: the tool result renders as an HTML artifact in the chat, plus a link to the admin preview.
  The same hand-off link to admin for the real send.

## Build plan

| # | PR | Depends on |
| --- | --- | --- |
| 1 | Shared newsletter renderer: Zod issue schema, `renderNewsletterIssue`, readiness checks, ported tests with a sanitized sample issue, `POST /api/admin/email/newsletter/render` | #10711 |
| 2 | Agent actors: `desktop`, `cli`, `mcp` and `chat` derived in `campaignSenderOf`; the MCP route admits the confined scope; the assets route accepts it | #10708, #10716 |
| 3 | Save draft route: render, image preflight, template upsert by issue id, draft campaign with a named audience, sender from the composing admin | 1 |
| 3b | Issue history and freshness: `newsletter` subdocument on the campaign, `sources` in the issue schema, `GET`/attach history route, `whats-new-content?since=` on the email read gate, clone carries the issue JSON only | 3 |
| 4 | `email` MCP toolset: render, save draft, history, What's New since, preview, audience count, test send, list and get, upload image, hand-off | 2, 3, 3b |
| 5 | Desktop: register the email toolset over the authenticated client, permission-based visibility, approval rules | 4 |
| 6 | Desktop: newsletter card (preview, problems, saved state, test, hand-off) | 5 |
| 7 | Web chat: email tools on the admin-assistant surface, HTML artifact preview | 4 |
| 8 | Gear promotion draft tool | 4, gear promotions |
| 9 | Private tooling: retire the local renderer and export, publish the skill and design language as an organization skill | 1 |
| 10 | Later, optional: a Slack reminder when no campaign is in this week's send slot (reminds only; never creates or sends a campaign) | the weekly send slot |

## Testing

- Renderer: the ported unit tests, plus a golden test that the sanitized sample issue renders the
  same HTML as the private script did (normalised whitespace), and a parity test that
  `renderNewsletterIssue` then `renderCampaign` equals the worker output for one recipient.
- Actors: route tests that a request with `X-B4M-Client: b4m-desktop/*`, a `b4m-cli/*` user agent, an
  in-process MCP dispatch and a chat dispatch each get `internal_only_for_agents` on a non-internal send, and that the admin
  console still can send. `campaignSendGate.repo.test.ts` keeps covering every queue producer.
- History: only campaigns that delivered to real recipients appear; drafts, tests and cancelled runs
  never do; `since` is the latest such `startedAt`; attaching an issue to a sent campaign never changes
  its template or job content, and is refused for a campaign that already has an issue; a clone has the
  issue JSON and no coverage.
- Sender: an admin whose display name is empty, email-like or over 100 characters still saves a
  draft, with the fallback from name; a sign-off that differs from the display name is flagged.
- MCP: `mcpOperationScopeGate.test.ts` runs every new operation through its real middleware.
- Desktop: tool registration and approval tests per `apps/desktop` conventions; card tests with
  `data-testid`; a preview-stage walkthrough for evidence.
- Never assert or log recipient addresses in any test fixture beyond staff test addresses.

## Open questions

Decided here: past issues live on their campaign (section 5), not in a separate collection or a repo.

1. Treat every `b4m-desktop` and `b4m-cli` request on the admin email routes as an agent (internal-only)?
   Recommended: yes, with the hand-off as the only path to a real send.
2. Ship the skill as an organization account skill rather than bundled? Recommended: yes; the
   content is private.
3. Other product themes in the public renderer? Recommended: ship the Bike4Mind theme only, and add
   others when they send from this platform.
4. Sender shape: from name "<admin name> at Bike4Mind" on the configured newsletter address, with
   reply-to the admin? Recommended: yes; sending from each admin's own address would need every
   address on an authenticated domain and splits the sender reputation.
