---
title: Publish & Share - Cookbook
description: Practical recipes for publish and share, from one-click social posts to scripted bundle hosting
sidebar_position: 23
last_reviewed: 2026-12-16
tags: [publish, share, cookbook, recipes, examples, api]
---

# Publish & Share - Cookbook

Practical, copy-paste recipes for [Publish & Share](./publish-and-share.md). Start with the UI recipes; the API recipes at the end are for power users and automation.

---

## In-app recipes

### 1. Share a great answer to LinkedIn

You asked Bike4Mind something and the reply is gold. Share it:

1. Under the reply, select **Publish & Share**.
2. Choose **Anyone with the link**, then select **Create share link**.
3. The dialog shows a `.../p/r/{id}` link. Click **LinkedIn** (or **Bluesky** / **Twitter / X**).
4. The viewer page renders your reply as formatted markdown.

> The page is a **snapshot** - editing the original session later won't change what you shared.

### 2. Hand a reply to another AI tool

Want to continue a thought in Claude, ChatGPT, or Gemini? In the Share dialog, click **Copy Markdown** - the full reply lands on your clipboard as markdown, ready to paste into any other tool.

### 3. Publish a visual artifact (HTML / SVG) as a real web page

1. On an `html` or `svg` artifact card in a chat, select **Share**. Or open the **Artifacts** library and choose **Publish...** from the artifact's actions menu.
2. Choose who can see it, then select **Create share link**.
3. You get a hosted page at `.../p/u/{you}/{slug}`. An **Anyone with the link** page with no passphrase or email-domain gate opens for anyone.

Great for: one-page reports, landing snippets, dashboards built in pure HTML/CSS, diagrams, generated SVG art.

