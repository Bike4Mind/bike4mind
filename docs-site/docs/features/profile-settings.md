---
title: Profile & Settings
description: Manage your account, preferences, security, and integrations
sidebar_position: 5
tags: [profile, settings, account, security, integrations]
---

# Profile & Settings

Your profile page is your central hub for account management, preferences, security settings, and external integrations.

Open it by clicking your avatar card at the bottom of the sidebar, then choosing **Profile**.

The page has these tabs: **Profile**, **Community**, **Settings**, **API Keys**, **Usage**, **Integrations** and **Security**. A **Live Artifacts** tab also appears once you have published artifacts.

---

## Profile Tab

### Account Information

View and edit your basic profile:
- **Avatar** - Upload a profile picture
- **Name** - Your display name
- **Username**, **Organization**, **Team**, **Role** and **Preferred Contact**
- **Email Address** - Change it with a verification email. If you signed up through a social provider
  that did not confirm your email, your account has no email on file and this field reads
  "No email on file" - use **Add Email** to attach one, then confirm the verification link
- **Phone** - Contact number
- **Geo Location** - Your location
- **Security Questions** - Question and answer pairs you add and delete

### Subscription & Credits

- **Subscription** - Your plan name, price and interval, and "Renews on" or "Expires on" with the date. A plan included with your seat in a team shows "Included with your seat in" and the team name
- **Credits** - Your available credits, with a cart button (tooltip **Buy Credits**)
- **Storage Used** - File storage consumption, with a breakdown

**Actions:**
- **Upgrade** opens the plan picker when you have no subscription
- With a subscription, the corner button (tooltip **Manage Subscription**) opens the Stripe portal

---

## Community Tab

Connect with other Bike4Mind users. The tab shows a **Community Feed** and your friends list.

### Public Profile Visibility

Other signed-in users can see your name, username, and profile photo. People who share an organization, project, or notebook with you can also see your presence, last activity, level, role, and team. Access to a globally readable notebook alone does not make someone a workspace colleague.

### Friend Requests

- Pending requests show under the **Pending** tab of the friends list, where each request has a check button to accept and a close button to decline
- A red badge appears on the **Community** tab and on the **Pending** tab while requests are waiting

### Friends List

- **All Friends** lists your connections
- **Check Profile** opens a friend's profile
- **Remove from friends** removes a friend

### Adding Friends

1. Click the add-person button next to the search box in the friends list, enter your friend's email and an optional message in the **Add a Friend** dialog, then send it. Or open a user's profile and click **Add to Friends**
2. Wait for them to accept

---

## Settings Tab

### Preferences

| Setting | Description |
|---------|-------------|
| **Language** | A language selector in the header of **Application Settings** |
| **Voice Preferences** | Customize your preferred voice for voice sessions |
| **Document Export** | Customize the styling of exported Word documents |

The **Help** button at the top of **Application Settings** opens the **Help & Feedback** dialog.

### Display

| Setting | Description |
|---------|-------------|
| **Splash Screen Cards** | Show prompt suggestion cards on the splash screen |
| **Auto-collapse Long Content** | Automatically collapse long code blocks and text in chat |
| **Max Visible Lines** | Lines to show before collapsing, 5 to 100. Shown when auto-collapse is on |
| **Scrollbar Width** | Width of the scrollbar in the chat area, 4 to 20 px |

### Workspaces

If your account has access to an additional workspace, the **Workspaces** card lists it with a **Show in sidebar** switch. Use it to choose which workspaces appear in your sidebar, menus and suggestions. A hidden workspace stays available through a direct link. The card does not appear if you have no workspace you can hide.

### Lake digests

The **Lake digests** card lists the data lakes you get a digest email about, daily or weekly. It appears only when data lakes and lake digests are both turned on for your deployment. The digest is one email that lists the files added to your subscribed lakes.

- Each row shows the lake's name, a select to switch its cadence between **Daily** and **Weekly**, and a **Remove** button that stops its digest.
- A lake that is archived or no longer available to you shows as "A lake that is archived or no longer available to you". You can still remove it.
- With no subscriptions, the card reads "You are not subscribed to any lake digests."

To subscribe, open a lake's page and choose **Email me a digest** from its **More** menu. See [Data Lakes](./data-lakes.md#lake-digest-email). The links in the email open a page that lists your lake digests, where you can stop one lake or all of them without signing in. That page only turns digests off. Its **Turn back on** link opens the lake and asks before switching the digest on.

