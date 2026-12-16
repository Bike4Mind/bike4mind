---
title: Knowledge Management
description: Upload documents and manage how data lakes chunk, index and share them
sidebar_position: 5
last_reviewed: 2026-12-16
tags: [knowledge, documents, search, upload]
---

# Knowledge Management

You upload documents to Bike4Mind, which splits them into chunks, embeds them for semantic search, and makes them available to retrieval.

## Supported File Formats

A file with one of these filename extensions is accepted:

- **Documents and text** - PDF (`.pdf`), Word (`.docx`), PowerPoint (`.pptx`), plain text (`.txt`, `.text`), Markdown (`.md`, `.mdx`), Mermaid diagram source (`.mmd`)
- **Data files** - `.csv`, `.xls`, `.xlsx`, `.json`, `.xml`, `.yaml`, `.yml`, `.toml`
- **Code and configuration** - JavaScript and TypeScript (`.js`, `.mjs`, `.cjs`, `.jsx`, `.ts`, `.tsx`), Python (`.py`), Java (`.java`), C and C++ (`.c`, `.h`, `.cpp`), C# (`.cs`), PHP (`.php`), Ruby (`.rb`), Go (`.go`), Swift (`.swift`), Kotlin (`.kt`), Rust (`.rs`), CSS (`.css`), Less (`.less`), Sass (`.sass`, `.scss`), shell scripts (`.sh`, `.bash`), and `.ini`, `.conf`, `.env`, `.log` and `.sql` files (read as plain text)
- **Web content** - HTML (`.html`, `.htm`, `.shtml`), and import from a URL
- **Images** - JPEG (`.jpg`, `.jpeg`, `.jfif`, `.jpe`), PNG (`.png`), GIF (`.gif`), WebP (`.webp`), SVG (`.svg`)
- **Audio** - `.mp3`, `.wav`, `.opus`, `.aac`, `.flac`, `.pcm`, `.ogg`, `.webm`. Audio files are stored and can be browsed, but they are never split into chunks, indexed for search or attached to a model.

A file with no extension at all (for example `LICENSE`) is accepted as plain text when the upload reports no file type for it. The folder upload in the data lake wizard only sends files whose type can be indexed, so it skips audio files.

Legacy `.doc`, `.rtf` and `.ipynb` files are not in the supported list, so an upload with one of those extensions is refused.

### Import from a URL

You can import a web page or PDF from a URL. A URL that yields no readable text is refused with the error "No readable text could be extracted from that URL" rather than saved as an empty file. Google Drive and Google Docs links (file, document, spreadsheet, presentation, form and folder links) are not accepted through URL import.

### Filename extension rules

When you upload, a file's type is determined by its filename extension, not by the type your browser or upload client reports. An unrecognized extension is refused even when the upload claims a supported type, and a date-style filename like `Meeting notes 2026.09.07` is read as having the unrecognized extension `07` - rename the file, or remove the trailing date, before uploading.

## Smart Document Processing

### Chunk Policy (passage size)

The passage target - how large each chunk is, in tokens - is a configurable lever, not a fixed
constant:

- **Resolved at the file owner's altitude** - the effective target is the `Default Chunk Size`
  setting resolved for the file's owner: the platform default (512 tokens unless an administrator
  changes it), or an override an administrator sets for that owner. The target is always
  capped to the embedding model's context window, so a value larger than the model can embed is
  reduced automatically rather than failing vectorization.
- **A data lake is a constraint, not an override** - chunks are shared by every consumer of a file,
  so a lake never changes a file's chunk size by itself. A lake may declare a _required_ passage
  target; a file whose chunks do not meet it (including a file in two lakes whose requirements
  disagree) is recorded on the file as a chunk-policy conflict (stored in the file's
  `chunkPolicyConflict` field; the app does not show it as a label) instead of being silently
  re-chunked. Re-chunking to a lake's target
  happens only when you run **Converge to policy**, described next.

