---
title: Profile & Settings
description: Manage your account, preferences, security, and integrations
sidebar_position: 5
tags: [profile, settings, account, security, integrations]
---

# Profile & Settings

Your profile page is your central hub for account management, preferences, security settings, and external integrations.

Access your profile by clicking your avatar in the sidebar footer.

---

## Profile Tab

### Account Information

View and edit your basic profile:
- **Avatar** - Upload a profile picture
- **Name** - Your display name
- **Email** - Primary email (change with verification). If you signed up through a social provider
  that did not confirm your email, your account has no email on file and this field reads
  "No email on file" - use **Add Email** to attach one, then confirm the verification link. Until
  then you sign in through that provider rather than by one-time code
- **Phone** - Contact number (optional)
- **Location** - Your location (optional)

### Subscription & Credits

- **Current Plan** - View your subscription tier
- **Renewal Date** - When your subscription renews
- **Credit Balance** - Available AI credits
- **Storage Used** - File storage consumption

**Actions:**
- Purchase additional credits
- Manage subscription (opens Stripe portal)
- View pricing plans

---

## Community Tab

Connect with other Bike4Mind users.

### Public Profile Visibility

Other signed-in users can see your name, username, and profile photo. People who share an organization, project, or notebook with you can also see your presence, last activity, level, role, and team. Access to a globally readable notebook alone does not make someone a workspace colleague.

### Friend Requests

- View pending friend requests
- Accept or decline requests
- See notification count in sidebar

### Friends List

- View your connections
- Visit friend profiles
- Remove friends

### Adding Friends

1. Visit a user's public profile
2. Click **Add Friend**
3. Wait for them to accept

---

## Settings Tab

### Preferences

| Setting | Description |
|---------|-------------|
| **Language** | Select your preferred language |
| **Help Interface** | Show/hide help tooltips |
| **Voice** | Text-to-speech preferences |

### Workspaces

If your account has access to an additional workspace, the **Workspaces** card lists it with a **Show in sidebar** switch. Turning the switch off hides that workspace from your sidebar, the logo link, the move and copy menus, automatic tool suggestions, and suggested navigation.

Hiding is a display preference only. Your access does not change: a direct link to the workspace still opens it, notebooks already in that workspace keep working, and turning the switch back on shows it again. The card does not appear if you have no workspace you can hide.

### Lake digests

The **Lake digests** card lists the data lakes you get a daily digest email about. The digest is one email that lists the new files added to your subscribed lakes. On a day with nothing new you get no email.

- Each row shows the lake's name, with a **Remove** button that stops its digest.
- A lake that is archived or no longer available to you shows as "A lake that is archived or no longer available to you". You can still remove it.
- With no subscriptions, the card reads "You are not subscribed to any lake digests."

To subscribe, open a lake's page and choose **Email me a daily digest** from its **More** menu. See [Data Lakes](./data-lakes.md#daily-digest). The links in the email open a page that lists your lake digests, where you can stop one lake or all of them without signing in. That page only turns digests off. Its **Turn back on** link opens the lake and asks before switching the digest on.

### Experimental Features

Bike4Mind offers several cutting-edge features that are opt-in. **You must enable each feature here before it appears in your sidebar or UI.** For example, if you don't see "Agents" in your left navigation, it's because the Agents toggle hasn't been turned on yet.

> **Note:** Some experimental features may need to be enabled at the organization level by an admin before they appear as toggles on this page. If you don't see a feature listed below, contact your organization admin.

| Feature | What It Does | What Enabling It Adds |
|---------|-------------|----------------------|
| **[Quest Master](./quest-master.md)** | AI-powered autonomous task planning and execution | Quest Master option in AI Settings |
| **[Mementos](./mementos.md)** | AI memory system that remembers context across sessions | Mementos tab in Profile, memory recall in conversations |
| **[Artifacts](./artifacts-system.md)** | Rich interactive outputs like React components, diagrams, and code | Artifact rendering in conversations |
| **[Agents](./agents.md)** | Custom AI assistants with unique personalities and expertise | **"Agents" in the left sidebar**, agent @mention support |
| **[Research Mode](./research-mode.md)** | Compare responses from multiple AI models side-by-side | Research Mode option in notebook AI Settings |
| **[Rapid Reply](./rapid-reply.md)** | Get instant acknowledgments from fast mini models while your full response is being prepared | Quick-reply indicators in chat |
| **[Private Model Hub](./private-model-hub.md)** | Access privately hosted cutting-edge models including DeepSeek, Qwen, and other frontier models | Additional models in model selector |
| **[Research Engine](./research-engine.md)** | Search the web for information during AI conversations | Web search and deep research tools in chat |
| **[Lattice](./lattice.md)** | Create and manipulate financial pro-forma models using natural language | Lattice model artifacts in notebooks |

