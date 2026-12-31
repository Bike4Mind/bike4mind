---
title: User Management
description: Find, filter, review and act on user accounts from the Users tab and each user's profile page in the Bike4Mind admin panel
sidebar_position: 2
last_reviewed: 2026-12-16
tags: [admin, users, management]
---

# User Management

This page covers the Users tab, each user's profile page, the signup risk review queue, and watches on groups of accounts.

The Users tab and the user profile pages are for full administrators only; no delegated permission opens them. Some actions also need a recent re-verification or two-factor authentication on your own account, as noted below. See [Delegated Admin Permissions](./delegated-permissions.md) for the pages a delegated admin can open.

## Users tab

The Users tab is a single server-driven table with search, filters, built-in and saved views, column sorting, grouping by email domain, and CSV export. The header shows the number of accounts and how many were seen this week: accounts that took any signed-in action in the last 7 days, staff and test accounts included. This is a different count from weekly active users on the Analytics page.

The view, filters, sort, grouping, page, and page size are kept in the URL, so reloading the page or sharing the link restores the same list. The search text is not put in the URL, because it often holds an email address.

## Search

The search box finds users by name, username or email (any part of the value), by an exact user ID, or by an LLM provider identifier. Search waits until you stop typing and returns to page 1. Press `/` to focus it.

### Resolving a provider safety notice

AI providers receive a 64-character lowercase hex identifier for each end user instead of the user's ID or email (OpenAI `safety_identifier`, Anthropic `metadata.user_id`, and the `user` field on image-generation requests). When a provider sends a safety or abuse notice that names one of these identifiers, you can resolve it to an account:

1. Open the **Users** tab in the admin panel.
2. Paste the full 64-character value into the search box. Upper or lower case both work.
3. The matching account appears in the list. Open it to review the profile and activity.

You can also press Cmd/Ctrl+K to open **Admin commands** and paste the identifier there. The matching account is listed with its masked email and its account status; select it to open the profile. The account lookup in **Admin commands** is for full administrators only.

The same lookup is available as `GET /api/admin/users/by-provider-id?id=<64 hex>`. It also accepts a delegated admin holding `support:read`. For an account's own identifier it returns `kind: "user"` with the account's `id`, `name`, `username` and `email` (which can be null). It responds with 400 if the value is not 64 hex characters and 404 if nothing matches.

Every lookup, from the search box, **Admin commands** or the API, is recorded in the admin audit log.

### End users of a platform key