### Beta Features

The **Beta Features** card lists opt-in features. Each feature has a toggle. A toggle that an administrator has turned off reads "Disabled by administrator". Hearth, Lattice, Mementos, Private Model Hub and Mementos V2 (ledger) show for non-admin users only when an administrator has enabled them; Mementos V2 (ledger) follows the Mementos setting. The card appears only when at least one beta feature is available to you.

| Feature | What the toggle says |
|---------|----------------------|
| **[Agents](./agents.md)** | Enable AI assistants with specialized capabilities that can be triggered with @mentions. Turning it on adds **Agents** to the sidebar |
| **Agent Mode** | Let Bike4Mind automatically route complex prompts to multi-step agents that can reason and use tools. A **Smart Routing** control sets how it routes |
| **[Artifacts](./artifacts-system.md)** | Generate and collect learning artifacts like summaries, diagrams, and practice exercises |
| **Hearth** | A shared append-only event log where you, your agents, and your devices all post and catch up as actors |
| **[Lattice](./lattice.md)** | Create and manipulate financial pro-forma models using natural language. Build spreadsheet-like models through conversation |
| **[Mementos](./mementos.md)** | Save and revisit important moments from your learning sessions with AI-generated summaries. Adds a **Mementos** sub-tab to **Settings** |
| **[Private Model Hub](./private-model-hub.md)** | Access privately hosted cutting-edge models, including DeepSeek, Qwen, and other frontier models not available through mainstream providers |
| **[Rapid Reply](./rapid-reply.md)** | Get instant acknowledgments using fast mini models while your full response is being prepared |
| **[Research Engine](./research-engine.md)** | Enable the Research Engine feature to search the web for information |
| **Mementos V2 (ledger)** | Use the Mementos 2.0 principal-scoped memory ledger. Peer to V1 - your existing mementos still appear. Experimental |
| **[Research Mode](./research-mode.md)** | Compare responses from up to 4 different AI models or configurations simultaneously |

The card also has a **Help Improve** control with **None**, **Basic** and **Enhanced** buttons that set your telemetry level. Choosing **None** asks you to confirm in a **Stop Telemetry Collection** dialog. When **Agent Mode** is on, a **Smart Routing** control with **Off**, **Auto** and **Always on** appears in the card.

### Data Management

The **Application Settings** area of the Settings tab has a **Notebooks** card and a **Knowledge Files** card. A **Danger zone** section at the bottom of the tab holds the delete-all actions.

**Notebooks card:**
- **Import** - Import notebooks from a file
- **Export All** - Export all your notebooks
- **Curate** - Open notebook curation

**Knowledge Files card:**
- **Export All** - Download all your knowledge files as a zip. The zip holds the extracted text of each file, not the original files: images are not included, and very long files are shortened. When anything is shortened or left out, the zip includes a `N_README.txt` file (N is a number prefix) that names it.

**Download your data:** In the **Danger zone** section, **Download your data** with **Request export** builds a zip of your whole account: your profile, notebooks (with the images generated in them), the original bytes of your uploaded files, memories, artifacts, agents and projects. You can request one export per hour. When it is ready, Bike4Mind emails you a link to a download page, and the link works for 24 hours. If an account is very large, some file bytes can be left out; `files/index.json` in the zip says which and why.

**Delete all:** The **Danger zone** section at the bottom of the Settings tab has **Delete all notebooks** and **Delete all knowledge files**. Each asks you to confirm, and the section warns that these cannot be undone. Export first if you want a copy.

**Import LLM History:** The **Import LLM History** button at the top of **Application Settings** opens the chat history import. See [Chat History Import](./chat-history-import.md).

**Export telemetry data:** In the **Beta Features** card, once your telemetry level is Basic or Enhanced, **Export telemetry data** downloads your usage telemetry as a JSON file. It does not include your content; use **Export All** on the Notebooks and Knowledge Files cards for that.

The **Danger zone** also has a **Delete account** button. You can also delete an individual notebook or file from its own menu.

---

## Security Tab

The Security tab collects two-factor sign-in, your signed-in devices, sign-in attempts against your account and your API keys. Every signed-in user can open it. Use **Refresh** at the top to reload every section.

### Two-Factor Authentication

Protect your account with two-factor authentication:

