---
title: Data Lake Research
description: Set up research runs that find new sources for a data lake, review what they propose, and undo changes from the lake's History.
sidebar_position: 18
last_reviewed: 2026-12-16
---

# Data Lake Research

A research run looks for new material for one data lake. It searches the web, or reads a feed, with the settings you save. It puts what it finds in the lake's review queue.

Nothing is added because of a relevance score. A person approves each proposal, unless it comes from a site you marked as trusted and turned on automatic adding for.

You need manage rights on the lake to use any of this. A member who can only read a lake does not see the Research, Proposals or History tabs.

To drive research from code or from an AI assistant, see [Automate lake research](../api/automate-lake-research.md).

## Where research lives

Open the Data Lakes manager and select a lake. The lake info panel shows these controls to lake managers:

- **Research**, in the **More** menu, opens the lake's settings on the **Research** tab.
- **Settings** opens the same dialog on the **Settings** tab.
- A button such as **3 sources to review** appears while proposals are waiting. It opens the **Proposals** tab.

The settings dialog has the tabs Settings, Spend, History, Proposals and Research, depending on your rights. The Proposals tab shows the number of waiting proposals, for example **Proposals (7)**.

## Set up your first configuration

A configuration is a saved set of research settings. A lake can hold up to 20.

1. Open the **Research** tab and choose **New configuration**.
2. Enter a **Name**. Names are limited to 120 characters.
3. Leave **Source** on **Web search**, or choose **Feed** to read an RSS or Atom feed. A feed adds a **Feed address** field.
4. Describe **What to look for**, up to 500 characters. For a feed, the field is called **Topic**. A search uses this text as the web search and as the question each result is judged against.
5. Pick a **Schedule**: **Off (Run now only)**, **Hourly**, **Every 4 hours**, **Every 6 hours**, **Every 8 hours**, **Daily**, **Weekly** or **Monthly**. Web search can run every 6 hours at most, so the hourly and every-4-hours options are disabled for it. A feed can run hourly.
6. Pick a depth under **Depth and cost**: **Quick**, **Standard** or **Deep**. The line under the buttons shows the judge model, the number of results and proposals, and the cost ceiling for that choice.
7. Choose **Save configuration**.

Save stays disabled until you add a name and what to look for, plus the feed address for a feed. The form says "Add a name and what to look for to save."

Choose **Run now** on the saved configuration to start a run. **Run now** ignores the schedule, including a paused one. It is still limited to one run at a time per lake and to 25 manual runs in any 24 hours. While one run is active in the lake, the other cards show **Another run in progress**.

### Advanced settings

Choose **Advanced settings** to change the details.

