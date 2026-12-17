---
title: Admin Roles
description: Named bundles of delegated admin permissions, how they combine with direct grants, and how to add a template
sidebar_position: 3.5
last_reviewed: 2026-12-16
tags: [admin, permissions, security]
---

# Admin Roles

An admin role is a named set of [delegated admin permissions](./delegated-permissions.md), such as "Support agent" or "Billing". Give a role to several admins instead of granting the same permissions one account at a time. When you change a role's permissions, every admin holding it gets the change.

## How roles combine with direct grants

An admin's effective permissions are their direct permissions plus the permissions of every role they hold.

- Roles only add access. A role never removes a permission granted directly or by another role.
- Full admin access is never a role. A role can hold delegated permissions only, so full admin is still granted and removed with **Change role** on the user's profile.
- A full administrator (Super Admin) already holds every permission, including `credits:self_grant` and `credits:approve_self_grant`. You cannot give a Super Admin a role or a new direct permission: their profile shows "All (Super Admin)" with no **Edit**, and the server refuses the change with "Full admins hold every permission. Change their role to limit their access."
- A user can hold up to 20 roles.
- If an account still lists a role that was deleted, that role grants nothing.

## Templates

Open **People > Roles** in the admin sidebar and choose **Create role**. When no role exists yet, the button reads **Create from a template**. Under **Start from template**, pick one of these to fill in the form. Creating a role from a template copies the template's name, description and permissions into an ordinary role that you can edit freely.

| Template                | Permissions                                        |
| ----------------------- | -------------------------------------------------- |
| Support (read-only)     | `support:read`                                     |
| Support agent           | `support:read`, `users:moderate`                   |
| Billing                 | `support:read`, `credits:adjust`, `analytics:read` |
| Trust & Safety          | `support:read`, `users:moderate`, `keys:revoke`    |
| Platform settings       | `settings:manage`, `models:curate`                 |
| Incident communications | `support:read`, `status:manage`                    |

`users:delete`, `users:impersonate`, `users:export`, `logs:read_restricted`, `orgs:manage` and `identity:manage` are in no template, and the role form marks them **Sensitive**. When you add one to an existing role, the save asks you to confirm that the role's members will receive it. Grant them directly, or add them to a custom role, only when an admin needs them.

## Managing roles

- Only a full administrator can create, edit or delete a role, and only a full administrator can give a role to a user or take it away. Holding `settings:manage` is not enough.
- A delegated admin with `support:read` can open **Roles** and view each role, without the create, edit and delete controls.
- Role names are unique, ignoring case, and up to 60 characters. A description is optional, up to 500 characters. A role needs at least one permission.
- Adding `credits:self_grant` or `credits:approve_self_grant` to a role or removing it, or giving such a role to a user or taking it away, also needs you to hold that permission yourself. See [Credit grants to your own account](./delegated-permissions.md#credit-grants-to-your-own-account).
- Give or remove roles on the user's profile, in the same editor as their delegated permissions. See [Granting permissions](./delegated-permissions.md#granting-permissions).
- Changing a role's permissions requires a reason, and adding a permission can ask you to verify your identity again. The audit log records the permissions granted and revoked, the reason, and how many members the change reached. Creating and deleting a role are recorded in the audit log too.
- A role that still has members cannot be deleted. Remove it from each member first, so deleting a role never takes access away from anyone silently. Deleting a role asks you to type its name.

## Roles in the access review

The quarterly access review (**Trust and safety > Access review**) shows where each admin's access comes from:

- A **Roles** column lists the roles each admin holds. It appears when at least one role exists or an admin holds one. A deleted role still listed on an account shows as **Deleted role**.
- The **Permissions** column lists each effective permission with its source, for example `users:moderate - direct + role "Support agent"`. A full administrator's row shows **Full admin** instead.
- An **Admin roles** table lists every role with its permissions and members, including roles with no members.
- The CSV export adds `directPermissions`, `roles` and `permissionSources` columns to each admin row. For the current quarter, when at least one role exists, a blank row and a role section follow, listing each role with its permissions and members. A past quarter's export leaves out the role section, because today's roles would not describe that quarter.

Revoking an admin's access from the review removes their full admin access if they have it, their direct permissions and every role they hold. The review record keeps the names the roles had when they were removed. A role that was already deleted at that point is recorded as a deleted role. The review cannot revoke your own full admin access or remove the last remaining Super Admin; those refusals leave the access in place.

## Adding a template (contributors and self-hosters)

Templates are defined in `ADMIN_ROLE_TEMPLATES` in `b4m-core/common/src/adminRoles.ts`. To add one, append an entry with a stable `id`, a `name`, a one-line `description`, and the `permissions` it starts with:

```ts
{
  id: 'content-curator',
  name: 'Content curator',
  description: 'Support lookups plus curating the model list.',
  permissions: ['support:read', 'models:curate'],
},
```

- `permissions` must be delegated permission IDs; the list is type-checked against them.
- Templates are copied when a role is created. Editing or removing a template never changes a role that already exists.
- Keep the template table on this page in step with the list.