**Setting Up MFA:**
1. Click **Enable**
2. Scan the QR code with your authenticator app, then enter the verification code
3. Save the backup codes shown. Each code can only be used once

**Backup Codes:**
- **Generate Backup Codes** or **Regenerate Backup Codes** creates a new set
- You can download them as a text file or copy them

Once two-factor is on, two more lists appear in this section:
- **Passkeys** - use Face ID, Touch ID, Windows Hello or a security key instead of typing an authenticator code. Click **Add a passkey** to register one, or **Remove** to drop it.
- **Trusted Devices** - devices that skip the authenticator code when you sign in, added with the **Remember this device** option at sign-in. A one-time code is still emailed every time. Remove any device you no longer use or recognize, or use **Remove all trusted devices**.

### Signed-in Devices

The **Signed-in devices** section lists every device currently signed in to your account.

- **See your devices** - each entry shows the browser and operating system, its last-active time, and its IP address. The device you're using is marked **This device**.
- **Sign out one device** - click **Sign out** next to any other device to end just that session (for example, a public computer you forgot to log out of). Your other devices stay signed in.
- **Log out of all other devices** - the button at the bottom signs out every device **except the one you're on**. Use it if you think someone else has access to your account; you stay signed in here, and it only appears when another device is actually signed in.

Signing out of the current device (**Log Out** in the profile menu) ends only that session. Your phone stays signed in when you log out on your laptop, and vice versa.

**Troubleshooting:** when you sign out another device (individually or via **Log out of all other devices**), that device can stay active for up to 30 minutes (one access-token lifetime) before it's fully locked out, though it can no longer stay signed in past that window. If you need a device cut off instantly, an administrator can force-log-out your account from every device.

### Sign-in attempts

The **Sign-in attempts (last 7 days)** section lists failed sign-ins and suspicious attempts against your account. Each entry shows when it happened, the IP address and, for a failed sign-in, the reason when one is recorded. When there are none it reads "No failed sign-ins or suspicious attempts in the last 7 days".

### Support access

Shows each time support signed in to your account, when it started and how long it lasted. A visit that is still open is marked **(in progress)**.

### Approved apps

Lists the third-party apps you have authorized through the consent screen, with the date you approved each one. Click **Revoke** to stop an app from renewing its access; a session it already holds may continue for up to 30 minutes before it expires.

### API Keys

Shows each of your API keys with live usage against its rate limit:
- Requests this minute and today, and when each window resets
- When the key was last used
- Alerts on unusual use

To create or revoke keys, use the [API Keys Tab](#api-keys-tab).

### Blocked IP Addresses

Administrators also see the system-wide list of blocked IP addresses and ranges, including automatic sign-in lockouts. From here an administrator can block an address or range and unblock an entry. Other users do not see this section.

---

## Integrations Tab

Connect external services to enhance your workflow.

### Connected Apps

The **Connected Apps** card has one tile per service:

| Service |
|---------|
| **Link Account to Okta** |
| **Google Drive** |
| **Atlassian (Jira, Confluence)** |
| **Notion** |

Each tile shows **Link** when the service is not connected and **Unlink** when it is. A connection whose authorization has expired shows **Reconnect** and **Unlink**, with the note "Connection expired. Reconnect to keep using this integration, or unlink it."

The tab also has a **Browse all integrations** link and sections for **Email-to-Platform Integration**, **Slack Integration**, **GitHub Integration**, **Jupyter Notebooks**, **GitHub Webhook Subscriptions**, **Blog Publishing** and **MCP Servers**. A **Re-authorize Integrations** card appears when you have connected integrations.

### Atlassian Integration (Jira & Confluence)

Connect your Atlassian account to use Jira and Confluence tools directly in your AI chat sessions.

**Connecting:**
1. In the Connected Apps section, find **Atlassian (Jira, Confluence)**
2. Click **Link** to start the OAuth authorization flow
3. You'll be redirected to Atlassian to grant access
4. After authorization, you'll be returned to Bike4Mind with a confirmation

**Connection Status:**
- Connected - the tile shows your Atlassian site name and an **Unlink** button
- Expired - the tile shows **Reconnect** to re-authorize
- Not connected - click **Link** to connect

**What You Get After Connecting:**

Once linked, Jira and Confluence tools become available in your chat notebooks. See [Jira integration](./integrations/jira-integration.md) and [Confluence integration](./integrations/confluence-integration.md) for what they do.

If a tool reports that your connection has expired, return to Connected Apps and click **Reconnect**.

**Jira Webhook Notifications:**

Once Atlassian is connected, the **Jira -> Slack Notifications** section lets you deliver Jira events to Slack:

1. Click **Enable Notifications**
2. Copy the **Webhook URL** and the one-time **Secret**
3. In your Jira admin panel, navigate to **Settings > System > Webhooks (under Advanced) > Create a webhook**
4. Paste the URL and secret, then select which Jira events to send

After setup, you can customize:
- **Slack Channel ID** - Specify a channel ID, or leave it empty to receive DMs
- **Project Keys** - Limit to specific Jira projects (e.g., "PROJ, ENG, OPS")
- **Priority** - Filter by issue priority (Highest, High, Medium, Low, Lowest)

**Disconnecting:**

Click **Unlink** to revoke the Atlassian connection.

### Slack Integration

Connect your Slack workspace:

**Features:**
- Send messages from Slack to notebooks
- Route messages to agents using @mentions
- Route messages by keyword to a notebook
- Set a default notebook and project

**Agent Mentions:**
- `@dev` - Developer
- `@pm` - Project Manager
- `@analyst` - Business Analyst
- `@researcher` - Research Assistant
- `@agent` - General Agent

### GitHub Integration

Connect your GitHub account to create issues, pull requests, and search code directly from Slack using natural language commands. A **Connected** chip shows once linked.

### GitHub Webhook Subscriptions

Subscribe to receive GitHub webhook events from your organizations. Events are delivered to your connected MCP servers, and each subscription has a delivery history.

### MCP Servers

The **MCP Servers** section lists your Model Context Protocol servers. **Add New MCP Server** creates one, with optional environment variables.

---

## API Keys Tab

The tab has these sections: your keys to this app's API (below; the section title is your deployment's brand name followed by "API keys", or **Platform API keys** when no brand name is set), **Use Bike4Mind from an AI agent**, and **Provider keys (BYOK)**. Provider keys are not keys to this app's API.

