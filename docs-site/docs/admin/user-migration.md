---
title: User Migration
description: Bulk migrating users into the Bike4Mind platform via the admin panel
sidebar_position: 5
tags: [admin, migration, users]
---

# User Migration

The Migration tab ("Migrate users") adds people in bulk from a pasted list of names and email addresses, optionally into an organization and with an optional welcome email.

## Availability

The Migration tab appears in the **People** group of the admin sidebar only when the admin page is rendered with `enableUserMigration` set. The web app's admin route renders it with `enableUserMigration={false}`, so the tab is not shown there. When the flag is not set:

- The Migration tab does not appear in the sidebar navigation
- The tab panel is not rendered in the main content area

## Who can migrate users

Migrating users needs the `settings:manage` admin permission. Migrating users into an organization needs a full administrator: the server rejects a delegated administrator with "Only full administrators can migrate users into an organization".

## Migration Workflow

### Step 1: Configure Options

| Option | Default | Description |
|--------|---------|-------------|
| **Send Welcome Email to Users** | Unchecked | When checked, each migrated user receives a welcome email with a link to the sign-in page, where they enter their email and receive a one-time sign-in code. When unchecked, no email is sent. |

The tab also shows a **Migration Tutorial** button. It navigates to `/developer/migration`, a path the web app does not define.

### Step 2: Enter User Data

Enter user information in the text area, one user per line, with the name and email separated by a comma:

```text
Full Name, email@example.com
Another User, another@example.com
```

Each line is trimmed and must match `name, email`: any text before the last comma is the name, and the part after it must look like an email address.

### Step 3: Parse User List

Click the **Parse User List** button (disabled while the text area is empty) to validate the entered data. The parser:

- Splits the text by newlines and checks every line, including blank ones
- If all lines are valid, displays the parsed users in a **Parsed users** table showing name and email, 25 rows per page by default
- If any line is invalid, shows "The data entered does not match the given format."; the parsed table is hidden until a parse succeeds

### Step 4: Select Organization (Optional)

Use the organization selector to optionally add all migrated users to an organization. When an organization is selected:

- A warning reads "Users will be added to the selected organization."
- If the organization's current member count plus the number of parsed users exceeds its seats, a warning reads "This will exceed the maximum allowed seats for this organization. Please increase the seats before trying again." and migration is blocked

### Step 5: Execute Migration

Click the **Migrate Users** button. This button is disabled when:

- No users have been parsed
- The last parse found an invalid line
- The organization seat limit would be exceeded

While the migration runs, the button shows a loading state.

For each user, the server reuses an existing account with that email or creates a new passwordless account that signs in with an email code. With an organization selected, it adds the account to that organization; an existing account that already belongs to another organization keeps that one as its active organization. A user that fails is skipped and the rest continue. If no user succeeds, the request fails and an error toast appears, along with "Failed to migrate users".

### Step 6: Review Results

After a successful run, a **Created users** dialog lists the name and email of every user the server processed, including existing accounts it reused. When no welcome email was sent, the dialog warns you to copy the results, because users need their login email addresses to sign in with the email code flow.

**Copy CSV** copies the results to the clipboard as CSV with the columns Name and Email. **Close** closes the dialog.

Each run records one entry in the admin audit log with the number of users requested, migrated and failed, the organization, and whether emails were sent.

## Best Practices

- Parse the user list before migrating to catch formatting errors early.
- When not sending emails, copy the results CSV and tell users which email address to sign in with.
- Check the organization's available seats before migrating a large batch of users into an organization.

---

## Related Articles

- [Admin Dashboard Overview](./overview.md) - Overall admin panel navigation
- [User Management](./user-management.md) - Managing individual user accounts after migration
