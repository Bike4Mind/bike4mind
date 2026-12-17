---
title: Team
description: Manage the internal team member contact list for User Ops coordination
sidebar_position: 30
last_reviewed: 2026-12-16
tags: [admin, team, management]
---

# Team

The Team tab is an internal contact list for User Ops. You open it from **People > Team** in the admin sidebar, and you can create, edit and remove team member entries there.

## Who can use it

Full administrators can use the Team tab. A delegated administrator can use it when they hold the `settings:manage` permission: every team member request (list, create, update and remove) requires it. See [Delegated Admin Permissions](./delegated-permissions.md).

## Team Member List

Team members are displayed in a table, sorted alphabetically by name. The page header shows the number of members. Each row shows the member's name, phone number (clickable to initiate a call), and optional email, role, and department. An empty field shows a dash.

The list shows active team members only. Members you create on this tab are active.

When no team members exist, the page shows "No team members yet" with a **Create team member** button. If the list cannot load, the table shows "Could not load team members." with a **Try again** button.

### Table Columns

| Column | Description |
|--------|-------------|
| **Name** | Team member's full name |
| **Phone** | Phone number, rendered as a clickable `tel:` link |
| **Email** | Email address, if present |
| **Role** | Role label displayed as a chip (e.g., "Lead") |
| **Department** | Department label (e.g., "Ops") |

The Role field is a contact-list label only. It does not grant any admin permission.

### Row Actions

Click a row to open the edit dialog for that member. Each row also has a **...** menu with two actions:

| Action | Description |
|--------|-------------|
| **Edit** | Opens the edit dialog to update the member's information |
| **Remove** | Opens a confirmation dialog, then removes the member |

## Creating a Team Member

Click the **Create team member** button to open the creation dialog. The dialog contains a form with the following fields:

| Field | Required | Description |
|-------|----------|-------------|
| **Name** | Yes | Full name of the team member |
| **Phone** | Yes | Phone number |
| **Email** | No | Email address |
| **Role** | No | Role or title within the team |
| **Department** | No | Department or team affiliation |

Validation requires that both Name and Phone are non-empty; otherwise the form shows "Name and phone are required." The server also rejects an email that is not a valid address, and rejects a new member whose phone number, compared as exact text after trimming spaces at the ends, already belongs to a team member, including one hidden from the list because it is inactive ("A team member with this phone number already exists."). Editing does not run this check, but saving a phone number that another team member already has, exactly as stored, is still refused with an error. Any error is displayed within the form. The dialog cannot be closed while a request is in progress.

## Editing a Team Member

Click a team member's row, or choose **Edit** from its **...** menu, to open the edit dialog. The form is pre-populated with the member's current information. The same validation rules apply: Name and Phone are required. Changes are saved by clicking the **Update team member** button. Clearing Email, Role or Department does not remove it: an emptied optional field is not sent, so the stored value stays.

## Deleting a Team Member

Choose **Remove** from a team member's **...** menu. A confirmation dialog names the member; click **Remove** to delete the entry, or **Cancel** to keep it. Removal deletes the entry permanently; there is no archive or undo. If the deletion fails, the dialog stays open with the error so you can retry or cancel.

## Audit Log

Creating, updating and removing a team member each record an entry in the admin audit log. An update entry lists the names of the fields the form submitted, not their values.

## Best Practices

- Keep the contact list current by removing members who are no longer on the team.
- Use the Role and Department fields to help quickly identify who handles what.
- Add phone numbers in international format for distributed teams.

---

## Related Articles

- [World Time](./world-time.md) - Time zone reference for distributed teams
- [Admin Dashboard Overview](./overview.md) - Navigation and layout