### Data Management

The **Application Settings** area of the Settings tab has a **Notebooks** card and a **Knowledge Files** card. A **Danger zone** section at the bottom of the tab holds the delete-all actions.

**Notebooks card:**
- **Import** - Import notebooks from a file
- **Export All** - Export all your notebooks
- **Curate** - Open notebook curation

**Knowledge Files card:**
- **Export All** - Download all your knowledge files as a zip. The zip holds the extracted text of each file, not the original files: images are not included, and very long files are shortened. When anything is shortened or left out, the zip includes a `README.txt` that names it.

**Download your data:** In the **Danger zone** section, **Download your data** with **Request export** builds a zip of your whole account: your profile, notebooks (with the images generated in them), the original bytes of your uploaded files, memories, artifacts, agents and projects. You can request one export per hour. When it is ready, Bike4Mind emails you a link to a download page, and the link works for 24 hours. If an account is very large, some file bytes can be left out; `files/index.json` in the zip says which and why.

**Delete all:** The **Danger zone** section at the bottom of the Settings tab has two buttons, **Delete all notebooks** and **Delete all knowledge files**. Each asks you to confirm and cannot be undone. Export first if you want a copy.

**Import LLM History:** The **Import LLM History** button at the top of the section imports chat history from OpenAI or Claude.

**Export telemetry data:** Under **Beta Features**, once your telemetry level is Basic or Enhanced, **Export telemetry data** downloads your usage telemetry as a JSON file. It does not include your content; use **Export All** on the Notebooks and Knowledge Files cards for that.

You can also delete an individual notebook or file from its own menu. For account deletion, see the Privacy Policy.

---

## Security Tab

The Security tab is one page that collects everything about how your account is signed in to and used. Every signed-in user can open it. Use **Refresh** at the top to reload every section.

### Two-Factor Authentication

Protect your account with two-factor authentication:

**Setting Up MFA:**
1. Click **Enable**
2. Scan QR code with authenticator app (Google Authenticator, Authy, etc.)
3. Enter verification code
4. Save backup codes securely

**Backup Codes:**
- Generate emergency access codes
- Use if you lose your authenticator
- Regenerate codes anytime

Once two-factor is on, two more lists appear in this section:
- **Passkeys** - use Face ID, Touch ID, Windows Hello or a security key instead of typing an authenticator code. Click **Add a passkey** to register one, or **Remove** to drop it.
- **Trusted devices** - devices that skip the authenticator code when you sign in, added with the **Remember this device** option at sign-in. Remove any device you no longer use or recognize, or remove them all at once.

### Signed-in Devices

The **Signed-in devices** section lists every device currently signed in to your account.

- **See your devices** - each entry shows the browser and operating system, its last-active time, and its IP address. The device you're using is marked **This device**.
- **Sign out one device** - click **Sign out** next to any other device to end just that session (for example, a public computer you forgot to log out of). Your other devices stay signed in.
- **Log out of all other devices** - the button at the bottom signs out every device **except the one you're on**. Use it if you think someone else has access to your account; you stay signed in here, and it only appears when another device is actually signed in.

Signing out of the current device (the normal **Log out** in the profile menu) now ends only that session - your phone stays signed in when you log out on your laptop, and vice versa.

**Troubleshooting:** when you sign out another device (individually or via **Log out of all other devices**), that device can stay active for up to 30 minutes (one access-token lifetime) before it's fully locked out, though it can no longer stay signed in past that window. If you need a device cut off instantly, an administrator can force-log-out your account from every device.

### Sign-in Attempts

Lists failed sign-ins and suspicious sign-in patterns against your account from the last 7 days, newest first. Each entry shows when it happened and the IP address involved. If the list is empty, nobody has failed to sign in as you in that window.

### Support Access

Shows each time support signed in to your account, when it started and how long it lasted. A visit that is still open is marked **(in progress)**.

### Approved Apps