### Creating API Keys

1. Click **Create API Key** on the **My keys** tab. The **Create New API Key** dialog opens
2. Enter a **Name** (e.g., "Production API, CI/CD Pipeline")
3. If you can bill a team, choose **Bill usage to**: **Personal (your credits)** or the team's organization credits
4. Choose an **Access level** preset, or pick individual permissions under **Permissions**
5. Under **Advanced settings**, set the **Expiration** (30 days, 90 days, 180 days, 1 year or **Never expires**) and the **Rate Limits**
6. Click **Create API Key**

### Available Scopes

The permissions you can tick depend on your account. This table lists some of them; the list can hold more (for example Skill Market, Functions and Slack posting), and each row in the dialog carries its own description:

| Scope | Permission |
|-------|------------|
| `notebooks:read` | View notebooks and sessions |
| `notebooks:write` | Create and modify notebooks |
| `artifacts:publish` | Publish, republish and unpublish your artifacts as public web pages. Does not allow reading artifacts |
| `files:read` | Download and view files |
| `files:write` | Upload and modify files |
| `ai:generate` | Use AI generation features |
| `ai:decide` | Answer yes/no, pick-one and rating questions with probabilities |
| `ai:chat` | Use AI chat features |
| `projects:read` | View projects |
| `projects:write` | Create, modify, share and delete projects |
| `agents:read` | View agents |
| `agents:write` | Create, modify, fund and delete agents, and run the agent-authoring assistants |
| `me:read` | Read the key owner's own name, plan tier, subscription, credit balance, and entitlements |
| `datalake:read` | List and browse data lakes the key owner can already reach |
| `datalake:query` | Run a retrieval query against a lake, and read lakes to support it. Spends credits |
| `datalake:write` | Create and update lakes, and attach, retag, or remove their files |
| `datalake:share` | Change who can reach a lake |
| `hearth:read` | List Hearth channels and replay their events without advancing any cursor |
| `hearth:write` | Append Hearth events, create channels, and advance actor cursors |
| `marketing-reports:read` | Read published marketing reports |
| `marketing-reports:write` | Create and update marketing reports |

`embed:chat` (chat with a single bound agent from an embedded widget on an allow-listed site) is not in this list. It is minted from the agent embed flow.

### Rate Limiting

Set limits to control usage:
- **Requests per minute**
- **Requests per day**

### Key Management

