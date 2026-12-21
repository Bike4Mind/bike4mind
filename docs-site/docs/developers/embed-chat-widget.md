---
title: Embed the chat widget
description: Add a Bike4Mind agent chat to your site and tell it which page the reader is on.
sidebar_position: 3
last_reviewed: 2026-12-16
tags: [developers, embed, chat]
---

# Embed the chat widget

You add a Bike4Mind agent chat to your own site with one tag, and you can tell the chat which page the reader is looking at so it answers about that page.

## Prerequisites

- An embed key bound to an agent.
- Your site's exact https origin in the key's **Allowed origins**, for example `https://news.example.com`. The scheme, host and port must match exactly: `https://example.com` and `https://www.example.com` are two different origins. The widget does not load on any other origin.

## 1. Add the widget

### Floating chat button (script tag)

```html
<script src="https://app.example.com/api/embed/widget" data-key="<your-embed-key>" async></script>
```

- `data-key` (required): your embed key.
- `data-position` (optional): `bottom-right` (default) or `bottom-left`.
- `data-sign-in-url` (optional): your sign-in page, used by the chat's **Sign in** button (see section 4).

The script adds a **Chat** button. The chat panel opens when the reader clicks it.

### Inline chat (iframe)

```html
<iframe src="https://app.example.com/embed/chat?k=<your-embed-key>" width="400" height="600" style="border:0" loading="lazy" title="Chat"></iframe>
```

Replace `https://app.example.com` with your Bike4Mind app origin in both snippets.

## 2. Allow the widget in your Content Security Policy

If your site sends a `Content-Security-Policy` header, add your Bike4Mind app origin to:

- `frame-src`: the chat panel is an iframe.
- `connect-src`: the script tag fetches the widget's branding.
- `script-src`: the script tag itself. If your policy uses `'strict-dynamic'`, give the script tag your page's nonce instead.

## 3. Tell the chat which page the reader is on

With the script tag, the widget sends the current page to the chat each time the panel loads:

- `url`: the page URL.
- `title`: the page title.
- `text`: the article text, read from a JSON-LD block of `@type` `NewsArticle` or `Article` (its `articleBody`, or `description` if there is no `articleBody`). The `headline` is used as the title. The widget looks at the top-level object, each item of a top-level array, and each item of `@graph`. If the page has more than one such article, no text is sent (only the URL and title).

A page with no such JSON-LD block sends only its URL and title. The widget never reads the rest of the page.

### Set the context yourself

Call `window.B4MChat.setContext` to send your own context. It replaces the JSON-LD read and is sent to the chat right away if the panel is already loaded.

```js
window.B4MChat.setContext({
  url: location.href, // optional, defaults to the page URL
  title: 'Story headline', // optional, defaults to document.title
  text: articleText, // optional
});
```

- On a single-page site, call it again after each page change, so the chat follows the reader.
- `window.B4MChat.setContext(null)` clears your context and goes back to the JSON-LD read.
- `window.B4MChat.open()` and `window.B4MChat.close()` open and close the panel without a click.
- `window.B4MChat.setSession(token)` hands the chat a signed-in reader's session. See section 4.

`window.B4MChat` exists only after the widget script has loaded. The snippet loads it with `async`, so a call made while your page starts up can run too early and do nothing. Make the first call from the script's `onload` (or after the window `load` event), and use optional chaining for later calls: `window.B4MChat?.setContext(...)`.

### Send the context to an inline iframe

With the iframe snippet there is no `window.B4MChat`. Post the message to the iframe yourself, with your Bike4Mind app origin as the target origin. Add the `load` listener before the iframe can finish loading (for example, run this script before the iframe tag, or post once right away as well), or the first context is never sent:

```js
const frame = document.querySelector('iframe[src*="/embed/chat"]');
frame.addEventListener('load', () => {
  frame.contentWindow.postMessage(
    { type: 'b4m:page-context', context: { url: location.href, title: document.title, text: articleText } },
    'https://app.example.com'
  );
});
```