Lists the third-party apps you have authorized through the consent screen, with the date you approved each one and the access it holds. Click **Revoke** to stop an app from renewing its access; a session it already holds may continue for up to 30 minutes before it expires.

### API Keys

Shows each of your API keys with live usage against its rate limit:
- Requests this minute and today, and when each window resets
- When the key was last used
- Alerts on unusual use, such as a sudden jump in request rate or a new IP address

To create or revoke keys, use the [API Keys Tab](#api-keys-tab).

### Blocked IP Addresses

Administrators also see the system-wide list of blocked IP addresses and ranges, including automatic sign-in lockouts. From here an administrator can block an address or range and unblock an entry. Other users do not see this section.

---

## Integrations Tab

Connect external services to enhance your workflow.

### Connected Apps

| Service | Features |
|---------|----------|
| **Google Drive** | Import files directly from Drive |
| **Okta** | Single sign-on authentication |
| **Atlassian (Jira & Confluence)** | Jira issue tracking and Confluence page search in chat |

### Atlassian Integration (Jira & Confluence)

Connect your Atlassian account to use Jira and Confluence tools directly in your AI chat sessions.

**Connecting:**
1. In the Connected Apps section, find **Atlassian (Jira, Confluence)**
2. Click **Link** to start the OAuth authorization flow
3. You'll be redirected to Atlassian to grant access
4. After authorization, you'll be returned to Bike4Mind with a confirmation

**Connection Status:**
- **Connected** (green) — Active connection with your Atlassian site name displayed
- **Needs Reconnect** (yellow) — OAuth token has expired. Click **Reconnect** to re-authorize
- **Not Connected** — Click **Link** to connect

**What You Get After Connecting:**

Once linked, Jira and Confluence tools become available as [Smart Tools](./smart-tools.md) in your chat notebooks:
- Search and view Jira issues from your connected projects
- Create and update Jira tickets through conversation
- Search Confluence pages for documentation and reference material
- Reference project context without leaving your notebook

If a tool reports that your connection has expired, return to Connected Apps and click **Reconnect**.

**Jira Webhook Notifications:**

You can also configure Jira event notifications to be delivered to a Slack channel:

1. Click **Enable Notifications** in the Jira Notifications section
2. Copy the provided **Webhook URL** and **Secret**
3. In your Jira admin panel, navigate to **Settings > System > Webhooks (under Advanced) > Create a webhook**
4. Paste the URL and secret, then select which Jira events to send

After setup, you can customize:
- **Slack Channel** — Specify a channel ID, or leave blank to receive DMs
- **Project Keys Filter** — Limit to specific Jira projects (e.g., "PROJ, ENG")
- **Priority Filter** — Filter by issue priority (Highest, High, Medium, Low, Lowest)

**Disconnecting:**

Click **Unlink** to revoke the Atlassian connection. Your Jira notification configuration will be preserved but inactive until you reconnect.

### Slack Integration

Connect your Slack workspace:

**Features:**
- Create notebooks from Slack messages
- Route messages to agents using @mentions
- Configure keyword-based routing
- Set default notebook/project

**Agent Mentions:**
- `@dev` - Developer agent
- `@pm` - Product manager agent
- `@analyst` - Analyst agent
- `@researcher` - Research agent
- `@agent` - Custom agent (configurable)

### GitHub Integration

Connect GitHub for:
- Repository references and code search in chat
- Issue tracking and pull request tools

### Webhooks

Configure outgoing webhooks for:
- Custom integrations
- Automation workflows
- Third-party services

### MCP Servers

Connect Model Context Protocol servers for:
- Extended AI capabilities
- Custom tool integrations
- External data sources

---

## API Keys Tab

Create and manage API keys for programmatic access.

### Creating API Keys

1. Click **Create API Key**
2. Name your key (e.g., "Production App")
3. Select scopes (permissions)
4. Set rate limits
5. Choose expiration

### Available Scopes

| Scope | Permission |
|-------|------------|
| `READ_NOTEBOOKS` | View notebooks and sessions |
| `WRITE_NOTEBOOKS` | Create/modify notebooks |
| `ARTIFACTS_PUBLISH` | Publish, republish and unpublish your artifacts as web pages. Does not allow reading artifacts |
| `READ_FILES` | Download and view files |
| `WRITE_FILES` | Upload and modify files |
| `AI_GENERATE` | AI generation features |
| `AI_CHAT` | AI chat features |
| `READ_PROJECTS` | View projects |
| `WRITE_PROJECTS` | Create/modify projects |
| `READ_AGENTS` | View agents and their missions |
| `WRITE_AGENTS` | Create, modify, fund and delete agents, create missions, manage their embed keys, generate agent content, and transfer credits. Can spend your credits |
| `EMBED_CHAT` | Chat with a single bound agent from an embedded widget on an allow-listed site. Minted only from the agent embed flow (needs an agent and an origin allow-list), not from the Create API Key list |
| `ME_READ` | Read your own plan tier, credit balance, and entitlements |
| `DATALAKE_READ` | List and browse data lakes you can already reach |
| `DATALAKE_QUERY` | Run retrieval queries against a lake. Spends credits |
| `DATALAKE_WRITE` | Create and update lakes, and attach, retag, or remove their files |
| `DATALAKE_SHARE` | Change who can reach a lake (visibility and ownership) |
| `HEARTH_READ` | List Hearth channels and replay their events |
| `HEARTH_WRITE` | Append Hearth events, create channels, and advance actor cursors |
| `MARKETING_REPORTS_READ` | Read published marketing reports |
| `MARKETING_REPORTS_WRITE` | Create and update marketing reports |

### Rate Limiting

Set limits to control usage:
- Requests per minute
- Requests per day

### Key Management

- **Rotate** - Generate new secret (invalidates old)
- **Revoke** - Permanently disable key
- **Delete** - Remove an already-revoked key from your list
- **View usage** - See last used timestamp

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

The API Keys section includes:
- Quick start guide
- Endpoint reference
- Code examples (cURL, JavaScript, Python)

---

## System Prompts Tab

Manage custom AI instructions that apply across your sessions.

### What Are System Prompts?

System prompts are instructions given to AI before your conversations. They define:
- AI personality and tone
- Domain-specific knowledge
- Response guidelines
- Behavioral constraints

### Managing System Prompts

- **Upload** - Add new prompt files
- **Enable/Disable** - Toggle prompts without deleting
- **Delete** - Remove prompts permanently
- **Search** - Find prompts by name

---

## Mementos Tab

*(Experimental Feature)*

View and manage your AI memory entries:
- See what the AI remembers about you
- Delete specific memories
- Review memory categories

---

## Credit Analytics Tab

Understand your AI usage patterns.

### Usage Overview

- **Total credits used** - Cumulative consumption
- **Burn rate** - Average daily usage
- **Days remaining** - Estimated time until credits run out

The spend breakdown follows the period selected above the credit ledger. Charges without a per-call record appear as **Other charges (no per-call detail)**. The daily chart includes only charges with per-call records, so it can show less than the ledger total. The headline uses the posted ledger total. If per-call records exceed it, a note explains the difference instead of replacing the ledger figure. Real charges below one credit display as **`<1`**, rather than zero.

### Time Periods

View analytics for:
- Last 7 days
- Last 30 days
- Last 90 days
- Last 180 days

### Model Breakdown

See which AI models consume most credits:
- Per-model usage charts
- Cost comparison
- Usage trends

### Transaction History

Review credit transactions:
- Purchases
- Usage by date
- Model attribution

---

## Email Inbox Tab

Manage email-to-notebook functionality.

### How It Works

1. Forward emails to your Bike4Mind inbox address
2. Emails are converted to notebook entries
3. Ask AI questions about email content

### Features

- View ingested emails
- See email-based notebook history
- Manage forwarding settings

---

## Tips & Best Practices

### Security

1. **Enable MFA** - Significantly improves account security
2. **Use strong passwords** - Unique, complex passwords
3. **Review activity** - Check the Security tab regularly
4. **Rotate API keys** - Periodically refresh keys

### Integrations

1. **Start simple** - Add integrations as needed
2. **Configure routing** - Set up Slack routing for efficiency
3. **Test webhooks** - Verify before production use

### Data Management

1. **Export regularly** - Back up important notebooks
2. **Clean up** - Remove unused sessions and files
3. **Monitor storage** - Stay within limits

---

## Related Features

- [Organizations & Teams](./organizations-teams.md) - Team settings
- [Notebooks](./notebooks.md) - Where settings apply
- [Smart Tools](./smart-tools.md) - Tools available in your notebooks
- [AI Models](./ai-models.md) - Model selection and availability
- [Agents](./agents.md) - Custom AI assistants
- [Quest Master](./quest-master.md) - Autonomous task planning