- **Rotate key** - Generate a new key (invalidates the old)
- **Revoke key** - Permanently disable key. Anything using it stops working immediately, and a revoked key cannot be restored
- **Delete** - Remove an already-revoked key from your list
- **Last Used** - Each row shows when the key was last used

Each row shows a status of **Active**, **Expired**, or **Revoked**.

### Revoked Keys

Revoked keys are hidden from the table by default, so it lists only the keys you can still use. A **Show revoked (N)** checkbox appears beside the refresh button whenever you have at least one revoked key, with N being how many are revoked; tick it to bring those rows back so you can review or delete them.

With the toggle off and every key revoked, the table says so and points you at the checkbox, rather than showing the "no API keys yet" empty state.

:::note Revoke before you delete
Deleting is list housekeeping, not a security step - revoking is what stops the credential working. Delete therefore accepts only a key that is already revoked: the button stays disabled until then, and the server refuses the request with a 409 Conflict if the two are done out of order. Once it is enabled its tooltip reads **Delete permanently**; what that removes is the row from your list, the credential itself having already been stopped by the revoke.

Expiry is not revocation. **Expired** is worked out from the key's expiry date, while **Revoked** is a separate stored flag - so a key shown as **Expired** has still not been revoked, and has to be revoked before you can delete it.
:::

Deleting a key keeps the usage it recorded while active, but those rows lose the key's name.

### API Documentation

The API keys section includes **Quick Start**, **Endpoints**, **Scopes** and **Examples** tabs, with code examples in cURL, JavaScript and Python.

---

## System Prompts Sub-tab

Under **Settings**, the **System Prompts** sub-tab lists your **Current System Prompts**.

- **Upload Files** - Add new prompt files
- **Enable/Disable** - Toggle each prompt without deleting it
- **Delete** - Remove a prompt
- **Browse Available Files** - A dialog with a filter box and a sort menu (**Newest First**, **Oldest First** or **Name (A-Z)**)

---

## Mementos Sub-tab

Under **Settings**, the **Mementos** sub-tab appears once Mementos or Mementos V2 (ledger) is enabled in **Beta Features**. It has a **Search mementos...** box, and you can edit, delete and delete all mementos.

---

## Usage Tab

Understand your AI usage patterns.

### Usage Overview

- **Credits Balance** - Your available credits
- **Daily Burn Rate** - Your average daily credit use
- **Days remaining** - Estimated days until credits run out. It reads **Too early** until there are 7 days of usage to project from, and **N/A** when there is no burn or no balance

The spend breakdown follows the selected time period. Charges without a per-call record appear as **Other charges (no per-call detail)**. The daily chart includes only charges with per-call records, so it can show less than the ledger total. The headline uses the posted ledger total. If per-call records exceed it, a note explains the difference instead of replacing the ledger figure. Real charges below one credit display as **`<1`**, rather than zero.

### Time Periods

View analytics for:
- Last 7 days
- Last 30 days
- Last 90 days
- Last 180 days

### Credit Usage

The credit chart has a filter with **Show Usage**, **Credits Added** and **All Types**.

### Spend by key, model, feature and source

A breakdown of your spend over the selected period.

### Model Pricing

A **Model Pricing** table lists per-model pricing.

---

## Email Inbox Sub-tab

Under **Settings**, the **Email Inbox** sub-tab appears once your account has a platform email address (set up under **Email-to-Platform Integration** on the **Integrations** tab, where you forward emails to your notebooks). It lists the emails you have received, with **Subject**, **Files**, **Received** and **Status** columns.

---

## Tips & Best Practices

### Security

1. **Enable MFA** - Adds a second step to sign-in
2. **Review activity** - Check the Security tab regularly
3. **Rotate API keys** - Periodically refresh keys

### Integrations

1. **Start simple** - Add integrations as needed
2. **Configure routing** - Set up Slack routing for efficiency
3. **Test webhooks** - Check deliveries in each subscription's delivery history

### Data Management

1. **Export regularly** - Back up important notebooks
2. **Clean up** - Remove unused sessions and files
3. **Monitor storage** - Check **Storage Used** on the Profile tab

---

## Related Features

- [Organizations & Teams](./organizations-teams.md) - Team settings
- [Notebooks](./notebooks.md) - Where settings apply
- [Smart Tools](./smart-tools.md) - Tools available in your notebooks
- [AI Models](./ai-models.md) - Model selection and availability
- [Agents](./agents.md) - Custom AI assistants
