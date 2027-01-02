---
title: Common Issues & Solutions
description: Troubleshooting guide for common problems with Bike4Mind - login, credits, AI models, organization permissions, and Slack integration.
sidebar_position: 90
last_reviewed: 2026-12-30
tags: [troubleshooting, faq, help, common-issues]
---

# Common Issues & Solutions

Quick answers to the most common questions and problems. Click any item to expand.

## Login & Authentication

<details>
<summary>I can't log in to my account</summary>

1. **Use the email tied to your account.** The login page asks for your email address first.
2. **Check your inbox for the one-time code.** After you enter your email, Bike4Mind sends a code to that address and the page shows "We sent a code to" your address. Check your spam or junk folder if it hasn't arrived.
3. **Use the code within 10 minutes.** The code email says it expires in 10 minutes. Select **Resend code** to get a new one.
4. **Use Google or GitHub if that is how you signed up.** The login page offers **Google** and **GitHub** buttons.

Instead of sending a code, entering your email redirects you to a sign-in provider when:

- Your account has no password and was created with Google or GitHub.
- Your account uses Okta sign-in.
- Your account uses SAML sign-in and your email domain is matched to an active identity provider.
- You have no account yet and your email domain is matched to an active SAML or Okta identity provider.

</details>

<details>
<summary>My session keeps expiring / I keep getting logged out</summary>

Your sign-in is kept in a refresh cookie. The session lasts 30 days from your last activity and is renewed as you use the app, with an absolute cap of 90 days. After the cap you sign in again.

- **Check cookie settings** - Blocking or clearing cookies for the site removes the refresh cookie that keeps you signed in.

</details>

<details>
<summary>SSO / identity provider login isn't working</summary>

Identity providers use SAML or Okta and are matched to your email domain. Entering your email on the login page redirects you to one when your account uses SAML or Okta sign-in, or when you have no account yet and your email domain is matched to an active identity provider. An existing account without SAML or Okta sign-in is not redirected to the identity provider, even if its email domain has one.

1. **Confirm your identity provider account is active** - Check that you can sign in to the provider directly.
2. **Ask an admin to check the provider** - Identity providers are configured by admins under **Admin > Trust and safety > Identity providers**.

</details>

<details>
<summary>I'm not receiving the login code email</summary>

1. **Check your spam/junk folder.**
2. **Confirm the right email** - The code is sent to the address you entered.
3. **Request a fresh code** - Select **Resend code**. Codes expire after 10 minutes.

</details>

---

## Credits & Billing

<details>
<summary>How do I check my credit balance or open Billing?</summary>

When credits are enforced on your deployment, open the account menu from your avatar in the sidebar and select **Billing**. The **Billing** row only appears when credit enforcement is on.

For usage details, open your profile and select the **Usage** tab.

Admins with access to the Admin area can review credit usage across users under **Admin > Money > Credits**.

</details>

---

## AI Model Errors

<details>
<summary>I'm seeing "This model is no longer available to you"</summary>

Admins control which models are available under **Admin > AI > Models**, where a model's access can be turned on or off. Ask your admin if you think a model should be available.

**Workaround**: Pick another model and send again.

</details>

---

## Organization & Team Permissions

<details>
<summary>I can't access a feature that others on my team can use</summary>

Team administration depends on your role in the organization. The roles are Owner, Co-owner, Manager, Billing manager and Member:

- **Owner** - All team administration, including billing, integrations and API keys.
- **Co-owner** - Everything the owner can do, except transferring or deleting the team and changing another co-owner.
- **Manager** - Invite and remove members, view usage, manage policies and API keys, manage team content and view the audit trail.
- **Billing manager** - Manage billing and view usage.
- **Member** - No team administration permissions.

A team can also define custom roles, each with its own set of permissions.

Ask your organization's owner or a manager to review your role on the **Teams** page.

</details>

<details>
<summary>I'm trying to invite a user but getting an error</summary>

Within a team, only the Owner, Co-owner and Manager roles, and custom roles with **Manage members**, can invite and remove members. Check your role on the **Teams** page.

</details>

---

## Slack Integration

<details>
<summary>The Bike4Mind bot isn't responding in Slack</summary>

Admins manage Slack under **Admin > Platform > Slack workspaces**.

1. **Check the workspace is installed** - A workspace with no install date shows **Not installed** in the **Installed** column, with an **Install** button.
2. **Check the workspace is active** - The **Status** column shows **Active** or **Inactive**. Deactivating a workspace stops the bot from replying there.

</details>

<details>
<summary>How do I set up the Slack integration?</summary>

1. As an admin, open **Admin > Platform > Slack workspaces**.
2. Click **Create Slack app** and follow the steps shown.
3. Use **Install** on the workspace row if it shows **Not installed**.

</details>
