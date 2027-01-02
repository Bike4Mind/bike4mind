---
title: Delegated Admin Permissions
description: How delegated admin permissions work, their current coverage, and full-admin rules
sidebar_position: 3
last_reviewed: 2026-12-28
tags: [admin, permissions, security]
---

# Delegated Admin Permissions

A delegated admin holds one or more named permissions instead of full admin access. API routes check the permission declared for each HTTP method. Console access is separate: a delegated admin can enter only when a tab supports one of their permissions, and sees only those tabs. See [Console tabs](#console-tabs) for the current list.

Full administrators (the legacy `isAdmin` flag) have every permission implicitly, including `credits:self_grant` and `credits:approve_self_grant`. Account-action safeguards still apply, including the role-change rules below.

## Permissions

The table gives examples of current route coverage. A permission does not automatically unlock every operation in its category.

| Permission | Current coverage |
|------------|------------------|
| `support:read` | Read admin reporting, audit, approval, security, and settings pages, and internal notes (see [Support reads](#support-reads)) |
| `logs:read_restricted` | Open a model log's full content, view a moderation incident's image (step-up verification required), and read the bodies of dead-letter messages on restricted queues (the dead-letter page itself also needs `support:read`). Also lets you browse the model log list and the moderation incident list and summary. Marked Sensitive |
| `credits:adjust` | Manage signup grants, credit grants, organization credits and seats, and subscriptions, including Stripe cancel and resume; reset a data lake's embedding spend meter |
| `gears:reset_claims` | Reset a user's claimed gear reward or campaign bonus so it can be claimed again. A paid claim's credits are taken back; a queued one is cancelled. Not included in `credits:adjust` |
| `users:moderate` | Suspend, restrict, and limit regular accounts; edit a regular account's name and username (changing its email also needs `users:impersonate`), and sign it out of a single session; manage abuse response, email verification, signup risk, published pages, and internal notes |
| `users:impersonate` | Start Login as User (MFA required), change a regular account's email together with `users:moderate`, and view a user's support access history. Marked Sensitive |
| `keys:revoke` | Revoke or restore a user's API keys, revoke all of them, and change API key trust. Rotating a key or generating one for a user also needs `users:impersonate`, because the response is a working secret. API keys with admin-provisioned scopes can only be generated or rotated, or such a scope granted on an existing key, by a full administrator |
| `users:delete` | Schedule or cancel account deletion, delete an account, and request a data subject erasure (deleting an account and requesting an erasure need step-up verification). Marked Sensitive |
| `users:export` | Request and download a data subject export of another user's account (both need step-up verification). Marked Sensitive |
| `settings:manage` | Edit admin settings (except the settings that constrain delegated admins, such as the approval thresholds and MFA enforcement, which need a full administrator), manage tags and modals, configure Slack workspaces and start a Slack app install, delete identity providers and partner signup rules, and recalculate a user's storage usage |
| `models:curate` | Publish curated model catalog versions, and set or remove the `platform` trust label on a callable function and choose whether it is offered to every signed-in user |
| `analytics:read` | Open the Dashboard, Revenue & payments, and Credits tabs and read the reports behind them, which include payer and subscriber names and emails (see [Analytics access](#analytics-access)) |
| `status:manage` | Create, publish, update, resolve, reopen and annotate status page incidents, and pin or suppress a component's state or edit how it is shown. Changes to public output need a step-up verification that stays valid for an hour. Retracting an incident, correcting component history, lowering an incident's classification, and any public change to a security-classified incident need a full administrator. Also create, edit, publish and retire the products the status page reports on; setting or clearing where a product's probe traffic may go needs a full administrator. `support:read` can also read the status page and the product list, but not a product's probe settings, and not the drafts, internal notes or detection evidence of a security-classified incident |
| `orgs:manage` | Create a plain organization, add an existing user to an organization directly (but not yourself), and manage any organization's roster: see its members, remove members including managers and billing managers (but not co-owners), and create, rename and assign its groups. It does not assign roles, transfer a removed member's content, share projects into groups, manage domain claims, or cover billing, credits, seats, API keys, integrations, policies, the audit trail, or owner actions such as transferring ownership or deleting the team. Setting seats, a billing owner or a personal organization at creation, and changing a member's role from the admin console, need a full administrator. Also opens the Spaces admin page, which lists every Space with its owner and shows a Space's members with their email addresses, and lets you delete a Space or remove a member. Marked Sensitive |
| `identity:manage`            | View identity providers, OAuth clients (list, stats and roles) and partner signup rules; edit an existing relying-party OAuth client's settings (redirect URIs, scopes, active state, rate limits) and rotate its secret; create and edit partner signup rules that grant no entitlements, signup credits, subscription, grant package or organization and add only plain tags. Creating or editing identity providers, registering an OAuth client, editing a first-party OAuth client or rotating its secret, setting or removing an OAuth client's federated identity provider, saving a partner signup rule that grants entitlements, credits, a subscription, a grant package or an organization, or that adds a managed tag or a tag that gates a data lake, and the partner rule backfill need full admin access. Deleting an identity provider or a partner signup rule, and editing an OAuth client's roles, need `settings:manage`. Marked Sensitive                                                                                                                                                                                                                                                                                                                                                                   |
| `files:repair` | Retry groups of files that could not be made searchable, on the File repair page. The page shows counts by cause and age only, never file names or owners |
| `credits:self_grant` | Add credits to an organization you belong to without a second admin approving (see [Credit grants to your own account](#credit-grants-to-your-own-account)). Grants to your own account still follow the [grant limits](#grant-limits). Super Admins hold it |
| `credits:approve_self_grant` | Approve credits another admin adds to their own account, or an organization they belong to, and any grant above 100,000 credits in 24 hours; together with `credits:adjust`, grant other users up to 500,000 directly (see [Grant limits](#grant-limits)). Super Admins hold it |

Permissions are enforced per route. Most routes declare their permission to the `adminApi` middleware, which checks it before the handler runs. Some checks run inside the handler instead, for example the `users:moderate` check on the user-update API, the extra `users:impersonate` check on an email change, the key rotation and generation checks, and the `orgs:manage` checks on organization routes outside the admin API. Listing a user's API keys needs `support:read`. `orgs:manage` is enforced by `adminApi` on the admin organization membership and Spaces routes, and inside the handler or the organization services on the other organization routes. `identity:manage` is enforced by `adminApi` on the identity provider, OAuth client and partner signup rule routes; the first-party client and federated identity provider checks on an OAuth client edit, the first-party check on a secret rotation, and the check on what a partner signup rule grants run inside those handlers.

Neither `users:impersonate` nor `keys:revoke` lets a delegate log in as an account with admin access or change or issue its API keys: only a full administrator can do those. When approvals are turned on, impersonating an account with admin access also needs another full administrator's approval. Per-key rate limits require `users:moderate` and the same target safeguard.

Legacy user profile edits and balance adjustments require full admin access. The user-update API accepts only moderation fields from a `users:moderate` delegate. Bulk APIs check each action's permission, including at undo time; credit actions still need `credits:adjust`, key revocation needs `keys:revoke`, tags need `settings:manage`, and blocking or unblocking email domains needs full admin access. The Users list, its summary and CSV export, and a user's activity, timeline, sign-ins, sessions, linked accounts, compliance, risk evidence, and signup cluster accept `support:read` or `users:moderate`. The Users console page itself remains full-admin-only.

## Support reads

`support:read` is read-only. Routes declare it for reads: `GET` requests, plus one `POST` that reads signup verdicts for a page of the Users list. Four writes also declare it, and their handlers make their own check: approving a request also needs the permission the request names, rejecting one needs that permission too unless it is your own request, and signing off an audit entry or removing a sign-off needs full admin access.

`support:read` alone does not open a model log's content or show a restricted dead-letter message body; both need `logs:read_restricted`. A model log text search needs a support case and is recorded before results are served. Without `logs:read_restricted` it matches model and tool names, not prompt text. A delegate calling with an API key never sees a restricted dead-letter message body.

A delegate cannot open a notebook, a model log, or a moderation incident image whose owner account no longer exists, has admin access, or is scheduled for deletion. A full administrator can open such content when the owner no longer exists. While an owner is scheduled for deletion, nobody can open their notebooks or model logs; a full administrator can still open their moderation incident images.

It covers the read side of:

- Reporting: analytics (including cross-organization event aggregates), spend, usage, model metrics and the model log list, event metrics, help analytics, and retrieval rate.
- Oversight: the audit log, approvals, webhook and integration audit logs, published-page reports, Stripe disputes, and shadow detections.
- Operations: the cross-user app file list, stuck agent executions, the dead-letter queue list and history, integration health and demand, and QA runs.
- Security: the security dashboard, including firewall traffic and blocked requests.
- Configuration: system prompts, tool definitions, gears, email templates and campaigns, OAuth clients, partner signup rules, voice agents, and the GitHub connection.

Firewall reads and the GitHub reads that call the GitHub API stay on `support:read` and are rate-limited.

Some pages whose edits need `settings:manage` also open to `settings:manage` alone for reading, so a settings manager does not need `support:read` to see what they edit. Their reads accept either permission. The **Tools**, **Gears** and **Stuck executions** tabs work this way. **Security** and **Rapid reply** need `support:read` to open; their writes also need `settings:manage`.

## Credit and subscription access

Credit, grant, and subscription reads accept either `support:read` or `credits:adjust`. Writes require `credits:adjust`, except resetting a gear reward or campaign bonus claim: that needs `gears:reset_claims`, which also covers taking back the credits the claim paid. Subscription actions are disabled when you hold only `support:read`. The approvals queue still requires `support:read`; credit permission alone does not open it. The Revenue & payments and Credits tabs need `analytics:read` (see [Analytics access](#analytics-access)).

## Analytics access

`analytics:read` opens the Dashboard, Revenue & payments, and Credits tabs and the reports only they use. `support:read` alone does not open those tabs. Reads those tabs share with other pages, such as the model price list and the analytics overview, accept either `support:read` or `analytics:read`. The Analytics tab still opens with `support:read`. The Billing role template includes `analytics:read`. A role created from that template earlier keeps the permissions it was created with, so add `analytics:read` to it to keep its holders on Revenue & payments. On **Subscriptions**, the summary tiles show their sparklines only with `analytics:read`. The Credits tab's User credits list stays full-admin-only: `analytics:read` opens Economy, Margins, Org usage, API usage, Side apps, ElevenLabs, Ledger and Adjustments, but not the user search.

As a credit delegate, you cannot change your own account, an account with admin access, or an organization you belong to. This includes organizations you own, administer, bill for, or have joined. Full administrators are not held to these target checks; their grants to themselves follow the rules below. When approvals are turned on, an organization grant or top-up above the configured approval threshold waits for another admin with `credits:adjust` to approve it.

### Credit grants to your own account

An admin's grant to their own account, or to an organization they own, administer, bill for, or have joined, is a self-grant. How it runs depends on the operation:

- A credit adjustment on your own profile, or a subscription grant to yourself or an organization you belong to, follows the [grant limits](#grant-limits): up to 100,000 credits in 24 hours runs at once. Above that, the whole grant waits for another admin to approve it under **Approvals**, and needs the typed confirmation `I UNDERSTAND` and a reason. This applies to Super Admins too.
- A top-up for an organization you belong to, or a new organization grant that names you as owner, waits for approval, whether or not approvals are turned on and whatever the approval threshold, unless you hold `credits:self_grant` and are not impersonating another user.

A grant held for approval shows "Submitted for approval" instead of a new balance.

- Only an admin who holds `credits:approve_self_grant` can approve it. Super Admins hold it, and a delegated admin can be given it. To see the **Approvals** tab a delegated admin also needs `support:read`. You cannot approve your own request.
- An adjustment held for approval must be sent on its own. Make any other profile change separately.
- On an organization profile, editing the balance up for an organization you belong to is refused unless you hold `credits:self_grant` and are not impersonating. Use **Top up** instead, so the grant can be approved.
- Changing the per-cycle credit override of a subscription you own, or of an organization whose billing owner you are, is refused. On a subscription of another organization you belong to, raising or clearing the override is refused unless you hold `credits:self_grant` and are not impersonating; lowering an existing override is allowed.
- Removing credits from your own account does not need approval.
- An admin who holds `credits:self_grant` skips the approval for organization grants and top-ups. Super Admins hold it, so theirs run at once unless they are impersonating another user. A delegated admin with `credits:adjust` cannot credit their own account at all.
- Granting or revoking `credits:self_grant` or `credits:approve_self_grant`, directly or through a role, also needs you to hold that permission.

To give a delegated admin either permission without using the admin console, an operator with database access runs:

```bash
pnpm db:grant-explicit-admin-permission <email> credits:approve_self_grant
```

The script writes no audit entry, so prefer granting from the admin console.

Every grant to your own account, approved or exempt, is recorded in the audit log and flagged as a self-grant.

A user's profile requires full admin access, and the Organizations tab opens only with `orgs:manage` (see [Console tabs](#console-tabs)). A `credits:adjust` delegate reaches credit operations through their permission-gated APIs; in the console, **Subscriptions** and the **Pending** section of **Invite Center**, which holds **Held signup grants**, are their entry points.

### Grant limits

Grant limits count the admin-granted credits a user received in any rolling 24 hours, summed across every admin. They apply to the credit adjustment on a user's profile, the Users list bulk credit adjustment, and subscription grants. A team grant to an existing organization counts against that organization instead of the member, so granting to each of its members cannot raise its total past the limit. Deductions are never limited.

- An admin who can grant credits can grant a user up to 100,000 credits in 24 hours at once. For a full administrator that includes their own account; a delegated admin cannot credit their own account.
- A grant that takes the user above 100,000 becomes one approval request for the whole amount, and nothing is granted until it is approved. It needs the typed confirmation `I UNDERSTAND` and a reason. The dialog says so before you submit and offers a **Grant N now** button for the credits you can still grant at once.
- Only an admin who holds `credits:approve_self_grant` can approve it. Super Admins hold it. You cannot approve your own request, or a grant to your own account or an organization you belong to.
- An admin who holds `credits:approve_self_grant` and `credits:adjust` can grant other users up to 500,000 credits in 24 hours at once, with `I UNDERSTAND` and a reason above 100,000. A grant to their own account above 100,000 always needs another admin's approval, even for a Super Admin.
- When the approval settings hold such a grant that takes the user or organization above 100,000, only another admin who holds `credits:approve_self_grant` can approve it.
- No grant takes a user or organization above 500,000 credits in 24 hours, approved or not. Subscription grants are the exception: above 100,000, approval is their control.
- During Login as User, every grant is limited to 100,000 at once, whatever permissions the account holds.
- A bulk adjustment cannot ask for approval or the typed confirmation, so it refuses the users it would take above 100,000 and grants the rest.
- A refused grant states how many credits the user or organization received in the last 24 hours and how many more you can grant.
- An approved grant is checked again against the 500,000 limit when it runs, and is refused if it would go over.
- The credit adjustment and subscription grant dialogs list the user's last three admin grants in the last 24 hours, with the date, the amount and its value, and the granting admin.
- The three grant dialogs show the grant's value at a fixed $6 per 10,000 credits.

## Console tabs

| Tab | Opens with |
| --- | --- |
| Modals, What's new, AI operations, System health, Slack workspaces, Team, General, System prompts, System secrets, Release notes | `settings:manage` |
| Identity providers | `settings:manage` or `identity:manage` |
| OAuth clients | `identity:manage` |
| Retrieval, Webhook audit logs, Help analytics, Spend explorer, API key scopes, Legacy API keys, Spend monitor, Integration demand, Audit log, Approvals, Disputes, Detections, Analytics, Model metrics, Slack metrics, Security, Rapid reply, Roles, Models, Dead letters | `support:read` |
| Dashboard, Revenue & payments, Credits | `analytics:read` |
| Status page | `support:read` or `status:manage` |
| File repair (retrying a group needs `files:repair` or `settings:manage`) | `support:read`, `files:repair` or `settings:manage` |
| Tools, Gears, Stuck executions | `support:read` or `settings:manage` |
| Subscriptions | `support:read` or `credits:adjust` |
| Invite Center | `credits:adjust` or `identity:manage` |
| Email verification, Signup domain holds, Risk review, Rate limits, Published pages, Text moderation review | `support:read` or `users:moderate` |
| Model logs, Moderation review | `logs:read_restricted` |
| Organizations, Spaces | `orgs:manage` |

Other tabs require full admin access. On Identity providers, an `identity:manage` or `settings:manage` delegate can read; creating and editing need full admin access and deleting needs `settings:manage`. On OAuth clients, `identity:manage` covers viewing, editing a relying-party client's settings and rotating its secret, while registering a client, changing a first-party client or changing a client's federated identity provider needs full admin access and role edits need `settings:manage`. Partner signup rules live in **Invite Center**: an `identity:manage` delegate who opens it sees only the **Partner signups** section and can save rules that grant no entitlements, credits, subscription, grant package or organization and add only plain tags (the rest, and backfill, need full admin access), and a `credits:adjust` delegate sees only the **Pending** section, which holds **Held signup grants**. Moderation review needs `logs:read_restricted`, not `users:moderate`, because the incident view shows the flagged images; recording a verdict inside it still needs `users:moderate`. A delegate cannot open an incident image, a model log, or a restricted dead-letter message body that belongs to an account with admin access or one scheduled for deletion. On Organizations, an `orgs:manage` delegate can list, create and open organizations and manage their rosters and groups; the credit, billing, segment, group type, API key, storage and profile edit controls need their own permissions or a full administrator, and are disabled or hidden otherwise. Inside an open tab, an action the delegate cannot perform is disabled and names the permission it needs, such as "Missing permission: users:moderate". A link into a tab the delegate cannot open, such as **Open in Credits** on Analytics, is disabled the same way, with the reason on hover. A detail page under a tab the delegate cannot open, such as a user profile, shows "Full admin access required" in place of the page.

## Full-admin-only actions

Some actions have no delegated permission yet and require full admin access:

- Editing an organization's credit balance through the organization edit form. Use the permission-gated credit APIs instead.
- Adding, editing, importing, or deleting business links and their categories.
- Giving a skill global read or write access, and reviewing legacy global skills.
- Listing recent signups and downloading the full user list from the `/api/users` API.
- Reading admin-only help articles, in the help center and in help chat.
- Adding or removing an account tag, grant package tag or default tag that a data lake uses as its access gate.
- Deleting a grant package. It must be inactive and unreferenced, and the deletion is audited with the package as it was.

## Admin roles

An admin role is a named set of delegated permissions that you give to several admins at once. An admin's effective permissions are their direct permissions plus the permissions of every role they hold; roles only add access and never include full admin. See [Admin Roles](./admin-roles.md) for templates, management rules and how roles appear in the access review.

## Granting permissions

To grant or revoke delegated permissions or [admin roles](./admin-roles.md), open the user's profile. On **Overview**, the **Access** card lists the user's **Admin permissions**. Choose **Edit**, select the permissions the user should hold, enter a reason, and confirm. You may be asked to verify your identity again before the change is saved.

- Only a full administrator can change delegated permissions. Holding `settings:manage` does not let a delegate grant permissions.
- You cannot change your own permissions.
- A Super Admin already holds every permission, so you cannot grant one anything. Change their role to limit their access.
- You can grant or revoke `credits:self_grant` or `credits:approve_self_grant`, directly or through a role, only if you hold it yourself.
- Every grant and revocation is recorded in the audit log with the reason, and the permissions before and after.
- If someone else changed the user's permissions while your editor was open, saving fails and asks you to reload the profile. Reload, review the current permissions, and try again.

To change full admin access, open the user's profile and choose **Change role**, from the **More actions** menu in the profile header or from the **Access** card on **Overview**. Select **Super Admin** to grant it, or another role to remove it, enter a reason, and confirm. You may be asked to verify your identity again. Only a full administrator can make this change. You cannot change your own role or demote the last Super Admin.

## Full administrators

A full administrator is a user whose `isAdmin` flag is set. This is the legacy admin model. A full admin:

- Has every permission implicitly, including `credits:self_grant` and `credits:approve_self_grant`, without it being listed in `adminPermissions`.
- Can act on other admins, subject to each action's safeguards.
- Can grant or revoke another user's full-admin flag, subject to role-change safeguards.

The platform refuses to demote the last Super Admin, whoever asks. When the target is the sole `isAdmin: true` user, the request returns an error regardless of the caller's role. Full admins also cannot change their own role.

Holding every explicit permission is not the same as being a full admin. A user with every explicit permission is still a delegated admin.

## Acting on admin accounts

On routes using `assertCanActOnAdminTarget`, delegated admins cannot act on users who themselves have admin access. For example, a delegated admin with `settings:manage` can change a regular user's free-form tags but cannot change another admin's tags. The error message is: "Only full administrators can [action] users with admin access".

Routes that call `assertCanActOnAdminTarget` include deletion scheduling and cancellation, tag changes, internal-mark changes, and signup grant actions (blocking, unblocking, releasing held or remaining signup credits, and revoking a held grant release). Moderation updates, email-verification actions, per-key rate limits, and published-page takedown or restore enforce the same safeguard. Bulk actions skip your own account, Super Admin accounts for every admin, and every account with admin access for a delegate, and undo re-checks each target before restoring it. A full administrator is not subject to this particular restriction.

## Declaring a permission on an admin route

A route using `adminApi` declares which permission each HTTP method requires. The middleware checks the caller's permissions before the handler runs. A route that does not declare at least one permission is rejected when initialized.

```ts
import { adminApi } from '@server/middlewares/adminApi';

export default adminApi({
  adminPermissions: {
    GET: 'support:read',
    PATCH: 'settings:manage',
  },
})
  .get(async (_req, res) => {
    res.status(200).json({ status: 'ok' });
  })
  .patch(async (_req, res) => {
    res.status(204).end();
  });
```

A `HEAD` request uses the `GET` permission unless the route declares a separate `HEAD` entry. API keys must include the `admin` scope to call an `adminApi` route, regardless of the user's permissions.

## Troubleshooting

If the admin entry or a tab is missing, check [Console tabs](#console-tabs); holding a permission does not by itself grant console access. An API response of `Missing permission: ...` names the permission required for that method. API keys also need the `admin` scope, and routes configured as JWT-only do not accept API keys.

## Existing references

- [User Management](./user-management.md) describes the internal-notes permission requirements (`support:read` to read, `users:moderate` to write) and the tags permission (`settings:manage`).
