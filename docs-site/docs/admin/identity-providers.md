---
title: Identity Providers
description: Admin page for configuring SAML and Okta single sign-on providers, each tied to one email domain
sidebar_position: 25
last_reviewed: 2026-12-16
tags: [admin, identity, saml, okta, sso]
---

# Identity Providers

The **Identity providers** page sets up SAML and Okta single sign-on (SSO), routed by the user's email domain. Open it from **Trust and safety > Identity providers** in the admin sidebar.

## Who can do what

| Action | Who |
|--------|-----|
| View the list and SP metadata | Full admins, and delegated admins with `settings:manage` or `identity:manage` |
| Add or edit a provider | Full admins only |
| Delete a provider | Full admins, and delegated admins with `settings:manage` |

For a delegated admin, the add and edit controls are disabled, and hovering one shows "Only full administrators can perform this action".

## How sign-in uses a provider

Each provider is tied to one email domain, and a domain can have only one provider. When someone enters their email to sign in, Bike4Mind checks the email's domain:

- **No account exists for that email yet:** they are sent to the domain's active provider.
- **The account signs in with SAML:** they are sent to the domain's active SAML provider. When the domain has no active provider, they get a sign-in code by email instead.
- **The account signs in with Okta:** they are sent to the domain's active Okta provider. When no Okta provider is active at all, the deployment's own Okta configuration is used, when one is set.

Other existing accounts are not sent to a provider, even when their domain has one. An inactive provider is never used for sign-in.

The domain must match exactly: a provider for `company.com` does not cover `eu.company.com`. A sign-in through a provider is refused when the email the provider returns is outside the provider's domain.

## Provider list

| Column | Shows |
|--------|-------|
| **Name** | The provider's name |
| **Email domain** | The email domain tied to the provider |
| **Type** | `SAML` or `OKTA` |
| **Status** | **Active** or **Inactive** |
| **Created** | The date the provider was created |

Each row has an actions menu with **View SP metadata** (SAML providers only), **Edit provider** and **Delete provider**.

When there are no providers, the page shows "No identity providers yet" with an **Add identity provider** button. If the list fails to load, you see "Could not load identity providers." with a **Try again** button.

## Adding a provider

Click **Add identity provider** to open the **Add identity provider** dialog.

### Common fields

| Field | Description |
|-------|-------------|
| **Name** | A name for the provider, for example "My Company SSO". Required. |
| **Email Domain** | The email domain to route to this provider, for example `company.com`. Required. It is stored in lowercase. |
| **Type** | **SAML** or **Okta**. Required. |
| **Active** | Whether the provider is used for sign-in. On by default. |

Click **Add identity provider** to save. If another provider already uses the domain, you see "An identity provider already exists for this email domain" and nothing is saved. Changing a provider's domain to one that another provider uses fails the same way.

### SAML configuration

When **Type** is **SAML**, the dialog shows:

| Field | Description |
|-------|-------------|
| **Entry Point (SSO URL)** | The IdP's SSO URL, for example `https://idp.company.com/saml/sso` |
| **Issuer** | The IdP's entity ID, exactly as its metadata lists it, for example `https://idp.company.com`. Sign-ins whose Issuer does not match are refused. |
| **Certificate** | The IdP's X.509 signing certificate, in PEM form (`-----BEGIN CERTIFICATE-----` ... `-----END CERTIFICATE-----`) |

A SAML sign-in fails if the entry point, issuer or certificate is empty.

A new SAML provider is saved with the name ID format `urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress`. The user's details are read from these SAML attributes:

| User detail | SAML attribute |
|-------------|----------------|
| Email | `email`, or the name ID when there is no `email` attribute |
| First name | `firstName` |
| Last name | `lastName` |
| Name | `name` |

When the first name, last name or name attribute is missing, the matching standard claim (`givenname`, `surname` or `name` under `http://schemas.xmlsoap.org/ws/2005/05/identity/claims/`) is used instead. A missing name falls back to the first and last name, then to the email. These settings are not shown in the dialog.

### Okta configuration

When **Type** is **Okta**, the dialog shows:

