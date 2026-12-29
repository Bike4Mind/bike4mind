---
title: Telemetry Data Classification
description: What usage, attribution, analytics and operational data Bike4Mind collects, where it goes, and how to turn it off
last_reviewed: 2026-12-29
---

# Telemetry Data Classification

This page lists the telemetry and usage data Bike4Mind collects, where each kind goes, and how a visitor, user, admin or operator turns it off.

## Subscription acquisition

Campaign attribution records which campaign link brought a visitor. A touch is a `source` plus optional `medium`, `campaign` and `content` values, taken from `utm_*` parameters on the landing URL. A landing URL without `utm_source` creates no touch. The values are claims the browser makes, not verified referrals.

The web app writes touches only while consent resolves to granted: an **Accept**, a grant on the marketing site, or the `row` region default (see [Consent and third-party trackers](#consent-and-third-party-trackers)). Declining clears the three app campaign cookies.

| Data                             | Storage                                                                                          | Lifetime                                                                                               |
| -------------------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| Session campaign                 | App cookie `b4m_utm`                                                                             | 30 minutes                                                                                             |
| Last campaign                    | App cookie `b4m_last_touch`                                                                      | 30 days, refreshed on each campaign landing                                                            |
| App first campaign               | App cookie `b4m_app_first_touch`                                                                 | 90 days, not overwritten while present                                                                 |
| Marketing first campaign         | Parent-domain cookie `b4m-first-touch`, set by the marketing site                                | Set by the marketing site                                                                              |
| Consent decision                 | Browser local storage, key `cookie_consent`                                                      | Until cleared from the browser                                                                         |
| Resolved consent, for the server | App cookie `b4m_consent`                                                                         | 90 days, rewritten on each load, cleared when the resolved state goes back to unset; `Secure` on HTTPS |
| Signup attribution               | Your user record (`acquisition`)                                                                 | Account lifetime                                                                                       |
| Purchase attribution             | Stripe subscription metadata `acq_first_*` and `acq_last_*`, and the MongoDB subscription record | No automatic expiry                                                                                    |

The campaign cookies and `b4m_consent` use `path=/` and `SameSite=Lax` and are readable by JavaScript.

At checkout the browser sends whether you consented. With consent, the checkout sends your first and last touches to Stripe (from the cookies, or, when neither cookie holds a touch, the touches stored on your account at signup) as subscription metadata, and the first invoice copies them to the subscription record. Individual and organization checkouts both do this. Admin grants record no touches. Checkouts started from the desktop app never send attribution.

A signup records touches on the new account only when the server reads a `granted` decision. Under the same consent rule, an account less than 30 minutes old that signs in to a registered OAuth client linked to another product records that product as its source and the client in `content`.

Touches already stored in Stripe or MongoDB stay there when you later decline. Deleting your account deletes your user record and removes the touches from subscription records you own. Touches on an organization's subscription record, and the `acq_*` metadata on the Stripe subscription, are not removed.

## Consent and third-party trackers

The web app shows a cookie banner titled **Cookies** with **Decline** and **Accept**. You can reopen it from the link on the sign-in page, or from the account menu under **More > Cookie settings**; once a decision is in force it is titled **Cookie settings** and adds **Close**. Declining after a previous grant reloads the page.

The app uses the first decision it finds: its own stored decision, then the marketing site's shared decision (`b4m-consent-decision`), then a region default from the marketing site's `b4m-region` cookie. Only the `row` region defaults to granted; any other or missing region needs a decision.

Third-party trackers run only when the operator configures them, through build-time variables that are unset by default:

| Vendor           | Variable                                                                   | When it loads                                                                    | What it receives                                                                                                                                                                   |
| ---------------- | -------------------------------------------------------------------------- | -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Google Analytics | `NEXT_PUBLIC_GA_MEASUREMENT_ID`, `NEXT_PUBLIC_GA_MARKETING_MEASUREMENT_ID` | On every page, before a decision                                                 | Page views with the page URL including its query string; `sign_up`, `begin_checkout`, `purchase` and upsell events. With consent, also campaign source, medium and campaign fields |
| Meta pixel       | `NEXT_PUBLIC_META_PIXEL_ID`                                                | Once consent is granted; events from earlier in the same page load are sent then | `CompleteRegistration`, `InitiateCheckout`, and `Subscribe` or `Purchase` with value, currency and transaction id                                                                  |
| Reddit pixel     | `NEXT_PUBLIC_REDDIT_PIXEL_ID`                                              | Once consent is granted; events from earlier in the same page load are sent then | `SignUp`, and `Purchase` with value, currency and transaction id                                                                                                                   |

Until consent is granted, Google Analytics receives the page views and events listed above with `analytics_storage` set to denied. Declining expires the trackers' cookies (`_fbp`, `_fbc`, `_rdt_uuid`, `_rdt_em`, `_rdt_cid`, `_ga`, `_ga_*` and `_gcl_au`).

## Visits and pages

When product analytics is configured (see [Product analytics events](#product-analytics-events)), the server sets a visit cookie, `b4m_vid`, from the visit request the web app sends when it loads: 16 random bytes in hex, `HttpOnly`, `SameSite=Lax`, `Secure` outside local development, expiring 30 minutes after the last page load. It is set regardless of the consent decision. A browser that sends no user agent, or one that identifies as a bot or automated client, gets no cookie. While a visitor who must answer the banner has not answered, a second cookie, `b4m_vid_pending`, holds the visit back until the answer, or until the page is hidden or closed, in which case the event carries no referrer or path.

Each visit sends one anonymous `visit` event under the visit id, with the session campaign when the `b4m_utm` cookie holds one. With consent it also carries the referring site's origin and the landing path. Later pages of the visit send a `page_view` event with the page path, only while consent is granted. Paths are sent without query string or fragment, segments shaped like tokens are replaced with `:token`, and a path holding an `@` is dropped. IP addresses and user agents are not sent on these events.

The desktop app does not send visit or page events.

## Product analytics events

The app sends product events to the operator's analytics service, Overwatch, at the URL the operator configures. Signed-in events name the user by a pseudonym: an HMAC-SHA256 of the account id, keyed by an operator secret. When sent during a web visit, they also carry the visit id.

- Signup funnel: `signup_completed`, `email_verified`, `credits_granted` and `first_value`.
- A daily `active` event (one per visit for internal and test accounts), with the referring page's origin and path (no query string).
- Billing for individual subscriptions and credit packs: `purchase` (amount, currency, kind, billing reason), `payment_failed`, `subscription_ended`, `plan_changed`, `subscription_cancel_scheduled` and `subscription_cancel_reverted`. Organization subscriptions send none of these. Synthetic test accounts, such as personas, send none of these either. The `purchase` for a credit pack, or for the invoice that opened a subscription, carries the visit id the payment started in; the app keeps that id on its payment-attempt record for 90 days and does not send it to Stripe.
- `account_deleted`, on account deletion, except for synthetic test accounts such as personas, with whether it was self-service or admin, whether the account was a subscriber, and days since signup.
- `quest_feature_used`, for admin accounts and accounts with the developer or `rounds` tag, outside API-key requests: the name of each in-app action, at most once per account and feature every 10 minutes on each server.
- Feature use: one event named after the feature, such as `chat`, `image_generation`, `project_created` or `desktop_download`, when an account uses a main feature. Each is sent at most once per account, feature and client each UTC day, except quest sessions and desktop app downloads, which count every time. It carries the client when known (web, desktop, CLI, MCP host or API) and, for a desktop download, the platform. It never carries prompts, titles, file names or ids of your content. A signed-out desktop download is sent with no user. Nothing is sent while an admin is impersonating a user. To avoid repeats, the app keeps a hashed marker of each event for 3 days.
- Gears: `gear_started` when a user presses a gear's button, `gear_unlocked` when a gear is first seen unlocked, and `gear_completed` when its reward is claimed. Each carries the gear's key and kind; `gear_completed` also carries the credits paid, whether any are queued, and the campaign bonus's key when there is one.
- `referral_link_visit` and `referral_link_signup` for share links (see [Share-link referrals](#share-link-referrals)).
- `hop` when a hop is redeemed (see [Verified hops](#verified-hops)).

When a consented campaign touch or a registered OAuth client names another Overwatch product that this deployment holds an ingest key for, the new account's `signup` and its later billing events are also sent to that product, marked self-reported. The `purchase` for a plan sold for another product is also sent to that product when this deployment holds its key. That copy is not marked self-reported, because the server knows the product from the price, and it replaces the self-reported copy that product would otherwise get.

Events already sent stay with the analytics service after account deletion, keyed by the pseudonym.

The operator turns these events off with environment variables:

| Variable                                                | Effect                                                                                   | Hosted default   | Self-host default (`.env.selfhost.example`) |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------------- | ---------------- | ------------------------------------------- |
| `B4M_ANALYTICS_ENABLED`                                 | `false` stops every event the app sends, including visit and page events                 | `true`           | Empty (enabled)                             |
| `OVERWATCH_INGEST_URL`, `OVERWATCH_PSEUDONYM_SALT`      | Both must be set for any event to be sent                                                | `not-configured` | Empty                                       |
| `OVERWATCH_INGEST_KEY`, `OVERWATCH_PRODUCT_INGEST_KEYS` | The host product's key, and other products' keys; a product without a key gets no events | `not-configured` | Empty                                       |
| `OVERWATCH_INGEST_ENABLED`                              | Receiver side: `false` stops this app accepting events and hop mints from other products | `true`           | Empty                                       |

With the self-host defaults, no product events are sent.

## Share-link referrals

You can copy a personal share link, `/r/` followed by an 8-character code stored on your account as `referralCode`. Opening a link whose code belongs to an account sets the cookie `b4m_ref` (`__Host-b4m_ref`, with `Secure`, in production): `HttpOnly`, `SameSite=Lax`, 30 days, cleared by the signup that reads it. A credited signup records the sharer in `referredByUserId` and the time in `referredViaLinkAt`. The cookie is set regardless of the consent decision.

`referral_link_visit` carries only whether the code belongs to an account and which link type was followed. `referral_link_signup` carries the outcome and signup method under the new account's pseudonym. Neither carries the code or the sharer's identity. Test persona signups send no `referral_link_signup`.

## Verified hops

Another Overwatch product can register a click-through to this app as a hop. The app stores the hop in `analytics_hops` for 90 days, or with no expiry once a signup is bound to it. With the source's consent, the hop also holds the source product's session id and its hash of the visitor, plus the requested landing path. With consent, redeeming a hop sets the `b4m_hop` cookie (`HttpOnly`, `SameSite=Lax`, 24 hours) and records the visit on the hop; a signup in the same visit, with consent granted at signup, then stores the source product on your account as `acquisition.verifiedTouch`. Without consent the hop is redeemed with no visit and no cookie.

## In-app activity log

The web and desktop apps report in-app actions (for example integrations gallery views, searches and filters, and the desktop **Ambient glow** switch) to `POST /api/analytics/log-event`. Each action updates a per-user counter and writes an activity row with your user id, name, tags, level, organization and the action's metadata. Neither has an expiry. The apps send these actions regardless of the cookie consent decision. The web app sends nothing while an admin is impersonating a user. For Explore, the web app records visits, Quick look opens and page opens with the tab and the page's public id, and searches with the number of results only, never the search text. The server records when a page is added to or removed from Explore, and why. For suggestions to share one of your own artifacts, the web app records that a suggestion was shown and that its review was opened, with where you saw it, and the server records that one was published, dismissed or brought back. None of these carries the artifact's id or title. The server also keeps, on your account, the ids of the artifacts you dismissed and the end of any pause in suggestions, until you delete the account. For signed-out visitors to Explore, the web app calls `POST /api/explore/public-event` without cookies, and the server adds one to a daily total of visits, page opens or Sign up clicks. That happens regardless of the cookie consent decision. The total holds only the UTC day, the measure and the count; a separate rate limit counter holds the IP address and expires after a minute. Platform admins and organization members who can manage members see per-member login, export and download counts; any member sees the organization's totals.

The integrations gallery trims, lowercases and caps search text at 64 characters before sending it, and sends no text for a query containing `@`. The desktop app sends the **Ambient glow** choice only while you are signed in to the hosted server.

On account deletion your counters are deleted. Activity rows are kept with your user id and name replaced, and with user ids and emails in the row's metadata replaced where they name you.

## Desktop app

### Fleet activity

Bike4Mind Desktop can send activity to a team's Fleet. It sends nothing unless Fleet's installer has written `~/.claude/fleet/bike4mind-desktop.json` with your email, the file has no group or other permission bits (not checked on Windows), and you turn on **Share activity with Fleet** in the **Fleet activity** card of your Profile. The switch is off by default. Turning it off deletes everything not yet sent. Sending does not depend on which server you are signed in to.

Desktop sends OpenTelemetry logs from its main process to the Fleet origin in that file, with the key it holds:

- Your email and Fleet install id from the file, and the app name and version.
- Per reply: an event id, the conversation id, start time and duration, the model, token counts and credits as the reply reports them.
- Per tool call: event id, conversation id, start time, duration and a category (`shell`, `editor`, `browser`, `mcp`, `agent` or `other`).
- Per reply in a git repository: the last two parts of the `origin` remote (for example `owner/name`) and whether files were viewed or edited.

Messages, prompts, model output, tool names, inputs and outputs, file contents, commands and paths are never sent. Unsent events wait in `fleet-activity-queue.json` in the app's data folder. The queue holds at most 5,000 events, dropping the oldest first, and drops events older than 30 days.

### Update checks

Packaged desktop builds check their release feed 15 seconds after launch and every 6 hours. Updates are not downloaded automatically.

## CLI

The CLI checks `registry.npmjs.org` for a newer `@bike4mind/cli` version at most once every 24 hours. `B4M_AUTO_UPDATE=0` turns off the automatic install.

## API keys and client usage

Every request authenticated with an API key writes an `ApiKeyUsageLog` row, except embed-key routes (`/api/embed`). A row holds the route template (no path ids or query string), method, status, latency, client IP, key id and owner, the kind of client, the key's billing owner type, for MCP hosts the host name and tool name, plus the call's outcome, an error cause and the published page id it addressed, and for a key exchanged through a connected app, that app's client id and whether the owner was paying. Streaming completion requests also record start time, correlation id, requested model, outcome and failure code; no prompts, responses or key secrets. Rows expire after 90 days. On account deletion they are kept until then with the user id replaced and the IP removed.

Every signed-in request, except while an admin is impersonating you or sign-in is waiting on a second factor, also records on your user record which client you used (`clientUsage`: web, desktop, CLI, MCP host or API) with first and last seen times and the client version, at most once a day per client and whenever the client version goes up. It is deleted with your account.

## Sign-in and network records

| Data                                                                                  | Storage                             | Lifetime                                                                                                                                                                                     |
| ------------------------------------------------------------------------------------- | ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Signup network details: IP, user agent, and network and country details               | `signupMeta` on your user record    | Full IP for 90 days, then its /24 (IPv4) or /48 (IPv6) prefix; deleted with the account                                                                                                      |
| Each signup and sign-in, with the same fields and the OAuth client                    | `AuthEvent`                         | 90 days; deleted with the account, except that signups from the last 24 hours also leave short-lived signup records, kept for 2 days, that hold hashed identifiers instead of the raw values |
| Your most recent sign-ins with an emailed code (up to 15), with IP and device details | `loginRecords` on your user record  | Account lifetime                                                                                                                                                                             |
| Account security audit entries, with the actor's IP                                   | `UserAuthAuditLog`                  | 365 days; IP and user agent removed on account deletion                                                                                                                                      |
| Apps you signed in to through OAuth, with first and last sign-in times                | `OAuthClientSignIn`                 | Account lifetime; deleted with the account                                                                                                                                                   |
| Waitlist request network: IP prefix only, user agent, and network and country details | `signupNetwork` on the waitlist row | 90 days                                                                                                                                                                                      |

The signup network and country details are copied to Stripe metadata on your Stripe customer and on credit-purchase payments. An organization checkout that creates the organization's Stripe customer copies the purchasing user's values to it. The IP, user agent and email are not copied. On account deletion the values are cleared from your own Stripe customer; they stay on past payments and on organization customers.

A waitlist request can post the person's name and email to the operator's Slack; not every request is posted.

## Account review records

Admins can review records derived from account activity. Usage pattern records are kept 30 days, assessment records are kept 365 days, and manual campaign watches have no automatic expiry.

## Feedback, chat replies and published pages

A feedback report stores the page route (no query string or fragment, long opaque segments replaced), app version, platform, window size, selected model and your user agent. A report can also store the app's most recent problems before it was filed (console errors, unhandled promise rejections and failed requests, with method, route template, status, request id and a clipped message) and, for a chat reply, its finish reason, error text, timeout and retry count. A report from the Desktop app can store the app version, build channel, operating system, the open chat's model and engine, and recent errors the app showed or recorded, with paths shortened and credentials removed; the person filing it can preview these entries or leave them out. Admins see it and it is in the admin CSV export. It is deleted with your account.

Each chat reply stores its timing: phase durations, retries (reason, HTTP status, provider request id, model) and a count of fallback model switches, with no prompt or reply text. It is stored with the reply. Hosted deployments also publish a `ChatRetry` count by deployment stage, reason and model, with no user or reply id.

A reply also stores why it was stopped or failed (a fixed cause and a time) and what it was doing when it ended: the phase, timings, attempt count, the number of characters shown, and counts and sizes of the live updates sent to your browser. These fields are not sent to the apps. A usage record for a chat turn can hold the stop cause, the phase and the character count. Each turn also writes one log line with the reply and conversation ids, the model, token and credit counts and the same facts, and failed live updates log their size and reason. None of these records hold prompt, reply or reasoning text, tool arguments or error messages. Hosted deployments publish `ChatTurnWithoutReply` and `ChatFrameNotDelivered` counts by deployment stage and a fixed label, with no user or reply id.

A published page keeps counters for its owner and admins: views, artifact `save_image` and `search` events, and up to 100 distinct search terms (lowercased, at most 60 characters). Public counters store nothing about the visitor. On a page limited to sign-ins from allowed email domains, each view by a signed-in visitor other than the owner is recorded with the viewer's id, email domain, IP and user agent for 90 days.

## Operational logs and metrics

Hosted API route logs go to CloudWatch with one-week retention; other functions keep logs for one month in production and one week elsewhere unless the function sets its own retention. Self-hosted logs go to the runtime's console output, which you control. API request logs include the request id, route, status, timing, client IP and, for a signed-in request, your user id. Web fetch requests log the target hostname and outcome only; the full URL is sent to the configured web-fetch provider. Credit reservation logs include the billing owner id; their CloudWatch metrics carry only stage, lifecycle and outcome.

## Turning telemetry off

| Who          | Switch                                                                | What it stops                                                                                                                                |
| ------------ | --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Web visitor  | **Decline** in the cookie banner, or **Cookie settings** later        | Campaign attribution, Meta and Reddit pixels, Google Analytics cookies and campaign fields, visit referrer and landing path, and page events |
| Desktop user | **Share activity with Fleet** off (default)                           | Fleet activity                                                                                                                               |
| Operator     | Leave the Google Analytics, Meta and Reddit variables unset           | Those trackers                                                                                                                               |
| Operator     | `B4M_ANALYTICS_ENABLED=false`, or leave the Overwatch variables unset | Product analytics events                                                                                                                     |

The in-app activity log, API-key usage log, client usage, sign-in records and operational logs are recorded regardless of these settings.
