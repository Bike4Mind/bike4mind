---
title: Secrets Management
description: The System secrets admin tab, which shows infrastructure secret status and lets you override configurable secrets from the admin panel
sidebar_position: 24
last_reviewed: 2026-12-16
tags: [admin, secrets, security]
---

# Secrets Management

The **System secrets** admin tab shows the status of the infrastructure secrets set with SST and lets you override other secrets from the admin panel. Open it from **Trust and safety > System secrets** in the admin sidebar.

Full admins can use the tab. A delegated admin needs `settings:manage`. See [Delegated admin permissions](./delegated-permissions.md).

The page header has a help button and a **Refresh** button that reloads both sections.

## Infrastructure secrets (SST)

The **Infrastructure secrets (SST)** section lists secrets that are set with the SST CLI. They cannot be edited here. The section description names the current stage and says a deploy of that stage is refused while a required one is unset.

The table has a **Secret** column and a **Status** column. Each status chip is one of:

| Status | Color | Meaning |
|--------|-------|---------|
| **Configured** | Green | The value passes its check |
| **Warning** | Amber | The value is usable, but the check recommends a change |
| **Placeholder** | Grey | The secret was never set for this stage, or its value is a known placeholder |
| **Invalid** | Red | The value fails a format check, is a run of one repeated character, or is a local database address on a production stage |
| **Insecure** | Red | The value is too short |
| **Missing** | Red | The value is set but empty |

Hover a chip to see the check's message and hint, when there is one. A secret whose status is not **Configured** but would not block a deploy of the current stage shows "Not required on this stage" next to its chip.

## Configurable secrets

The **Configurable secrets** section lists the secrets you can override from the admin panel, in one table with a header row for each category:

- Email configuration
- OAuth providers
- API keys
- Slack integration

| Column | Description |
|--------|-------------|
| **Secret** | The secret name in monospace. A **Warning** chip appears when the value could not be read cleanly (for example, a stored override could not be decrypted, or the SST secret is not available to this stage); hover it to read the warnings. A **Not used** chip marks a stored override for a setting this stage does not read |
| **Description** | What the secret is used for |
| **Source** | Where the current value comes from (see below) |
| **Value** | The value masked to its last four characters (for example, `****1234`), `****` for a value of eight characters or fewer, or a dash if not set |

The row actions are in the "..." menu at the end of each row: **Edit value**, and **Delete override** when a stored override exists. A **Not used** row offers only **Delete override**.

### Source chips

| Chip | Color | Meaning |
|------|-------|---------|
| **GUI override** | Indigo | The value is an override set in the admin panel |
| **SST** | Grey | The value comes from the SST secret |
| **Not configured** | Grey | No value is set in either place. An SST value that is a placeholder counts as not set |

A stored override takes precedence over the SST value. If an override cannot be decrypted, the SST value is used instead, when one is set, and the row shows a **Warning** chip.

### Editing a value

1. Open the row's "..." menu and choose **Edit value**.
2. The **Edit value** dialog names the secret and shows its description. When an override already exists, it also shows the current source and masked value.
3. Type the new value in **New value**. Click the eye icon to show or hide it.
4. Click **Save value**. The button stays disabled until you type a value.

The value is encrypted before it is stored. The save is refused if the platform's encryption key is not configured. Each save is recorded in the admin audit log.

### Deleting an override

Open the row's "..." menu and choose **Delete override**. The confirmation dialog says the platform goes back to the SST value, if one is set, and that the override value is not kept. Click **Delete override** to confirm. Each deletion is recorded in the admin audit log.

### When a change takes effect

Secret values are cached in each server instance for up to 5 minutes. A save or deletion clears the cache on the instance that handled it, so another instance can keep using the previous value for up to 5 minutes.

## Related Articles

- [Admin Dashboard Overview](./overview.md) - Overall admin panel layout and navigation
- [Identity Providers](./identity-providers.md) - Configuring SSO identity providers