| Field | Description |
|-------|-------------|
| **Audience (Okta Domain)** | Your Okta organization URL, for example `https://company.okta.com` |
| **Client ID** | The client ID of your Okta application |
| **Client Secret** | The client secret of your Okta application. It is hidden as you type; click the eye icon to show or hide it. |
| **Use Org-Level Authorization Server** | Check this to use Okta's org-level authorization server. Leave it unchecked for a custom authorization server. |
| **Authorization Server ID (Optional)** | The custom authorization server's ID. Leave it blank to use `default`. Use only letters, digits, `_` and `-`: with any other ID, the Okta sign-in fails. The field is disabled when **Use Org-Level Authorization Server** is checked. |

Bike4Mind reads the Okta configuration from `{audience}/.well-known/openid-configuration` with the org-level server, or `{audience}/oauth2/{server-id}/.well-known/openid-configuration` with a custom one. The audience must start with `https://`, or the Okta sign-in fails. If reading from a custom server returns a 4xx error, Bike4Mind retries the org-level server and, when that works, turns on **Use Org-Level Authorization Server** for the provider.

## Editing a provider

Open the row's actions menu and choose **Edit provider**. The **Edit identity provider** dialog opens with the saved values, and you can change any field. Click **Save changes**.

A stored Okta client secret is never shown, so the **Client Secret** field is always blank when you edit. The text under it says whether a secret is stored:

- "A secret is stored. Leave blank to keep it, or re-enter it if you change the audience."
- "No secret is stored for this provider - logins will fall back to the deploy-level Okta credentials."

If you change the audience and leave the secret blank, the save fails with "Re-enter the client secret when changing the Okta audience".

A saved Okta change is used at once by the server instance that handled the save. When only the client secret changed, other instances can keep using the previous secret until their cached copy expires, 5 minutes by default.

## Deleting a provider

Open the row's actions menu and choose **Delete provider**. The **Delete identity provider** dialog says the provider and its configuration are deleted, and that users whose email domain matches it lose single sign-on. To delete it:

1. Pick a reason or write one of at least 5 characters. The reason is not stored: the admin audit log records the deletion without it.
2. Type the provider's name exactly as shown.
3. Click **Delete provider**.

The deletion cannot be undone. If it fails, an error message appears and the dialog stays open so you can try again. To stop using a provider without losing its configuration, open **Edit provider** and turn **Active** off instead.

Creating, editing and deleting a provider are all recorded in the admin audit log.

## Service provider (SP) metadata

For a SAML provider, open the row's actions menu and choose **View SP metadata**. The **Service provider metadata** dialog shows the values to enter on the IdP side, each with a **Copy** button. `{origin}` is the address you opened the admin console on.

| Field | Value |
|-------|-------|
| **ACS URL (Assertion Consumer Service URL)** | `{origin}/api/auth/saml/callback` |
| **Entity ID (Service Provider Identifier)** | `{origin}/saml/metadata` |
| **Start URL (Optional - Post-login redirect)** | `{origin}/new` |
| **SAML Initiation URL (Use this for testing or direct links)** | `{origin}/api/auth/saml?idp={provider-id}` |

The SAML Initiation URL starts a sign-in with this provider. It works only while the provider is active. A sign-in that starts at the IdP is restarted through this URL, so it needs the provider to be active too.

### Configuration instructions

The dialog also lists these steps:

1. Copy the ACS URL and paste it as the "ACS URL" in your IdP configuration.
2. Copy the Entity ID and paste it as the "Entity ID" or "SP Identifier".
3. Optionally, set the Start URL for post-login redirects.
4. Ensure the Name ID format is set to "Email Address" or "Persistent".
5. Configure attribute mappings if needed (email, firstName, lastName).
6. For testing, use the SAML Initiation URL instead of the generic callback URL.
7. If your IdP supports RelayState, set it to `idp={provider-id}` to help identify this provider.

---

## Related Articles

- [Admin Dashboard Overview](./overview.md) - Overall admin panel layout and navigation
- [Secrets Management](./secrets-management.md) - Managing system secrets and rotation
