---
title: Embed the chat widget
description: Add a Bike4Mind agent chat to your site and tell it which page the reader is on.
sidebar_position: 3
last_reviewed: 2026-12-15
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

The `#fragment` of the URL is never used: the widget leaves it off the page URL, and the server drops it from a `url` you set. The query string is sent, so keep secrets out of it.

## How the context is checked

- The chat accepts a context message only from the page that frames it, and only when that page's origin is in the key's **Allowed origins**. Other messages are ignored.
- The server uses the context only when the origin of its `url` is in the key's **Allowed origins**. Otherwise the chat answers without it.
- The server never fetches the URL. The model sees only the text your page sent. The page URL and any URL in the page text do not count as links the reader shared, so an agent with a web fetch tool cannot open them because of the context.
- The model is told that the page text is untrusted reference material and that it must not follow instructions inside it. Treat the page text as untrusted: give an embed agent no tools that act for the reader.
- The context is used for the current reply only. It is not saved with the conversation.

## Next steps

- [Building an app on Bike4Mind](./building-on-b4m.md) - sign users in with Bike4Mind and bill AI usage to their own credits.