:::tip Interactive React apps
React artifacts also publish as interactive pages on an isolated origin. For an app split across React files, emit the entry and all imported siblings in the same reply, then open **Share** on the entry card or its side panel. The files publish together as one page. Use static imports and supported packages; see [multi-file React publishing](./publish-and-share.md#publish-a-multi-file-react-app).
:::

### 4. Share a file

Files publish through the API only: `POST /api/publish/fabfile` with `{"fabFileId":"<id>"}` returns a `/p/f/{id}` viewer path. A file that is not a text type and has no extracted text answers `415`; a text file with no readable content answers `422`.

### 5. Choose the right audience

When publishing, pick the visibility that fits:

| You want...                           | Use                                      |
| ------------------------------------- | ---------------------------------------- |
| A link for the open internet / social | **public** (**Anyone with the link**)    |
| Something only your company sees      | **organization** (**Team**)              |
| Something only a project team sees    | **project** (API only: publish with `tier` set to `project`) |
| A private draft only you can open     | **private** (the default for your user space, except on the v1 publish route, which defaults to public) |

Change your mind later from the **Live** filter on the **Artifacts** page - bump a private draft to public when it's ready, or pull a public page back to private.

### 6. Update or take something down

From the **Live** filter on the **Artifacts** page you can change visibility, or select **Delete** to unpublish. To change the title or description, use the `PATCH` call in recipe 10. Deleting stops the page from serving (an ungated public page can keep serving from the edge cache until the purge completes) and frees the slug to reuse.

---

## API & automation recipes

All endpoints take `x-api-key: $YOUR_KEY` (or a bearer token). Examples use `BASE=https://app.bike4mind.com` - swap for your env.

### 7. Publish a reply via API

```bash
curl -s -H "x-api-key: $KEY" -H "Content-Type: application/json" \
  -X POST "$BASE/api/publish/reply" \
  -d '{"sessionId":"<sessionId>","messageId":"<questId>"}'
# -> { "publicId": "...", "url": "/p/r/...", "visibility": "private", ... }
```

Re-running with the same `{sessionId, messageId}` is idempotent - you get the same `publicId` back, not a duplicate.

### 8. Publish an HTML bundle via the 3-step flow

The app's **Share** button uses this same flow. Host any folder of static files (one `index.html` at the root, plus assets):

```bash
KEY=$YOUR_API_KEY              # add the artifacts:publish scope to this key
BASE=https://app.bike4mind.com
USER_ID='<your-user-id>'     # GET /api/v1/me (the key needs the me:read scope)
SLUG=my-dashboard

# Step 1 - request a presigned upload for each file
UP=$(curl -s -H "x-api-key: $KEY" -H "Content-Type: application/json" \
  -X POST "$BASE/api/publish/artifact/upload-url" \
  -d "{\"tier\":\"user\",\"scopeId\":\"$USER_ID\",\"slug\":\"$SLUG\",\"title\":\"My Dashboard\",
       \"visibility\":\"public\",
       \"files\":[{\"path\":\"index.html\",\"size\":$(wc -c < index.html),\"mimeType\":\"text/html\"}]}")

DRAFT=$(echo "$UP" | jq -r .draftId)
PUTURL=$(echo "$UP" | jq -r '.uploadUrls[0].url')

# Step 2 - upload the bytes straight to storage (presigned PUT)
curl -s -X PUT -H "Content-Type: text/html" --data-binary @index.html "$PUTURL"

# Step 3 - validate + publish
curl -s -H "x-api-key: $KEY" -H "Content-Type: application/json" \
  -X POST "$BASE/api/publish/artifact/finalize" \
  -d "{\"draftId\":\"$DRAFT\"}"
# -> { "url": "/p/u/<USER_ID>/my-dashboard", ... }
```

Each file's `size` must equal the number of bytes you upload, and the `PUT` must use the same `Content-Type` as that file's `mimeType`. Upload URLs expire after 10 minutes. If an entry in `uploadUrls` has a `headers` object, send those headers with the `PUT` too. To publish a stored artifact by id instead, see recipe 11.

Multi-file bundles: list every file in `files[]` (at most 50 files, 10 MB each, 50 MB total), then `PUT` each returned `uploadUrls[i].url`. Reference assets with **relative** paths in your HTML (`assets/app.css`, `logo.png`).

### 9. Understand validation failures

`finalize` returns `422` with a structured `violations[]` if the bundle is unsafe:

```json
{
  "error": "Validation failed",
  "violations": [
    { "type": "forbidden_iframe", "message": "Iframes are not permitted (found ...)", "file": "index.html" },
    { "type": "csp_violation", "message": "Disallowed script source: https://cdn.example.com/x.js. Allowed: ..." }
  ]
}
```

Common causes: an `iframe`, a non-allowlisted external `script`/`stylesheet` host, `eval`/`new Function`/`document.write` in an inline script, or a relative asset not present in the bundle. A bundle without exactly one root `index.html` is refused earlier, by `upload-url`, with `400`.

### 10. List, change visibility, and unpublish

```bash
# The first 200 you can see (page with limit and skip)
curl -s -H "x-api-key: $KEY" "$BASE/api/publish/artifacts" | jq '.artifacts[] | {publicId, slug, tier, scopeId, visibility}'

# Make one public
curl -s -H "x-api-key: $KEY" -H "Content-Type: application/json" \
  -X PATCH "$BASE/api/publish/artifacts/<publicId>" -d '{"visibility":"public"}'

# Unpublish (soft-delete)
curl -s -H "x-api-key: $KEY" -X DELETE "$BASE/api/publish/artifacts/<publicId>"
```

### 11. Publish a stored artifact with the v1 API

Publish an artifact by its id, with a passphrase, in one request. The API key needs the `artifacts:publish` scope. Nothing is uploaded: the server reads the stored content.

```bash
KEY=$YOUR_API_KEY
BASE=https://app.bike4mind.com
ID='<artifactId>'

curl -s -H "x-api-key: $KEY" -H "Content-Type: application/json" \
  -X POST "$BASE/api/v1/artifacts/$ID/publish" \
  -d '{"slug":"signup-flow","visibility":"public","access_gate":{"kind":"passphrase","passphrase":"<passphrase>"}}'
# -> { "public_id": "...", "url": "https://app.bike4mind.com/p/u/<userId>/signup-flow",
#      "visibility": "public", "access_gate": { "kind": "passphrase" }, ... }
```

Send the returned `url` to your viewers and the passphrase through a separate channel. Leave the body empty (`-d '{}'`) to publish publicly under a generated slug with no gate. A gate needs `"visibility":"public"`.

### 12. Refresh or take down a v1 page

```bash
# The artifact changed: refresh the page. Address, visibility and gate stay as they are.
curl -s -H "x-api-key: $KEY" -X POST "$BASE/api/v1/artifacts/$ID/republish"

# Take the page down (204, no body). The artifact stays and can be published again.
curl -s -o /dev/null -w "%{http_code}\n" -H "x-api-key: $KEY" -X DELETE "$BASE/api/v1/artifacts/$ID/publish"
```

Handle these answers in a script:

| Status | What to do                                                                                                                  |
| ------ | --------------------------------------------------------------------------------------------------------------------------- |
| `403`  | The key lacks the `artifacts:publish` scope: add it to the key or create a new key with it (keys created earlier with **Full access** do not have it). The same status is returned when your organization does not allow public links. |
| `404`  | The artifact is not yours, or it has no page to refresh. Check the id.                                                      |
| `409`  | On publish, the artifact already has a page or the slug is taken: republish, or pick another slug. On republish, reload and retry. |
| `422`  | Read `violations` for what the page failed on, or fix the body (for example a gate without `visibility: "public"`).         |
| `202`  | A key minted with an exposure ceiling gets `status: "needs_confirmation"` for actions above its ceiling and for every unpublish. The owner approves it in a browser session. |
| `429`  | Wait for `Retry-After`. The daily publish allowance is 200 actions in a rolling 24 hours, or 20 in an account's first 7 days. |

After you unpublish, a page with a passphrase or domain gate returns `404` right away. A public page with no gate can keep serving the old content from the edge cache until the purge completes.

---

## Tips & gotchas

- **Slugs are scoped and overwrite in place (upload flow).** Re-publishing the same `{scope, slug}` through `upload-url` and `finalize` replaces the previous page content; the v1 publish route answers `409` instead. Use a fresh slug for a distinct page.
- **Public caching.** Anonymous views of a public page can be cached at the edge; non-public pages are `no-store`.
- **Tokens & safety.** Never put secrets in a published page: anyone with a public link can read it, and a private page is still stored as a static copy of its content.
- **Scripts in a bundle.** Your own inline JavaScript runs on the published page, with no `eval`, `new Function` or `document.write`, and with scripts and stylesheets limited to the allowlist (for example `fonts.googleapis.com` for stylesheets).