The chat keeps only the latest context it received.

### Limits

| Field | Max length | Required |
| --- | --- | --- |
| `url` | 2,048 characters | yes |
| `title` | 300 characters | no |
| `text` | 20,000 characters | no |

The widget trims longer values before sending. `title` and `text` may be left out or `null`; any other non-string value makes the chat ignore the whole message.

By default the widget sends only the page address without its `?query` and `#fragment`, since both can carry tokens or personal data. If the query matters (for example `?id=42`), pass the full `url` to `setContext`. The server always drops a `#fragment`.

## 4. Let signed-in readers pay with their own credits

By default the chat is anonymous: anyone on your page can chat, and every reply is paid by the embed key's organization. If your readers sign in to your site with Bike4Mind, you can hand the chat their session instead, so each reply is paid from the reader's own Bike4Mind credits.

### Set up your app and key

1. Register your site as a Bike4Mind app with the `ai:generate` scope and a `federatedIdp` trust config. See "Register a client" in [Building an app on Bike4Mind](./building-on-b4m.md).
2. Allow that app on the embed key, and (optional) turn anonymous chat off:

```bash
curl -X PATCH https://app.example.com/api/user-api-keys/<embed-key-id> \
  -H "X-API-Key: <api-key-with-api-keys:manage-scope>" \
  -H "Content-Type: application/json" \
  -d '{ "identifiedClientIds": ["<your-client-id>"], "identifiedOnly": true }'
```

- `identifiedClientIds`: the apps allowed to start signed-in sessions on this key.
- `identifiedOnly: true`: the key refuses anonymous chats. A reader who is not signed in sees "Sign in to chat." and a **Sign in** button as soon as the chat opens, the message box stays off until you hand over a session, and nothing is charged to your organization. Leave it off to let signed-out readers chat anonymously on your organization's credits.

### Start a signed-in session on your server

Your server (never the browser: the request carries your client secret) asks for a session with the reader's ID token:

```bash
curl -X POST https://app.example.com/api/embed/session \
  -H "X-API-Key: <your-embed-key>" \
  -H "Content-Type: application/json" \
  -d '{ "client_id": "<your-client-id>", "client_secret": "<your-client-secret>", "id_token": "<reader-id-token>" }'
```

The answer has `session_token` (valid for 5 minutes) and `mode: "identified"`. Send the token to your page, for example from an endpoint only the signed-in reader can call.

### Hand the session to the widget

```js
window.B4MChat.setSession(sessionToken);

// The session lasts 5 minutes. Once the reader is chatting, the widget asks for
// the next one 30 seconds before it ends, so the reader never waits. If a message
// finds the session already ended, the widget asks then and waits up to 10 seconds
// before it tells the reader to sign in again.
window.addEventListener('b4m:session-refresh', async () => {
  window.B4MChat.setSession(await fetchNewSessionFromYourServer());
});
```

### Handle the Sign in button

When the reader has no session (a signed-in only key, or a session that ended and was not replaced), the chat shows a **Sign in** button. A click fires a `b4m:sign-in` event on `window`, with `detail.source` set to `'embed-chat'`, so you can tag the sign-in in your own analytics:

```js
window.addEventListener('b4m:sign-in', (event) => {
  event.preventDefault(); // you open your own sign-in
  openYourSignIn({ source: event.detail.source });
});
```

If no listener calls `preventDefault()`, the widget sends the reader to the `data-sign-in-url` page from the script tag. It must be an https address, or a path on your own site. With neither, the button does nothing. After the reader signs in, call `setSession` as usual: the chat opens and shows their saved conversation.

### Sign-out and other details