A key granted the `ai:end-user-id` scope serves the end users of another product and names each one with `end_user_id` (see [End users of your product](../api/completions/reference.md#end-users-of-your-product)). The provider then receives a separate identifier for each of those end users. Bike4Mind records each one the first time it is used, so you can resolve it the same way:

- In the Users tab search, the value finds the account that owns the key.
- The API returns `kind: "platformEndUser"` with `account` (the key owner's ID, name, username, and email, or null if that account was deleted), `endUserId` (the product's own identifier for its end user), `apiKeyId` (the key most recently used for that end user), `firstSeenAt`, and `lastSeenAt`. Ask the account owner about the end user it names; Bike4Mind holds no other details about that person.
- `end_user_id` on text-to-speech requests is validated but not sent to any provider, so an end user who only uses text-to-speech has no lookup record and the lookup returns not found for them.

### Granting the platform scope

A full administrator grants `ai:end-user-id` in one of two ways:

- When generating a key for a user, tick **AI: Platform End Users** under **Platform key**, alongside the AI scopes the key needs.
- On an existing key, call `POST /api/admin/user-api-keys/<key id>/end-user-id` with `{ "enabled": true, "reason": "..." }`. Send `"enabled": false` to withdraw it. The change is recorded in the audit log. The key must be active (otherwise 409), and to enable the scope it must already hold `ai:chat` or `ai:generate`. A key holding a dedicated-flow scope, such as an embed or ingest scope, cannot take it.

## Views

The tabs above the table are built-in views. Each one clears the filters and applies its own, and shows its count:

| View | Shows |
|------|-------|
| **All** (default) | Every user |
| **New this week** | Users who signed up in the last 7 days |
| **High risk** | Users whose signup risk assessment is high |
| **Suspended** | Suspended users |

If you set filters by hand that match a view exactly, that view's tab is highlighted.

### Saved views

To keep a combination of search text, filters, sort, page size and grouping, click **Save view** and give it a name. The view appears as its own tab after the built-in ones and is stored on the server, so it follows you to any device. Tick **Share with all admins** to show it to every admin, search text included; only you can change or delete it.

Each saved tab you own has a **...** menu with **Rename**, **Share with all admins** (or **Make personal**) and **Delete**. Deleting a shared view removes it for the other admins too. Opening a saved view always starts at page 1. You can keep up to 50 views.

## Columns

| Column | Details |
|--------|---------|
| User | Avatar, name (or username or email), and email |
| Status | **Suspended**, **Restricted**, **New** (created in the last 7 days), or **Active** |
| Plan | **Paid**: an active or past due Stripe subscription on the account, or on an organization the user owns, belongs to or manages. Every owner, member and manager of a paying organization is Paid. **Comped**: an active admin grant and no paid subscription. **Free**: neither. The user level is separate and shows on the profile page |
| Signed up | How long ago the account was created and its sign-in method; hover for the full date |
| Last active | How long ago the user was last active |
| Clients | The clients the user has used: Web, Desktop, CLI, MCP or API |
| Credits | Current credit balance, marked "(held)" when a signup bonus is held |
| 30d spend | Credits spent in the last 30 days |
| API keys | Number of live API keys |
| Risk | Signup risk band: High, Medium, or Low |
| Verdict | The signup verdict, and the AI advisory badge when there is one |

A dash means there is no value, or it could not be read. Click a row to open the user's [profile page](#user-profile-page). The row's **...** menu has **Open profile**, **Copy user ID** and, when the user has an email, **Copy email**; using it does not open the row.

### Selecting rows

Use the checkboxes to select rows. Shift-click selects a range, and `x` toggles the focused row. Changing a filter, the view, the search or the grouping clears the selection; moving between pages or changing the sort keeps it. While fewer users are selected than match, **Select all N matching** extends the selection to every user that matches the current filters.

### Bulk actions

While rows are selected, a bar under the table offers these actions (on a narrow screen they sit in one **Actions** menu):

| Action | Effect |
|--------|--------|
| **Suspend** | Blocks sign-in and API access, ends live sessions, disables their API keys, and cancels the Stripe subscriptions of the users and of organizations they own, without a refund. Credits are kept |
| **Restrict** | Turns off AI features and outbound actions such as email, invites and publishing; users can still sign in and reach their data |
| **Adjust credits** | **Set to**, **Add** or **Remove** credits; every change is written to the credit ledger. Removing stops at 0 |
| **Revoke API keys** | Disables every active API key the users own and closes open connections. Keys created later are not affected |
| **Add tag** | Adds a tag of up to 64 characters to users who do not have it yet |
| **Contain** | Suspends the users, removes any positive credit balance (a negative balance stays) and revokes their API keys, together for each user. It cancels Stripe subscriptions like **Suspend**. Optionally also blocks new signups from their email domains |

Each action opens a dialog with a dry run: how many users will change, how many already match and are skipped, who is excluded, a sample of the users, and how many API keys and credits are affected. Full administrators, including you, are never included. A reason is required and is recorded in the audit log for every user.

- A batch is limited to 500 users. If more match, narrow the filters first.
- **Adjust credits** is limited to 100,000 credits per user and 1,000,000 net credits per batch.
- **Also block their email domains for new signups** (Contain only) adds the users' email domains to the blocked email domains setting before any user is changed. The dry run lists the domains it would block, the ones already blocked, and the ones skipped as public mail domains. The skip list is not exhaustive, so check the domains before you confirm.
- If the matching users change between the dry run and the confirm, nothing is applied and the dialog shows the new count to confirm again.
- When second-admin approval applies to a batch, it is submitted for approval instead: no users change until another admin approves it under **Approvals**.
- A batch can stop part way or fail for some users. The result tells you how many were not changed, so you can run it again for the rest.
- After a bulk action, an **Undo** button is shown for 30 seconds. Only the admin who ran the batch can undo it. It restores the batch and unblocks the email domains the batch added (domains that were already blocked stay blocked). Sessions that were ended stay ended, and canceled Stripe subscriptions stay canceled.

### Recent activity

The **Recent activity** button switches the tab to a panel of recent user activity across the platform. Click it again to return to the list.

## Filtering

Click **Filter** to add a filter chip. Each chip shows its current value; click it to change the value, or remove it. **Clear filters** removes them all.

| Filter | Values |
|--------|--------|
| Status | Active, Suspended, Restricted |
| Plan | Paid, Comped, Free (as in the Plan column) |
| Risk | High, Medium, Low (users with no risk assessment match none of these) |
| Signed up | Last hour, day, week, or month |
| Sign-in method | Email, Google, GitHub, Facebook, Apple, Okta, SAML |
| Email verified | Verified, Not verified |
| API keys | Has keys, No keys |
| Organization | One or more organizations, or **No organization** |
| Tags | One or more tags, including **Admin** for full administrators |

The **Signed up** column shows the first provider linked to the account, or Email when none is linked. The **Sign-in method** filter matches any linked provider, and Email matches only accounts with no linked provider. An account created with an email code that later linked Google shows as Google, and appears under the Google filter but not Email.

Filters are applied on the server, so they cover every user, not just the current page. Changing a filter returns to page 1.

## Grouping by email domain

Set **Group by** to **Email domain** to list users under a header per email domain, with the user count for each. **Show only this domain** on a header filters the list to that domain (subdomains included). When too many accounts match to group them all, a warning says so.

## Sorting

Click the **User**, **Signed up**, **Last active**, or **Credits** column header to sort by it; click again to reverse the order. The default is **Signed up**, newest first. Changing the sort returns to page 1.

## Pagination

The footer below the table shows the range of rows on the page (for example "1 to 25 of 1,234"), a **Rows per page** selector (25, 50, or 100; 25 is the default), and previous and next page buttons.

## Creating a user

Click **New user** to open the **Create new user** dialog. The form has three sections, and **Create User** stays disabled until every basic field is filled and at least one tag is selected.

### Basic Information

| Field | Required | Description |
|-------|----------|-------------|
| Username | Yes | Username for the account |
| Email | Yes | Must contain `@` |
| Full Name | Yes | Display name |

### User Settings

| Field | Default | Description |
|-------|---------|-------------|
| User Level | DemoUser | One of: DemoUser, PaidUser, VIPUser, ManagerUser, AdminUser |
| Admin Privileges | Unchecked | Grants admin access; linked to the "Admin" tag |
| User Tags | At least 1 required | For external users, the "Customer" tag is recommended |

Creating an account with admin access needs a signed-in session and a recent re-verification.

### Resources

| Field | Default | Description |
|-------|---------|-------------|
| Initial Credits | 10,000 | Starting credit balance |
| Storage Limit (MB) | 1,000 | Maximum storage allocation |

## Export

The **Export CSV** button exports all users matching the current search and filters as a CSV file named `users.csv`, newest first. It is disabled when no users match. The CSV includes the following columns:

| Column | Description |
|--------|-------------|
| Name | User's display name |
| Organization | Organization name |
| Username | Login username |
| Email | Email address |
| Logins | Total number of logins |
| Last Login | Timestamp of most recent login, or N/A |
| Created At | Account creation timestamp |
| Is Admin | Yes/No |
| Is Banned | Yes/No |

The export includes all matching users, not just the current page, up to 15,000 rows. If the export hits that cap, a message asks you to narrow the filters to export the rest.

## User profile page

Each user has a full-page profile at `/admin/users/<userId>`, opened by clicking the user's row in the Users tab or **Open profile** in the row menu. The **Users** link at the top returns to the Users tab.

The header shows the user's name, email, user ID, avatar, account status, user level, home organization, signup method, and created and last-active dates. **Adjust credits** and **Suspend** are quick actions (**Suspend** is hidden while the user is suspended). The **More actions** menu holds the other account actions.

The page has seven tabs. The selected tab is kept in the URL (Overview is the default and has no parameter), so a link can open a specific tab.

| Tab | URL value |
|-----|-----------|
| **Overview** | none |
| **Activity** | `?tab=activity` |
| **Credits** | `?tab=credits` |
| **Billing** | `?tab=billing` |
| **API keys** | `?tab=keys` |
| **Sign-ins** | `?tab=signins` |
| **Admin log** | `?tab=admin` |

The home organization pays for work that does not name an account, such as Slack chat, file indexing and API requests. It is the account the user last picked, or the first organization they joined if they never picked one. **Clear home org**, on the organizations card, returns that work to their personal balance until they pick an account or join another organization. It does not change their memberships, roles or access to team pages.

Old links of the form `/admin?userId=<userId>` redirect to the user's profile page. An unknown or malformed user id shows **User not found**. Any other loading error shows "This user could not be loaded" with **Try again**.

### Account actions

The **More actions** menu contains **Edit profile**, **Log in as user**, **Send message**, **Grant subscription**, **Apply package**, **Change role**, **Manage product access**, **Compliance record**, **Export user data**, **Restrict account** (or **Lift restriction**), **Move to limited tier** (or **Remove limited tier**), **Schedule deletion (user request)** (or **Cancel scheduled deletion**), **Erase user data** and **Delete user**.

- **Edit profile** changes the name, username and email. Click **Save profile**; the dialog closes when the save succeeds. A field error shows inline, so you can correct it and save again. An email change has to be confirmed by the user, and needs a recent re-verification.
- **Log in as user** opens a session as the user. It needs two-factor authentication on your own account.
- **Send message** sends the user a message with a subject; both fields are required.
- **Grant subscription** grants an **Individual Plan** or a **Team Plan**. It is also on the **Grant** button of the Subscription card.
- **Change role** needs a recent re-verification.
- **Suspend** signs the user out and cancels their Stripe subscriptions without a refund. It can also wipe their credits. Clicking **Undo** right after the suspension gives wiped credits back but does not restore the subscriptions. If the [grant limits](./delegated-permissions.md#grant-limits) refuse the credits, the account is still reinstated and you give them back with **Adjust credits**. The **Reinstate** action restores neither the subscriptions nor wiped credits.
- **Suspend all linked**, on the card that lists linked accounts, suspends every active linked account in one confirm. The dialog lists each balance and can also set them to 0, which starts ticked when the reason shown to the user is multiple accounts to obtain free credits or automated misuse. **Undo** treats each account like **Suspend** does, and names any account whose credits you must give back with **Adjust credits**.
- **Restrict account** turns off AI, email, invites, tools and publishing; the user can still sign in.
- **Delete user** asks you to type the account's email (or its user ID if it has no email), then click **Delete user permanently**. Deleting returns you to the Users tab.

### Access card

The **Access** card on the Overview tab shows the user's role (changed with **Change role**), admin roles, admin permissions, product access (changed with **Manage**) and tags. To give a user part of the admin area without making them a Super Admin, edit their **Admin permissions** there. See [Delegated Admin Permissions](./delegated-permissions.md#granting-permissions). You cannot edit your own admin permissions or a Super Admin's. The user level shows in the header and cannot be edited on the profile.

### Recorded API requests

Open **API keys > Recent API requests** to inspect each recorded call's time, method, endpoint, response status, latency, IP, key and completion outcome. Filter by key and UTC date range, use **Load more requests** for older records, or **Refresh** to check for new activity. **All keys, including deleted keys** includes retained requests from deleted keys. Endpoint query strings and fragments are omitted from this view. **No response recorded** means the request start was captured without a response, and **Not captured** means the record has no completion details.

The **API requests** filter in **Activity** shows these same requests alongside the other timeline sources. Adjacent matching calls within a minute are grouped; the count covers loaded activity. Click a request to open **API keys** for individual records. A failed response is marked for attention; it does not establish abuse.

Records are retained for 90 days and cover only recorded API-key requests. An empty result does not establish that no requests were attempted. If a read fails, use the retry action rather than treating the error as inactivity.

### Risk flags

Under the profile statistics, named risk badges show activity that needs a closer look. Click a badge to see the evidence behind it. From the evidence, **View in timeline** opens the Activity tab, **View credits** opens the Credits tab, and **Open compliance** opens the moderation history.

**No risk flags** means no badge applies; it does not establish that the account is safe. If the flags cannot be loaded, use **Try again**; a read failure is shown separately from an empty result. The flags can be read only with a signed-in admin session, not with an API key.

### Internal notes and tags

On a user's profile, **Overview > Internal notes** stores plain-text support context. Reading notes requires `support:read`; adding, editing and deleting them require `users:moderate`. Full administrators have both permissions (see [Delegated Admin Permissions](./delegated-permissions.md)). Notes show their original author and time, and **View history** shows attributed revisions. **Delete note** hides a note while retaining its history; **Undo** on the notification restores it. Legacy inline notes remain visible but read-only. Impersonated sessions cannot write notes.

In **Access > Tags > Edit**, add or remove free-form tags, then click **Save tags**. Saving requires `settings:manage`. Tags are limited to 100 distinct values of 1 to 64 characters. Role and product-access grants use their own actions and cannot be changed through the tag editor. The audit records note actions without note bodies.

Use **Reload notes** or **Reload history** after a read failure. A stale note version or tag snapshot is rejected: reload and reapply the change to the current state.

## Signup risk review

Open **Risk review** in the admin sidebar to review accounts flagged at signup. Accounts whose signup credits are held are listed too, marked **Credits held**. The page opens for full administrators and for delegated admins with `support:read` or `users:moderate`.

While a review is pending, the account's AI access is held, including free models and AI requests through API keys. The user can still sign in and reach their data. The AI refusal message tells them to contact support to request a review.

- **Approve account** lifts the review hold. It needs `users:moderate` and `credits:adjust`. Approval does not remove a separate restriction or suspension. Approving an account marked **Credits held** also pays its held signup credits.
- **Undo**, shown for 30 seconds after an approval, restores the review hold. It does not take back credits that were paid.
- **Suspend account** suspends an abusive account. It needs `users:moderate`.

Select several rows to use **Approve accounts** or **Suspend accounts** on all of them. If an approved user still cannot use AI, check for a separate restriction or suspension, and their plan and credit limits.

## Detections and watches

In **Detections**, open a row with **Review** (it reads **View review** once the row has a verdict), and check the linked accounts and their Activity before you record a verdict. Recording a verdict needs `users:moderate`. The list starts with the most urgent rows; **Sort** changes the order. **Group by** puts linked accounts together as a case, puts a single account's rows together, or lists every row on its own, and **Save and next** moves through the rows in the order shown. The arrow on a detection opens its details in place: what the detector saw, the accounts, the rules version and the network. On a case, **Review** opens its first unreviewed detection. On a phone each row stacks into a short card. The page has three views: **Review** (the queue, shown first), **Watching** and **Detector accuracy**. The **How this page works** button in the header opens a guide. A short three-step summary also shows above the queue until you close it; that choice is kept in your browser.

### Accounts still active in confirmed cases

Recording **Confirmed abuse** does not suspend the accounts in a case. When accounts linked directly to a confirmed case detected in the last 30 days are still active, a notice above the filters shows how many. Choose **Review and suspend** to open the bulk suspend dialog for them; nothing changes until you confirm it, which needs `users:moderate`. The same accounts count toward the **Detections** badge in the sidebar.

If an account is fine, open the case's evidence and choose **Keep active** next to the account, then give a reason. The account leaves the notice and the badge, for later cases too, until someone chooses **Undo**. Both changes are recorded in the audit log.

### Watching a group of accounts

When you need more time, create a watch: choose **Watch** on a detection row or **Watch campaign** in its review, or **Watch these accounts** on the dashboard's AI advisory. In the **Watch accounts** dialog, give the watch a name (up to 80 characters) and a reason, then click **Create watch**. The watch saves the exact group of accounts you selected, up to 500. A group with omitted accounts cannot be watched. If those exact accounts already have an open watch, it opens instead.

Open watches are listed under **Watched campaigns** in the **Watching** view of Detections, and the admin dashboard shows how many are open. Open a watch to see each account's status and current credits, with links to the profile and **View activity**, and when it was last checked. Choose **Refresh account data** to reload the details, **Mark checked** after reviewing activity, or **Assign to me** to take ownership. **Close watch** when monitoring is done; the Closed list lets you **Reopen watch** later.

Watches are manual: they do not send alerts, run an AI assessment, change a verdict, or suspend an account. Membership does not grow when new detections arrive. Deleted accounts are removed from watches, and a deleted owner's assignment is cleared. Watches stay until you close them.

Watches are available only to full administrators; delegated permissions do not open, create or change a watch. Every change needs a reason, which is recorded in the audit log.

### Blocking future grants

If your review supports it, **Review blocking future grants** opens a dry run for the exact accounts in the group. It needs `credits:adjust`, and it is not offered for an incomplete group or one over 100 accounts. After the preview, give a reason and confirm. This blocks further signup grants and pauses queued rewards; credits already paid and account access stay unchanged.

## Troubleshooting

### User cannot sign in

- Check the account status in the profile header: a suspended account cannot sign in.
- Users sign in with a one-time code sent to their email, or through a sign-in provider such as Google, GitHub, Apple, Okta or SAML. Check that the email on file is correct, and compare the **Signed up** column with how the user says they sign in.
- A user can add an email address from **Profile > Email Address > Add Email** and confirm the verification link.
- Check the **Sign-ins** tab, which shows each sign-in's IP address, location and device.

### Credit issues

- Check the **Credits** tab.
- Use **Adjust credits** if a discrepancy is confirmed.

## Security notes

- One-time sign-in codes expire, can be used only once, and allow a limited number of attempts.

---

## Related Articles

- [Admin Dashboard Overview](./overview.md) - Overall admin panel navigation
- [Email Verification](./email-verification.md) - Managing email verification status
- [User Migration](./user-migration.md) - Bulk user migration
- [Delegated Admin Permissions](./delegated-permissions.md) - Permission model for delegated admins
- [Analytics](./analytics.md) - User activity analytics
