---
title: Data Lakes
description: Curated knowledge collections for AI-powered retrieval
sidebar_position: 17
last_reviewed: 2026-12-16
---

# Data Lakes

Data Lakes are curated collections of documents that power AI retrieval in Bike4Mind. They provide structured, scoped access to knowledge bases so the AI can search and reference domain-specific content during conversations.

## How It Works

A Data Lake groups files under a common tag prefix and makes them available to AI tools like knowledge base search and retrieval. Each Data Lake has:

- **Name and slug** -- a human-readable identifier
- **File tag prefix** -- scopes which uploaded files belong to the lake
- **Access controls** -- an optional required user tag and required entitlement key, plus the lake's visibility, determine who can query the lake
- **Organization scoping** -- lakes can be scoped to a specific organization

## Access Control

A lake can declare a required user tag, a required entitlement key, or both. The two are independent: a user who satisfies either requirement is granted access. A lake that is scoped to an organization also requires the user to belong to that organization, so a tag holder outside the organization is refused. A lake that declares neither a requirement nor an organization, and is not public, is private: only the people who manage it and the people it is shared with can read it. A public lake still honors any requirement it declares.

When an AI tool performs a knowledge base search, it automatically resolves which Data Lakes the current user can access.

## Lifecycle

Data Lakes follow a lifecycle with these statuses. The product shows **Live** for the `active` status:

| Status | Description |
|--------|-------------|
| Draft | Not yet live, excluded from AI retrieval |
| Live | Available for AI retrieval (stored as `active`) |
| Archiving | Being archived |
| Archived | Archived, not searchable |
| Unarchiving | Being brought back from archive |
| Restoring | Being recovered from a delete |
| Deleting | Removal in progress |
| Deleted | Deleted, can be restored |
| Purging | Being permanently erased, cannot be recovered |

Archiving and deleting are two separate reversal paths, and each has its own in-progress status --
`Unarchiving` comes back from `Archived`, `Restoring` comes back from `Deleted`. Only one lifecycle
action can hold a lake at a time.

**A new Data Lake starts as `Draft`, and a draft lake is excluded from AI retrieval.** The assistant
cannot find its files even after they finish uploading and indexing. Adding files does not take a
lake live -- going live is a deliberate step, so that no lake starts grounding answers without someone
choosing it. Once the lake is ready, open it in the Data Lakes list and choose **More > Go live**.

This holds for a lake the assistant creates from chat with the **Save to Data Lake** tool (see
[Smart Tools](./smart-tools.md)) too: it starts as `Draft`, and saving files into it does not take it live.

## Lake page

Each lake has its own page at `/lakes/<lake-id>`. You open it with **Open page** on a lake's details in the Data Lakes manager, in the lake settings dialog, or on a lake card in Discover. A followed or public lake in the manager's list, other than a built-in lake, also opens its page directly.

The header shows the lake's name, description, status and visibility. **Start chat** starts a conversation grounded on the lake. You see **Follow** on a public lake you do not manage, when lake following is enabled. You see **Settings** on a lake you manage, and it opens the lake settings in a side sheet.

The page has up to three tabs:

- **Needs a decision** lists the sources proposed for the lake, for you to add (**Add to lake**) or decline (**Skip**). Only people who manage the lake see this tab, and it shows the number of waiting proposals. When proposals are waiting, the page opens on it.
- **What is new** lists the files that recently joined the lake. Built-in lakes do not have this tab.
- **What the lake knows** lists the files in the lake.

You can link to a tab with `?tab=decisions`, `?tab=new` or `?tab=knows`. If you cannot read a lake, its page shows "Page not found".

### Lake digest email

The lake digest is one email that lists the new files added to the lakes you subscribed to. It has a section for each lake with new files. When none of your lakes has anything new, you get no email.

You choose a cadence for each lake:

