---
title: Data Lakes
description: Curated knowledge collections for AI-powered retrieval
sidebar_position: 17
---

# Data Lakes

Data Lakes are curated collections of documents that power AI retrieval in Bike4Mind. They provide structured, scoped access to knowledge bases so the AI can search and reference domain-specific content during conversations.

## How It Works

A Data Lake groups files under a common tag prefix and makes them available to AI tools like knowledge base search and retrieval. Each Data Lake has:

- **Name and slug** -- a human-readable identifier
- **File tag prefix** -- scopes which uploaded files belong to the lake
- **Access controls** -- user tags and entitlement gates determine who can query the lake
- **Organization scoping** -- lakes can be scoped to a specific organization

## Access Control

Data Lakes support two layers of access control:

1. **User tags** -- users with the required tag can access the lake's content
2. **Entitlements** -- subscription-level or role-based entitlement keys provide an additional gate

When an AI tool performs a knowledge base search, it automatically resolves which Data Lakes the current user can access based on their tags and entitlements.

## Lifecycle

Data Lakes follow a lifecycle with these statuses:

| Status | Description |
|--------|-------------|
| Draft | Being configured, not yet active |
| Active | Available for AI retrieval |
| Archiving | Being moved to cold storage |
| Archived | In cold storage, not searchable |
| Unarchiving | Being brought back from archive |
| Restoring | Being recovered from a delete |
| Deleting | Removal in progress |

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

Each lake has its own page at `/lakes/<lake-id>`. You open it with **Open page** on a lake's details in the Data Lakes manager, in the lake settings dialog, or on a lake card in Discover. A followed or public lake in the manager's list also opens its page directly.

The header shows the lake's name, description, status and visibility. **Start chat** starts a conversation grounded on the lake. You see **Follow** on a public lake you do not manage. You see **Settings** on a lake you manage, and it opens the same settings dialog as the manager.

The page has two tabs:

- **Needs a decision** lists the sources proposed for the lake, for you to add or decline. Only people who manage the lake see this tab. When proposals are waiting, the page opens on it.
- **What the lake knows** lists the files in the lake.

You can link to a tab with `?tab=decisions` or `?tab=knows`. If you cannot read a lake, its page shows "not found".

### Daily digest

The daily digest is one email that lists the new files added to the lakes you subscribed to. It has a section for each lake with new files. On a day when none of your lakes has anything new, you get no email.

To turn it on, open the lake's page, open the **More** menu in the header and choose **Email me a daily digest**. You can subscribe to any lake you can read. Choose the item again to turn it off. You can also remove a lake under **Lake digests** on the Settings tab of your profile (see [Profile & Settings](./profile-settings.md#lake-digests)), or use the links in the email. They open a page that lists your lake digests, where you can stop one lake or all of them without signing in. The page only turns digests off. Its **Turn back on** link opens the lake and asks before switching the digest on.

Subscribing is separate from following. Unfollowing a lake does not turn its digest off. If you lose access to a lake, its section stops appearing, and you can still remove the subscription.

## Use Cases

- **Domain-specific knowledge** -- upload medical literature, legal documents, or technical manuals and scope retrieval to authorized users
- **Organization knowledge bases** -- each org can maintain its own curated content
- **Product documentation** -- give AI access to internal docs for support workflows

## FAQ

**How do I create a Data Lake?**
Data Lakes are created and managed by administrators. Contact your admin to set up a new lake with the appropriate tag prefix and access controls.

**Can I query multiple Data Lakes at once?**
Yes. The AI retrieval tools automatically search across all Data Lakes you have access to based on your user tags and entitlements.

**How are files added to a Data Lake?**
Files are tagged with the lake's file tag prefix when uploaded. The lake tracks file count and total size automatically.

**Can an API key ground a session on a lake its owner is not a member of?**
Only if the key was *bound* to that lake when it was minted. Creating a session can name
`preauthorizedLakeIds` to admit a lake the creator manages but is not a member of; for an API-key
caller that admission additionally requires the key itself to carry the lake in its binding list.
Bindings are set at mint time by an administrator (Admin -> Users -> Generate API Key), can only
name lakes the key's owner already manages, and cannot be added to an existing key -- which is what
stops a leaked key from reaching every lake its owner manages. A caller whose key lacks the binding
gets `403 This API key is not bound to data lake <id>`; the fix is a newly minted key, not a
permission change.

**Why does a reply say "Only part of your library was searched"?**
Grounded answers scan the library under per-turn bounds -- a candidate-document cap and a chunk
budget -- and they skip documents whose embeddings came from a different model than the one running
the query. When any of that applies, the reply carries a warning banner, and expanding it lists the
specific reasons. The important consequence is what the answer does *not* prove: a "nothing found"
on a partial scan is not evidence that the library holds nothing relevant. Narrow the question, or
wait if the banner says documents are still being indexed.

**I got "this data lake moved to '...' while it was being archived/deleted/restored". What happened?**
Two lifecycle actions ran on the same lake at once -- for example Archive and Delete were both
started from the lake's panel before the first finished. Only one of them can complete, and the
other reports this instead of overwriting it. The message names the status that won; the lake is in
that state and is safe to act on from there. Re-run the action you wanted if it is still available.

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
On an organization Data Lake, an organization owner or manager (or a platform admin). On a
personal Data Lake, only the person who created it: the folder syncs using their own linked Google
Drive, so unlinking Google Drive from their profile stops that sync until they link it again and
reconnect the folder. Either way the Data Lake must be connector-fed and not archived. A curated
Data Lake must be switched to connector-fed in its settings first. A Drive folder can feed only one
Data Lake, personal or organization. To move a Drive-fed Data Lake into or out of an organization,
disconnect its folder first and reconnect it afterwards.

**Who can connect a GitHub repository to a Data Lake, and what if the lake is curated?**
On an organization Data Lake, an organization owner or manager (or a platform admin). On a personal
Data Lake, only the person who created it, who is also the only one who can re-sync or disconnect it.
The Data Lake must be connector-fed and not archived. A repository can feed only one Data Lake,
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
The files are removed in the background, so a large folder can take a few minutes. Until that
finishes the connection shows **Disconnecting** and cannot be synced. If it stops making progress,
a **Retry disconnect** button appears.

**Why does my Drive connection say "Credential error"?**
Google Drive access for the connection was revoked or has expired, so syncing has stopped. Click
**Reconnect Google Drive**, approve Google's consent screen, and the folder re-syncs when you return.

**Why is a file from my Drive folder or GitHub repository missing from the Data Lake?**
Sync skips files it cannot ingest, for example a file over the size limit, a file type that cannot
be imported (such as a Google Form), or a GitHub file that is not text. When files were skipped,
the Data Lake manager shows a chip such as **3 files not ingested** to anyone who can manage the
lake. Click it to see each file by name with the reason it was skipped. A file leaves the list once
it ingests or is removed from the folder or repository. Files skipped because they could not be
downloaded, or because the lake owner's storage was full, are retried on a later sync (for Drive,
at the latest on its daily full re-sync).

## Related

- [Knowledge Management](./knowledge-management.md) -- uploading and managing files
- [Smart Tools](./smart-tools.md) -- AI tools that query Data Lakes