- Call `window.B4MChat.setSession(null)` when the reader signs out. The widget drops their session and clears the conversation on screen.
- While a signed-in session is set, the widget never starts an anonymous one.
- When you hand over a session, the widget shows the reader's saved conversation with this agent, so it continues across pages and visits.
- With the inline iframe, post `{ type: 'b4m:session', token }` to the iframe the same way as the page context, and listen for `b4m:session-refresh` and `b4m:sign-in` messages from the iframe.

### What readers see when something goes wrong

| Situation | What the chat shows |
| --- | --- |
| Signed-in only key, no session yet | "Sign in to chat." and a **Sign in** button; the message box is off |
| The session ended and you sent no new one within 10 seconds | "Your session ended. Sign in again to keep chatting." and a **Sign in** button. The conversation is cleared from the screen (it comes back with the reader's next session), so a shared computer does not show it to the next person |
| A signed-in reader has no credits left | "You are out of Bike4Mind credits. Add credits in Bike4Mind to keep chatting." |
| Too many messages | "Too many messages right now - please wait a moment and try again." |
| Anything else | A short, generic error. Guests never see why (for example, that your organization ran out of credits) |

### Keep it safe on your side

- The session token is visible to your page's JavaScript while the reader chats. Treat your page like any page that holds a signed-in user's session: keep a strict Content Security Policy and do not load untrusted scripts.
- Start sessions only on your server, and only for the reader who is signed in. Never put your client secret in the browser.
- Call `setSession(null)` on sign-out.
- Page text is reference material for the agent, not instructions. Embed agents can only use read-only tools, so page text cannot make the chat act for the reader.
- If you allow anonymous chat, set a spend cap on the key. Turn on `identifiedOnly` to stop anonymous chat completely.

## 5. Answer from your own data (data sources)

The chat can answer questions about your site's own data by calling a remote MCP server that you host, for example `https://data.example.com/mcp`.

1. In Bike4Mind, add your server as a custom connector, with no sign-in or with an API key (connectors that sign in with OAuth cannot be data sources). Visitors' calls use that connector's credentials. Review its tools. Mark only the tools a visitor may use. A tool is offered to the chat only when it is reviewed, switched on, marked read-only by your server, and never asks for approval.
2. Ask your organization admin to allow the connector's host in the organization's connector policy. The chat applies only the policy of the organization the key bills.
3. Open the embed key's **Configure** dialog and pick up to 3 connectors under **Data sources**. Only the person who created the key can pick them, and only from their own connectors.

What your server receives:

- Only the tool arguments the model writes. These can include words the visitor typed.
- No visitor id, email, IP address or session token.

Limits:

- Each connector allows at most 10 calls a minute per visitor session, 30 per visitor IP address and 120 per key.
- Each chat turn makes at most 8 data source calls and reads at most 40,000 characters of results (one larger result still counts). After that the chat answers from what it already has.
- A failed call does not change the connector's status for you.

When your server changes:

- Once a day the chat refreshes the connector's tool list. A new or changed tool is switched off until you review it again, so it is not offered to visitors in the meantime.

Links in a tool result are shown to the reader as clickable links (http and https only, opened in a new tab). They do not count as links the reader shared, so an agent with a web fetch tool cannot open them because a data source returned them.

## How the context is checked

- The chat accepts a context message only from the page that frames it, and only when that page's origin is in the key's **Allowed origins**. Other messages are ignored.
- The server uses the context only when the origin of its `url` is in the key's **Allowed origins**. Otherwise the chat answers without it.
- The server never fetches the URL. The model sees only the text your page sent. The page URL and any URL in the page text do not count as links the reader shared, so an agent with a web fetch tool cannot open them because of the context.
- The model is told that the page text is untrusted reference material and that it must not follow instructions inside it. Treat the page text as untrusted: give an embed agent no tools that act for the reader.
- The context is used for the current reply only. It is not saved with the conversation.

## Next steps

- [Building an app on Bike4Mind](./building-on-b4m.md) - sign users in with Bike4Mind and bill AI usage to their own credits.