- **Daily** sends an email each day when the lake has new files since your last one.
- **Weekly** sends an email on Mondays (UTC) covering the files added since your last one. A weekly section names its start date, for example "since Mon 8 Dec". If a Monday email fails, the digest is sent on a later day once your last email is 8 days old, covering at most the last 14 days.

If you have both kinds, the daily and weekly sections arrive together in one email.

To turn it on, open the lake's page, open the more options menu (the three-dot button) in the header and choose **Email me a digest**. A dialog asks how often you want it, with **Daily** selected. You can subscribe to any live lake you can read, except a built-in lake, and only while the digest feature is turned on for your deployment. Once you are subscribed, the menu shows your current cadence, an item to switch to the other one, and **Turn off the digest**. You can also change the cadence or remove a lake under **Lake digests** on the Settings tab of your profile (see [Profile & Settings](./profile-settings.md#lake-digests)), or use the links in the email. They open a page that lists your lake digests, where you can stop one lake or all of them without signing in. The page only turns digests off. Its **Turn back on** link opens the lake and asks before switching the digest on.

Subscribing is separate from following. Unfollowing a lake does not turn its digest off. If you lose access to a lake, its section stops appearing, and you can still remove the subscription.

## FAQ

**How do I create a Data Lake?**
You create one in the Data Lake wizard. Its final button reads **Create lake**, **Create and sync** or **Start Upload**. Your deployment can require a paid plan to create a lake: the message is "Data lakes need a paid plan: creating a lake and connecting Google Drive or GitHub to one are available with an active paid subscription, a seat in an organization on a paid plan, or a credit purchase. Upgrade or buy credits, then try again."

**Can I query multiple Data Lakes at once?**
Yes. The AI retrieval tools search across the Data Lakes you have access to. A draft lake is excluded.

**How are files added to a Data Lake?**
Choose **Add files** on the lake to upload them, or **Add existing files** in its **More** menu to add files you already have. Files carry the lake's file tag prefix, and the lake tracks its file count and total size.

**Can an API key ground a session on a lake its owner is not a member of?**
Only if the key was *bound* to that lake when it was minted. Creating a session can name
`preauthorizedLakeIds` to admit a lake the creator manages but is not a member of; for an API-key
caller that admission additionally requires the key itself to carry the lake in its binding list.
Bindings are set at mint time by an administrator (**Generate API Key** on a user under **Admin > Users**), can only
name lakes the key's owner already manages, and cannot be added to an existing key -- which is what
stops a leaked key from reaching every lake its owner manages. A caller whose key lacks the binding
gets a 403 that starts `This API key is not bound to data lake <id>`; the fix is a newly minted key, not a
permission change.

**Why does a reply say "Searched part of your library, so this answer may be incomplete."?**
Grounded answers scan the library under per-turn bounds -- a candidate-document cap and a chunk
budget -- and they skip documents whose embeddings came from a different model than the one running
the query, and documents that are still being indexed. When any of that applies, the reply carries a
note, and **Details** lists the specific reasons. The important consequence is what the answer does *not* prove: a "nothing found"
on a partial scan is not evidence that the library holds nothing relevant. Narrow the question, or
wait if the banner says documents are still being indexed.

**I got "This data lake moved to '...' while it was being archived" (or deleted, restored, promoted or demoted). What happened?**
Two lifecycle actions ran on the same lake at once, for example an archive and a delete started
before the first one finished. Only one of them completes, and the other reports this instead of
overwriting it. The message names the status the lake moved to. Re-run the action you wanted if it
is still available.