| Setting | What it does |
| --- | --- |
| **Relevance model** | The model that judges each result, chosen in the same model picker chat uses. |
| **Search results** | How many results one run looks at, from 1 to 50. For a feed it is **Feed items per run**. |
| **Proposals per run** | The most proposals one run adds to the queue, from 1 to 25. |
| **Only results from the last** | A recency limit in days, up to 366. Leave it blank for any age. |
| **Minimum relevance** | A percent from 0 to 100. Below this, a result is never fetched or proposed. |
| **Cost ceiling** | The most one run spends on judging. See [Cost](#cost). |
| **Hold scheduled runs at** | Shown when a schedule is on. See [Schedules](#schedules-pause-and-held). |
| **Item rules** | Plain-language conditions that block an item, or hold back an item that would be added automatically for review. |
| **Tags to propose** | Suggested tags shown on each proposal. Approving applies the lake tag, not these. |

### Which sites to use

The **Which sites to use** group sits under **What to look for**. It holds three lists. Type or paste a site and press Enter; a pasted link becomes its site. A site entry includes its subdomains.

- **Always use** (green check): list only sites whose content you control or vouch for. Never list a host where anyone can publish, such as a blogging platform, a code-hosting site or a shared file host.
- **Add trusted results automatically**: a switch below the three lists. It stays off until the list has a site. When on, a first-time result from an **Always use** site joins the lake without your approval. While it is on, an entry that is a bare public suffix, such as `com` or `github.io`, is rejected. The error says the entry covers every site under it and asks for a specific site. Anything you declined before, and every other site, still waits for review. Turn on automatic adding only for sites whose content you trust. **Added automatically per run** caps how many a run adds, and the proposal limit applies as well.
- **Ask me first** (amber eye): results from these sites go to the review queue.
- **Never use** (red block): results from these sites are dropped. This list wins over every other setting.
- **Sites not on any list**: one sentence under the lists sets what happens to a result from any other site. Choose **Ask me first** or **Skip**. If you choose **Skip**, put at least one site on **Always use** or **Ask me first**, or the form refuses to save.

The saved configuration card shows each list that has sites as a row of coloured chips.

Turning automatic adding off, removing a trusted site, or adding a site to **Never use** or **Ask me first** stops a run already in progress from adding more. Turning it on, adding sites or changing the limit applies from the next run. Each automatic addition is marked in the lake's History and on the source itself.

Automatic adding works only while the person who last saved the research configuration can manage the lake. If they lose that right, new results wait for review until someone who can manage the lake saves the configuration again.

### Item rules

An item rule is a short condition, for example "the author works for a named company". Each rule either **Block**s the item or sends it to review (**Send to review**). A model checks each **Block** rule on every item that clears the relevance check and is fetched. It checks each **Send to review** rule only on an item that would otherwise be added automatically, because a review-tier item goes to a person anyway. The checks use the item's feed fields and the text of its page.

A rule can never add anything. It never removes content that is already in the lake. A rule that cannot be checked never blocks an item and never adds one. If the item would otherwise be added automatically, it goes to review instead.

You can have up to 10 rules, each up to 300 characters. Rule checks use the relevance model, so they count toward the cost ceiling. Rules are not a control against an author who writes a page to fool the checker: the check is a single model call over the page text. Rules apply from the next run.

A search result blocked by a rule is not remembered, so each run that finds it checks it again. A feed item blocked by a rule is marked settled and is not checked again unless a setting in the feed check below changes.

### Reading a feed

With **Source** set to **Feed**, each run considers only items it has not seen before. A feed that publishes more items than **Feed items per run** allows falls behind, and the run card shows how many items are waiting.

Changing the topic, the model, the relevance threshold, **Only results from the last**, any site list, **Sites not on any list** or the item rules re-checks the newest items under the new settings. Items still waiting in the queue stay there. Changing the feed address starts fresh from the newest items.

## Schedules, pause and held

A schedule runs the configuration hourly, every 4, 6 or 8 hours, daily, weekly or monthly. The card shows a line such as "Runs weekly. Next run: Tue 3 Dec. Held while 25 or more proposals are waiting." For a schedule that runs more than once a day, the next run also shows the time.

A lake runs one research run at a time. **Run now** is disabled while a run is active. If a scheduled run starts after you opened the tab and you press **Run now**, it is refused with "A scheduled run is in progress. Run now again when it finishes." A lake can start 25 scheduled runs and 25 manual runs in any 24 hours, counted separately, so scheduled runs never use up the budget for **Run now**.

- **Pause schedule** stops scheduled runs and keeps the schedule. The card reads "Paused. Runs weekly when resumed." **Resume schedule** starts it again on the same schedule. **Run now** still works while paused.
- **Held** means the schedule is waiting for you. The card says "Held: 30 proposals are waiting. Scheduled runs resume when fewer than 25 are waiting." A **Review proposals** link opens the Proposals tab.
- **Hold scheduled runs at** sets the number. The default is 25, and the largest value is 500. **Run now** is never blocked by it. The card warns you when a run you start will add to a long queue.
- When the scheduler skips a due run for another reason, the card says why. If another run is in progress, it retries in about 15 minutes. If the lake is not active, for example a draft or archived lake, it waits for its next scheduled time. For the daily run limit, too few credits for the lake owner, or paused spending for the lake owner, it retries in about an hour.
- Scheduled runs use the account the lake owner had selected when they saved the configuration. If the owner leaves that Team, scheduled runs pause. They never move to the owner's personal balance.
- When scheduled runs fail, the card shows how many failed in a row and the latest reason.

## Cost

Each run spends credits on relevance judgments. The **Cost ceiling** field says: "Judgement spend for one run, paid from the lake owner's credits (their organization's pool if they belong to one)." The run stops when it would exceed the ceiling. The credits come from the account of the person who created the lake, or from their organization's pool when their account belongs to an organization. This stays the same after ownership of the lake is transferred, because the creator never changes. A lake run by the platform itself is paid by the platform within a monthly budget, and nobody's credits are used.

- The ceiling must be above $0 and can be up to $5.00. **Quick** uses $0.05, **Standard** $0.25 and **Deep** $1.00.
- With a schedule that runs more than once a day, the form shows "Up to $X a run, up to $Y a day for this schedule." The daily figure is the ceiling times the runs per day: 24 for hourly, 6 for every 4 hours, 4 for every 6 hours and 3 for every 8 hours. It covers one configuration. Each configuration has its own schedule, so a lake with several scheduled configurations can spend more. A feed run that finds no items to check (nothing new and nothing waiting for a retry) spends nothing on judging.
- With a schedule on, the form shows "Roughly up to $X a month at this schedule." It multiplies the ceiling by 744 runs for hourly, 186 for every 4 hours, 124 for every 6 hours, 93 for every 8 hours, 31 for daily, 5 for weekly and 1 for monthly. It is an upper bound.
- When your deployment meters credits, a run is refused when the credits it would be paid from (the creator's, or their organization's pool) cannot cover its ceiling.

Each run card shows what that run spent.

## Reading a run

Recent runs are listed on the Research tab. Each shows a status chip: **Queued**, **Running**, **Finished**, **Reached limit**, **Failed** or **Did not finish**. A run that stopped at a limit reads **Reached limit**. **Did not finish** marks a run that stopped without settling.

The summary line counts where the results went, separated by middle dots. It lists only the drop counts that are not zero. For example, it can read 9 found, 5 proposed, 1 below the relevance floor and 2 could not be fetched. A run that stopped at the time limit leaves the rest to be checked next run.

| The run says | What happened | What changes it |
| --- | --- | --- |
| **found** | Results the search returned. For a feed, **new item** counts the new items. | **Search results** |
| **proposed** | Results that reached the review queue. | **Proposals per run** |
| **added automatically** | Part of proposed. Trusted results the run added without a reviewer. | **Added automatically per run** |
| **trusted, not added automatically** | Part of proposed. Trusted results the rule tried but did not add. | Nothing to change. They wait for review. |
| **sent to review by a rule** | Part of proposed. A review rule took them out of automatic adding. | **Item rules** |
| **on your Never use list** | From a site on the Never use list, or with no usable web address. | **Never use** |
| **from sites not on any list (set to Skip)** | From a site on none of your lists, while **Sites not on any list** is set to **Skip**. | **Sites not on any list** |
| **search link never revealed its site (skipped; usually clears on the next run)** | A search link that hid its site. Skipped. It usually clears on the next run. | Nothing. Run again. |
| **blocked by an item rule** | A rule with the Block action removed it. | **Item rules** |
| **below the relevance floor** | The judge scored it below the minimum. | Lower **Minimum relevance** to keep more. |
| **could not be judged (the model call failed)** | The judge failed on it. | Nothing. Try the run again. |
| **already in the lake** | The lake already holds it. | Nothing. |
| **already awaiting review** | A proposal for this source is already waiting. | Nothing. |
| **previously declined** | You declined it before and it has not changed. | Nothing. |
| **unusable source** | It has no usable web address. | Nothing. |
| **could not be fetched** | The page could not be fetched or read. | Nothing. |
| **not judged (the judge was unavailable, so the run stopped)** | The run stopped before scoring these. | Nothing. Try the run again later. |

Under the summary, the run can show a hint for its largest group of dropped results. It says what the group was, then names the setting and the value the run used, for example "Check Sites not on any list (Skip) under Which sites to use." The hint appears only when a setting explains that group, and either the run proposed nothing or the group holds at least 3 results and at least half of everything the run proposed or dropped. **Adjust settings** opens the run's configuration with the setting in focus.

A run that stopped early shows why:

- "Stopped at the cost ceiling for one run. Raise Cost ceiling in Advanced settings to check more."
- "Reached the proposals limit for one run. Raise Proposals per run in Advanced settings to see more."
- "Stopped at the time limit for one run. The rest are checked next run."
- "Stopped because the relevance judge was unavailable. No setting applies. Try again later."
- "Went through every search result" (or "Went through every new feed item") means the run looked at everything it found.

## Review proposals

Open the **Proposals** tab. **Waiting for review** shows the queue and **Declined** shows what you declined. You can sort by **Most relevant first** or **Newest first**.

Each proposal shows its title, the relevance as a percent, why it was proposed, what found it, and an excerpt. A **Previously declined** chip marks a source that came back changed. A proposal that an item rule sent to review says which rule matched, for example "Sent to review: matched" followed by the quoted rule. The excerpt is labelled "Excerpt from the source - not yet reviewed", so read the source before you approve.

- **Add to lake** fetches the page now and adds it to the lake. It is chunked like any other file and tagged with the lake tag only. Suggested tags are not applied.
- **Skip** declines the proposal. For a few seconds it offers an optional reason: **Not relevant**, **Too old** or **Wrong source**. A decline is remembered, so the same source is not proposed again unless its content changes.
- **Restore to queue** (on the Declined view) puts a declined proposal back in the queue. The excerpt is not kept after a decline, so open the source to judge it again.

## History and Undo

Every change to research settings and proposals is recorded in the lake's **History** tab, along with lake-level events such as settings and visibility changes, ownership transfers, archiving, access grants, uploads and research runs starting and finishing. A row shows when the change happened, who made it, how they were authorized, and what changed. Settings changes name the setting and show the old and new value. Approvals, declines and automatic additions are recorded too.

File additions and removals are kept for 450 days. Older file changes are not shown. The tab says when the list is cut short.

Only lake managers can see History. A member with read access cannot.

An **Undo** button appears on a row when the change can be reversed. Undoing is itself recorded in History. A row you undid shows **Undone** instead of the button, and a change can be undone once.

You can undo:

- a change to a configuration's settings
- creating a configuration, while it still exists
- deleting a configuration, for 30 days after the delete
- approving a proposal, which removes the file the approval added
- declining a proposal, which puts it back in the queue
- restoring a proposal, which declines it again
- adding a file to the lake
- removing a file from the lake, for 30 minutes after the removal

Some rows have no button and show a note instead:

- "Re-approve from Proposals" on a restore that came from an unapprove.
- "Delete it from Research" on a configuration that was recreated by an undo.
- "This change is too old to undo" on a delete older than 30 days.
- "Add it again from your files" on a file removal older than 30 minutes.

An undo can be refused. The row shows the reason, for example:

- "A later change touched the same item, so this one cannot be undone"
- "A later change touched the same file, so this one cannot be undone"
- "The approved file was added or removed after this approval, so it cannot be undone"
- A message that names the setting when its value changed since this edit, or when the old value no longer passes today's checks.
- "This research configuration no longer exists"
- "Already undone"

After a refusal that names a setting, fix that setting and try again.