### Converging a lake to its chunk policy

A lake that declares a **required passage target** can be repaired toward it. If you can manage the lake, set one with **Required passage size** in the lake's **Settings**; it takes a whole number of tokens from 64 to 1500. Leaving it blank means the lake inherits the platform default, which is the state in which it is only ever measured, never repaired. Saving a value does not re-chunk anything on its own.

Once a target is set, **Converge to policy (N)** appears under **More** on the lake in the manager panel when the lake has files that measurably do not satisfy it. It re-chunks up to N of those files at the lake's target (a wave of 25 by default) - safe to repeat until the count reaches zero.

Convergence is **owner-triggered and system-performed**: someone who can manage the lake starts it, and the platform performs the re-chunking. It runs only when you start it from the lake.

What it deliberately refuses to do:

- **A lake with no declared policy is never repaired.** Its health is measured and reported like any
  other lake, but nothing is re-chunked until an owner adopts an explicit passage target - so
  changing a default does not make convergence re-embed a lake that declared nothing.
- **A file that another lake requires a different passage target for is excluded**, and counted in
  the plan. When every remaining off-policy file is excluded this way, the lake shows an "N blocked by
  another lake" chip instead of the action. Chunks are shared by
  every consumer of a file, so repairing it for one lake would break it for the other, and the two
  lakes would take turns rewriting it forever. Align the two lakes' required targets, or remove the
  file from one of them.
- **A file nothing has measured is left alone.** "We could not tell" is reported as its own count,
  never treated as either healthy or broken.
- **A file that is already being indexed, or whose processing failed outright, is skipped** - the
  first because its current pass would be discarded, the second because re-running it would only
  repeat the same failure. Both are counted in the plan.
- **A file already built at the target that still exceeds the passage-size budget is skipped**, since
  re-chunking it at the same target would produce the same chunks. It is counted in the plan.

:::note Convergence ran but nothing changed
Check these in order. The plan the server returns counts each case; the lake panel and the toast show the ones named below.

- **The lake has no declared passage target.** The action does not appear in this case; set a
  required target on the lake first. (If it is somehow run, the toast says the lake has no chunk
  policy of its own.)
- **Every file is already conformant.** The toast says "Every measurable file already satisfies this
  lake's chunk policy." This is the steady state.
- **The files are excluded**, as cross-lake conflicts, unmeasured, already indexing, previously
  failed, or built at the target but still over the passage-size budget. Each has its own count in
  the plan. Cross-lake conflicts show as the "blocked by another lake" chip, and the toast says
  "Nothing could be converged" with the count.
- **Background lake work is paused.** An administrator can pause convergence platform-wide or for a
  single lake. Starting a run while it is already paused changes nothing at all - it is refused
  before any file is touched, and the toast says "Background lake work is paused, so nothing was
  started." If the pause lands on a wave that is _already_ running, the files it had reached have
  their old passages removed and are not rebuilt when the queued work is picked up: they are marked
  as having no searchable passages, counted in lake health as not fully vectorized with no reachable
  content, and withheld from search results. Search says these files "do NOT return on their own"
  and points to **Rebuild passages**, which offers them once the pause is lifted. On a lake with a
  declared target, **Converge to policy** also counts such a file as needing a rewrite and lists it
  first.

  **A file being rebuilt right now is a different state, and reads differently.** From the moment a
  rebuild is requested until it lands, the file is reported as _re-indexing_: withheld from search
  with the note that it returns on its own, counted in lake health as not-yet-measured rather than
  failing, and skipped by convergence as already indexing. That is deliberately not the same report
  as the paused state above. If a rebuild is somehow never carried out (the request was recorded but
  the work never ran), the file keeps reporting as re-indexing rather than vanishing, and **Rebuild
  passages** offers it again once the request is two hours old. Until then the lake panel shows it
  in an "N rebuilding" chip beside "to rebuild" and "failed".

  **Rebuild passages is refused while the pause is on, and says so.** The rebuild door deletes and
  re-embeds a whole wave, so it is gated the same way convergence is: starting it while background
  lake work is paused changes nothing at all - no passages are removed and nothing is queued - and the
  toast says "Background lake work is paused, so nothing was rebuilt" as a warning rather than
  reporting success. The "to rebuild" count beside the button therefore stays where it was. The
  remedy is the same: an administrator turns convergence back on, then run it again.

  **A rebuild restores searchability, not conformance.** "Rebuild passages" rebuilds at the owner's
  default passage size rather than the lake's declared target, because it has to work on any lake -
  including one with no policy at all - and because a file can belong to several lakes that want
  different sizes. So on a lake that _does_ declare a target, repaired files come back searchable
  but may be off-policy, and health can show them failing the passage-size rule. Run **Converge to
  policy** once afterwards to bring them onto the lake's target.