**I saved a research configuration and nothing new appeared in the lake's History tab. Why?**
History records a research-configuration edit only when a setting meaningfully changes. Saving the same values again, or reordering the same list entries, adds no row. See [History and Undo](./data-lake-research.md#history-and-undo).

**Can research read a feed instead of searching the web?**
Yes. Set **Source** to **Feed** on a research configuration. See [Reading a feed](./data-lake-research.md#reading-a-feed).

**Can research add sources to a lake without my approval?**
Only from sites you list as trusted, and only when you turn on automatic adding. Everything else waits for your approval, and a relevance score never adds anything. See [Which sites to use](./data-lake-research.md#which-sites-to-use).

**Can I stop research from proposing items I do not want, such as press releases?**
Yes. Add **Item rules** to the configuration. See [Item rules](./data-lake-research.md#item-rules).

**Can I undo a research change or an approval?**
Often, from the lake's **History** tab. See [History and Undo](./data-lake-research.md#history-and-undo).

**Who can connect a Google Drive folder to a Data Lake?**
On an organization Data Lake, an organization owner, co-owner or manager (or a platform admin). On a
personal Data Lake, only the person who created it: the folder syncs using their own linked Google
Drive, so unlinking Google Drive from their profile stops that sync until they link it again and
reconnect the folder. Either way the Data Lake must be connector-fed and in the Draft or Live status. A curated
Data Lake must be switched to connector-fed in its settings first. A Drive folder can feed only one
Data Lake, personal or organization. To move a Drive-fed Data Lake into or out of an organization,
disconnect its folder first and reconnect it afterwards.

**Who can connect a GitHub repository to a Data Lake, and what if the lake is curated?**
On an organization Data Lake, an organization owner, co-owner or manager (or a platform admin). On a personal
Data Lake, only the person who created it, who is also the only one who can re-sync or disconnect it.
The Data Lake must be connector-fed and in the Draft or Live status. A repository can feed only one Data Lake,
personal or organization. To move a GitHub-fed Data Lake into or out of an organization, disconnect
its repository first and reconnect it afterwards.
On a curated Data Lake, **Connect GitHub** offers to switch it to connector-fed for you. The switch
applies to the whole Data Lake, not just GitHub: any connector or scheduled import can then add
files to it. It is made only when the connection can actually start, so if it cannot (for example,
the lake is archived) the lake stays curated and nothing changes. The
switch is recorded in the lake's History tab. If you leave GitHub's page without finishing, the lake
stays connector-fed; switch it back in its settings if you no longer want that.

**What happens when I disconnect a GitHub repository?**
Every file the connection synced into the Data Lake is permanently deleted, the same way a Google
Drive disconnect works, and the confirmation dialog shows how many files that is before you
confirm. There is one extra consequence GitHub does not share with Drive: the GitHub App is
installed on the whole account, so if this Data Lake is the last one bound to that installation,
disconnecting also uninstalls the App from the account. The confirmation says so when that is the
case. To reconnect afterwards, the account owner - an organization owner for an organization
account - has to reinstall the App on GitHub first; **Refresh list** in the repository picker
cannot bring back an uninstalled App.

**What happens when I disconnect a Google Drive folder?**
Every file the connection brought into the Data Lake is permanently deleted, along with its
extracted text and search entries, and it is removed from any chat it was attached to. This cannot
be undone. The confirmation dialog shows how many files will be deleted before you confirm. Files
you uploaded by hand are kept.

**Why does my Drive connection say "Disconnecting"?**
The files are removed in the background. Until that
finishes the connection shows **Disconnecting** and cannot be synced. If it stops making progress,
a **Retry disconnect** button appears.

**Why does my Drive connection say "Credential error"?**
Google Drive access for the connection was revoked or has expired, so syncing has stopped. Click
**Reconnect Google Drive**, approve Google's consent screen, and the folder re-syncs when you return.

**Why is a file from my Drive folder or GitHub repository missing from the Data Lake?**
Sync skips files it cannot ingest, for example a file over the size limit, a file type that cannot
be imported, or a GitHub file that is not text. When files were skipped,
the Data Lake manager shows a chip such as **3 files not ingested** to anyone who can manage the
lake. Click it to see each file by name with the reason it was skipped. A file leaves the list once
it ingests or is removed from the folder or repository. Files skipped because the lake owner's
storage was full are retried on a later sync.

## Related

- [Knowledge Management](./knowledge-management.md) -- uploading and managing files
- [Smart Tools](./smart-tools.md) -- AI tools that query Data Lakes