:::

Before it rewrites a large share of a lake, convergence **asks**. Rewriting this much of a lake at
once usually means the declared target itself is wrong, so a dialog shows the share ("N% of this
lake is off-policy - re-chunk now?") and the run does not proceed until you choose **Re-chunk
anyway**. The guard applies once the lake has at least 10 gradable files and the share is above a
threshold, 25% by default, that administrators can tune with **Data Lakes: Convergence bulk-change
confirmation threshold (%)**.

:::warning A converging file is not searchable until it finishes
Re-chunking replaces a file's passages, and the replacements carry no vectors until re-indexing
completes. The previous passages are deleted first, so there is nothing to fall back on in between.
Retrieval does not hide this: while any in-scope file is still being indexed, the result is explicitly
flagged as partial rather than quietly answering from the rest of the lake. Searches - the knowledge
tools and the semantic-search API - name the affected files; grounded chat turns report how many were
withheld. This starts when the rebuild is requested, not when the new passages are written. The files
return on their own once indexing completes - re-run the search then. Prefer to converge a lake outside the hours
people are querying it.
:::

:::note A large repair is paced on purpose
Rebuilding or converging a lake re-embeds every file it touches. Both run against a platform-wide
throughput cap on ingest embedding - a limit on embedding calls per minute and on tokens per minute -
so a big repair drains steadily instead of arriving all at once. Searches are deliberately outside
that cap: query-side embedding does not pass through it, so querying a lake never waits behind a
repair.

What you may see while a large repair runs: files finishing in waves rather than all together. When
a throughput window is full, the work waits briefly and is then redelivered after a short delay, so
it retries automatically. If indexing stops entirely and files report that a throughput limit is 0
("is 0 (stopped)"), that is a deliberate platform-admin setting rather than a fault; ask an
administrator, since nothing you can change from the lake will restart it.
:::

### Lake Health (retrievability)

A data lake reports **how much of its content can actually be found**, not just how much was
uploaded. Every processing counter can read "complete" while a large share of a lake is unreachable -
so health is _computed_ from four checkable rules, and shown on the lake in the manager panel:

- **One headline metric: reachable content.** The share of the lake's stored text that a search can
  actually deliver to the model. This is the number to watch - it accounts for content that was
  stored but is clipped at serve time or was never embedded.
- **A badge** whose label leads with that share ("Reachable 97%") and whose color reads healthy,
  degraded or unhealthy. Below 50% reachable is unhealthy; below 95%, any failing file-level rule
  (rules 1 to 3 below), or any file that failed processing, is degraded; a failing rule 4 is
  unhealthy. A lake that is not live shows
  that status instead, since chats and search skip it.
- **A drill-down** (hover the badge) naming which files are affected and why.

The four rules, per file:

1. **No oversized chunk** - no chunk is larger than the policy passage size (measured in
   characters). The drill-down calls this "Oversized chunk".
2. **Chunk count fits the chunked text** - a document split into too few chunks for its size (in the
   extreme, a whole document in one oversized chunk) is flagged, because most of it can never rank in
   search. This rule is measured against the text that was actually chunked, so in practice it moves
   together with rule 1 (an under-chunked file is an oversized-chunk file); it is reported separately
   so the drill-down still names the shape explicitly.
3. **Fully vectorized** - every chunk carries a vector; a chunk with no vector is invisible to
   semantic search even though it was "processed".
4. **Serve cap meets policy** - the retrieval serve limit is at least the policy passage size, so an
   in-policy chunk is never clipped before the model sees it.

Health is **advisory** - it never blocks a search. A degraded lake still answers queries.

:::note Not yet measured
A lake with nothing measured yet, no failing rule and no failed file shows **"Health: not measured"** until the
one-time character-length backfill has run for its content - the reachable-content figure needs a
per-chunk character measurement that older content predates. This is not the same as unhealthy: it
means the measurement, not the content, is missing. If a lake has failing file-level rules or failed
files but no share yet, the badge reads **"Health: needs attention"** instead (or **"Serve cap below
policy"** when rule 4 fails). New and re-ingested content is measured
automatically. If a lake stays unmeasured, reprocess its files (or ask an administrator to run the
backfill) to populate it.

A **partially** measured lake is usually just work in progress: the hover text says "Measured over N
of M files". Every file whose passages are being rebuilt is in M without contributing a percentage,
because its old passages are gone and its new ones are not written yet. That gap should shrink on its
own as the rebuilds land. If it does not - a file sits reported as re-indexing for hours - the
rebuild was requested but never carried out; **Rebuild passages** offers those files again once the
request is two hours old, and running it re-drives them.
:::

### The admission contract (enforcement)

Health describes a lake that already has its content. The **admission contract** applies the lake's
required passage size one step earlier - when a file is about to _join_ a lake. If the file's
chunks cannot meet the passage size that lake requires, the content would sit in the lake
permanently unfindable, so the contract can refuse the membership instead of accepting it.

It is **off by default**. Out of the box the contract only reports: a file that fails it still joins
the lake exactly as before, and the mismatch is recorded as a chunk-policy conflict. An administrator
turns enforcement on with **Data Lakes: Enforce the admission contract**, which can be set for the
whole platform, one organization, one owner, or a single lake - so one lake can enforce while the
rest stay in reporting mode.

One exception to that per-lake independence: a single action that adds a file to _several_ lakes at
once is refused as a whole if **any** of those lakes is enforcing and would reject it. The file joins
none of them, so a retry after fixing the passage sizes leaves nothing half-applied. The error names
only the enforcing lakes that caused the refusal.

Turning it on is not instantaneous. The settings cache is per-instance, so the change applies at once
on the instance that served it and within about five minutes everywhere else. An upload that still
succeeds immediately after you enable enforcement is a stale cache, not a broken setting.

Two limits are deliberate:

- **Admission only, never eviction.** Enforcement refuses _new_ members. Files already in a lake keep
  their membership and are never removed by it.
- **It never blocks a search.** Lake health stays advisory; a degraded lake still answers queries.

When enforcement is on and a file is refused, the error names the lake, the passage size it requires,
and the size the content actually chunks at.

:::tip Refused when adding files to a lake?
The message means the lake's **required passage size** and the size the file's content chunks at do
not agree - not that anything is broken. A file that is not chunked yet is predicted from its owner's
**Default Chunk Size**. Either change the lake's required passage size to match how the content is
chunked, or change the owner's default chunk size and re-index the files. Once the two agree, the add
succeeds. An administrator can also switch that lake back to reporting mode by turning off **Data
Lakes: Enforce the admission contract** for it.
:::

## Data lake access and membership view

If you can manage a data lake, its **More** menu in the manager panel has an **Access** item that
opens an **Access and members** dialog answering the two questions a lake owner is asked first:

- Who can see this lake?
  - **Members and grants** - every explicit grant on the lake (owner / curator / reader, to a user
    or an organization), who granted it and when, and its expiry. A grant past its expiry is shown
    as **expired**, resolved live at the moment you open the view - never as if it were still live.
  - **Access channels** - the gate-based ways in that are not explicit grants: a required tag, a
    required entitlement, an organization (shown with the number of its members that can actually
    reach the lake), or public. These are resolved live on every request, so they are shown as
    channels rather than as member rows.
- Who has actually read it?
  - **Access history** - who has read the lake, how many times, how many of their searches of it
    came back empty ("Empty searches"), when they last read it, and through which surfaces,
    aggregated from the access-audit trail. Read this as a **lower bound**: an entry exists only for
    a surface that emits access events, most audit writes are best-effort, and events age out on
    their own retention window. An empty history means "No reads recorded", not "nobody read this
    lake". "Empty searches" is recorded only by lake-scoped chat sessions, so a 0 there is not proof
    that every search found something. Under a reader's name, **Platform admin access** counts the
    subset of their recorded reads and empty searches that a platform admin could make only through
    the admin bypass, not as a member of this lake; an admin's ordinary member access is not
    included. The CSV export carries the
    same count (as `adminBypassReadCount`) and the same history window.

    On the instrumented lake-backed article and file read paths, an admin's ordinary-member
    access must be resolved completely before content is returned. If bypass is needed, the
    audit write must also succeed. A failed access lookup or required audit write returns an
    error, instead of serving content with a missing or guessed bypass record. Older unmarked events do not prove that no
    bypass occurred.

  - **Candidate-cap pressure** - how many chat turns that searched this lake ran against a
    truncated candidate list, because more documents matched than the forced-retrieval candidate
    cap considers. Shown as a pair ("Search limit reached on N of M turns"), since only some
    retrieval surfaces report it at all: "not reported for this window" means nothing measured it,
    not that every turn saw the whole library. It counts turns, not reads, so an empty search counts
    too. The cap applies to a turn's entire candidate list, across every source that turn could
    read, so read this as turns that searched this lake and hit the cap - not as this lake causing
    it. The view shows a short count first; **Details** opens the full explanation. A similar line
    reports how often an older version of a document was held back from ranking.

Use **Export CSV** for a downloadable artifact suitable for a compliance review; it contains a
metadata block and five labeled sections (members and grants, access channels, candidate-cap
pressure, supersession pressure and access history), plus a note when the history was truncated.

### Transferring a data lake to someone else

The Access view is where you hand a lake on. **Transfer ownership**, next to _Members and grants_,
appears only if you are a platform admin, or you belong to the organization that owns the lake and are
either the lake's owner or an admin of that organization. Being able to _manage_ a lake (a curator,
for instance) is not enough to give it away.

What happens when you transfer:

- **You send an offer, not a handover.** Choosing a person and selecting **Send offer** invites them
  to take the lake. They must accept within 7 days. Until then you stay the owner, the dialog shows
  "Waiting on ... to accept", and you can use **Cancel offer** to withdraw it. A lake can have one
  open offer at a time.
- Once they accept, they become the owner, and the lake's owner grant moves to them.
- **You stay on as a curator.** You keep managing the lake - adding files, editing settings,
  reprocessing - but you can no longer transfer it unless you are an admin of its organization or a
  platform admin, and only the owner can widen its visibility to **Organization** or **Public**.
- The lake's creator never changes. Ownership rides on the grant, so the audit trail of who
  originally created the lake stays intact.
- **If the lake is gated** on an access tag or a required entitlement, the dialog says so. A new
  owner reads everything in the lake whether or not they satisfy that gate - ownership overrides
  it - and the picker deliberately lists every eligible member rather than only gate-holders, since
  someone taking the lake on does not need pre-existing access. Transferring a gated lake is allowed,
  but it is a deliberate handover of gated content, which is why it is spelled out before you
  send the offer. (Publishing a gated lake, by contrast, is refused: **Public** is unavailable in the
  lake's visibility settings while it has an access tag or entitlement.)

Who you can choose is resolved by the server from the membership of the organization that owns the
lake - the billing owner, appointed admins, and everyone on the member list - minus the current
owner. An organization admin acting only in that capacity cannot name **themselves**. Unless you are
a platform admin, you must also still belong to that organization yourself: the transfer check looks
at your current membership (an admin of the organization counts as a member), not only at your grant
on the lake.

**When someone leaves an organization.** When a member leaves an organization or is removed from it,
their own grants on that organization's lakes (owner, curator or reader) expire. A lake they created
that nobody else owns passes to the organization's billing owner. Their grants on lakes of other
organizations are not changed.

**A personal lake has no transfer.** With no organization behind it there is no member list to choose
from, so its owner does not get the **Transfer ownership** button. Move the lake into an
organization first: switch to your team account from the profile menu at the bottom of the side
navigation, then open
the lake's **Settings > Visibility** and choose **Organization**. After that the transfer picker
lists your teammates.

### Troubleshooting the access view

- **"You must be able to manage this data lake to view its access."** The view is manager-only
  (owner, curator, org admin, or platform admin). Someone who can only read the lake will see this
  message - it is not an error.
- **A channel shows no holder count.** Only the organization channel carries a member count. Tag and
  entitlement channels deliberately show none: counting their holders would mean scanning every user
  in the install, which this feature is designed to avoid. A missing count means "not counted", not
  "zero".
- **"Showing the most recent reads only".** The history read is capped. When you see
  this banner, the on-screen list is the most recent window, not the whole trail. The CSV export
  carries that **same** window, so it is not a way around the cap; the banner and the export both
  state the instant the window starts.
- **Access history is empty after someone read the lake.** A read appears here only if it went
  through a retrieval surface that emits access events, and the audit write is deliberately
  best-effort - it never fails a user's request, so a transient write failure drops the row rather
  than the answer. Entries also age out on the audit retention window. The empty state says "No
  reads recorded" rather than claiming nobody read this lake, for exactly these reasons.
- **An organization's member count here is lower than on the organization page.** This count is the
  billing owner plus the roster members whose permissions include read or write - the members the
  read gate would actually admit. A roster member with share-only permissions cannot read the lake, so
  they are excluded here on purpose - an over-stated count would be the more dangerous error.
- **There is no Transfer ownership button.** It is gated more tightly than the rest of the view: only
  a platform admin, or the lake's owner or an admin of the owning organization who still belongs to
  it, sees it. A curator can read the whole access view without being able to hand the lake on. The
  owner of a personal lake (one with no organization) does not see it either; see above.
- **The transfer picker is empty.** On an organization lake it means the organization has no other
  eligible member yet ("No other member of ... can receive this lake yet") - add them to the
  organization, then transfer. If the member list simply failed to load, it says "Couldn't load the
  member list" instead - an error is never presented as "nobody is eligible". A platform admin
  opening a personal lake is told to move it into an organization first.
- **A teammate is missing from the transfer picker.** The picker excludes the current owner (handing a
  lake to whoever already owns it does nothing) and, if you are acting purely as an organization
  admin, yourself. It also drops anyone whose user account no longer resolves. Note that this list is
  deliberately **wider** than the organization channel's member count above it: a new owner does not
  need pre-existing read access, since owning the lake grants it.
- **A reader you expected is missing from Members.** Tag and entitlement access is not stored as
  grants, so it appears under Access channels instead, as do the lake's organization and public
  visibility. If an administrator has turned off **Data Lakes: Enforce read-time grant resolution**
  (it is on by default), reader and organization grants are recorded but do not open the lake, and
  the view says so.

---

## Related Features

- [Notebooks](./notebooks.md) - Use knowledge in conversations
- [Projects](./projects.md) - Organize files by project
- [Mementos](./mementos.md) - AI memory system
- [Quest Master](./quest-master.md) - Leverage documents in tasks
