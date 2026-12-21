import { parseBrandingColor } from '@bike4mind/common';
import {
  EMBED_PAGE_CONTEXT_MAX_CHARS,
  EMBED_PAGE_CONTEXT_MESSAGE_TYPE,
  EMBED_PAGE_CONTEXT_TITLE_MAX,
  EMBED_PAGE_CONTEXT_URL_MAX,
  EMBED_SESSION_REFRESH_MESSAGE_TYPE,
  EMBED_SESSION_MESSAGE_TYPE,
  EMBED_SESSION_TOKEN_MAX,
  EMBED_SIGN_IN_MESSAGE_TYPE,
} from '@client/app/utils/embedSnippet';
import { EMBED_SSE_PARSER_SRC } from './embedSseParser';

/**
 * The self-contained HTML document served by pages/api/embed/serve.ts and framed
 * by customer sites. Vanilla JS only (no React, no build step), same posture as
 * pages/api/publish/widget.ts: DOM text via textContent, never innerHTML on
 * untrusted content (user input and LLM output are both untrusted here).
 *
 * FOOTGUN: never write a literal closing script tag inside the template strings
 * below - it would terminate the inline <script> early. Config crosses the
 * boundary only through serializeConfigForScript, which escapes `<`.
 */

/** Baked-in boot config for the widget page. The embed key is a publishable-class
 *  credential already present in the customer's page source (iframe src / script
 *  data-attr), so embedding it here leaks nothing new. */
export interface EmbedWidgetConfig {
  embedKey: string;
  agentId?: string;
  /** Header title; travels inside the JSON blob and is rendered via textContent. */
  displayName?: string;
  /** Relative so the calls stay same-origin behind CloudFront. */
  sessionPath?: string;
  chatPath?: string;
  historyPath?: string;
  /** The key is signed-in only (identifiedOnly): the box asks the reader to sign in until the host hands over a session. */
  signInRequired?: boolean;
  poweredByLabel?: string;
  /** Validated https logo URL; rides the JSON blob, rendered via DOM img.src. */
  logoUrl?: string;
  /**
   * Validated hex color (parseBrandingColor). Never serialized into the config
   * JSON - it is emitted as a server-rendered style block only, so the runtime
   * script has no color-shaped injection surface.
   */
  primaryColor?: string;
  /** The key's filtered allowedOrigins; only these may post page context into the frame. */
  allowedOrigins?: string[];
}

/**
 * JSON-serialize config for embedding inside a <script> block. Escaping `<`
 * neutralizes script-terminator and comment-open breakouts; U+2028/U+2029 are
 * legal JSON but illegal in a JS string literal context, so escape them too.
 */
export function serializeConfigForScript(config: EmbedWidgetConfig): string {
  return JSON.stringify(config)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

const DEFAULT_SESSION_PATH = '/api/embed/session';
const DEFAULT_HISTORY_PATH = '/api/embed/history';
const DEFAULT_CHAT_PATH = '/api/embed/chat';

/** Client-side history bounds: the chat route caps request bodies at 1mb
 *  (express.json), so trim resent history well under it and cap turn count. */
const WIDGET_CSS = `
  html, body { height: 100%; margin: 0; }
  body {
    font-family: system-ui, -apple-system, sans-serif;
    display: flex; flex-direction: column;
    background: #fff; color: #1a1a1a;
    font-size: 14px;
  }
  #b4m-header {
    padding: 10px 14px; font-weight: 600; border-bottom: 1px solid #e5e5e5;
    flex: 0 0 auto;
  }
  #b4m-transcript {
    flex: 1 1 auto; overflow-y: auto; padding: 12px 14px;
    display: flex; flex-direction: column; gap: 8px;
  }
  .b4m-msg { max-width: 85%; padding: 8px 12px; border-radius: 12px; white-space: pre-wrap; word-break: break-word; }
  .b4m-msg-user { align-self: flex-end; background: var(--b4m-primary, #2b6cb0); color: #fff; border-bottom-right-radius: 4px; }
  .b4m-msg-assistant { align-self: flex-start; background: #f1f1f1; border-bottom-left-radius: 4px; }
  .b4m-msg a { color: inherit; text-decoration: underline; }
  .b4m-msg ul { margin: 4px 0; padding-left: 18px; }
  .b4m-msg-error { align-self: flex-start; background: #fdecea; color: #922; }
  .b4m-note { align-self: flex-start; color: #888; font-size: 12px; }
  .b4m-gate { margin: auto; display: flex; flex-direction: column; align-items: center; gap: 10px; padding: 16px; text-align: center; color: #333; font-size: 14px; }
  #b4m-sign-in {
    border: 0; border-radius: 8px; padding: 8px 18px;
    background: var(--b4m-primary, #2b6cb0); color: #fff; font: inherit; cursor: pointer;
  }
  #b4m-composer { display: flex; gap: 8px; padding: 10px 14px; border-top: 1px solid #e5e5e5; flex: 0 0 auto; }
  #b4m-input {
    flex: 1 1 auto; resize: none; padding: 8px 10px; border: 1px solid #ccc; border-radius: 8px;
    font: inherit; min-height: 20px; max-height: 96px;
  }
  #b4m-send {
    flex: 0 0 auto; border: 0; border-radius: 8px; padding: 8px 14px;
    background: var(--b4m-primary, #2b6cb0); color: #fff; font: inherit; cursor: pointer;
  }
  #b4m-logo { max-height: 20px; width: auto; vertical-align: middle; margin-right: 8px; }
  #b4m-send:disabled { opacity: 0.5; cursor: default; }
  #b4m-footer { text-align: center; color: #999; font-size: 11px; padding: 4px 0 8px; flex: 0 0 auto; }
`;

/** Exported so the runtime test can eval the exact IIFE the page ships (not a
 *  copy) in jsdom against a stubbed fetch. */
export const EMBED_WIDGET_JS = `(function () {
  'use strict';
  ${EMBED_SSE_PARSER_SRC}

  var cfg = window.__B4M_EMBED__ || {};
  var history = [];
  var sessionToken = null;
  // Set once the host hands over an identified session: from then on this page never mints an
  // anonymous (owner-paid) one; an expired session is replaced by asking the host for a new one.
  var hostOrigin = null;
  var sessionWaiters = [];
  // ms the widget waits for the host to answer a session-refresh request.
  var HOST_SESSION_WAIT_MS = 10000;
  // ms before a host session's expiry at which the widget asks for the next one.
  var REFRESH_BEFORE_MS = 30000;
  var refreshTimer = null;
  // Early refresh only once the reader chats on this page, so idle tabs do not mint sessions forever.
  var chatted = false;
  var historyLoaded = false;
  var gateNote = null;
  var busy = false;
  var pageContext = null;

  var HISTORY_MAX_TURNS = 40;
  var HISTORY_MAX_BYTES = 900000;

  var headerEl = document.getElementById('b4m-header');
  var transcriptEl = document.getElementById('b4m-transcript');
  var inputEl = document.getElementById('b4m-input');
  var sendEl = document.getElementById('b4m-send');
  var footerEl = document.getElementById('b4m-footer');

  var title = typeof cfg.displayName === 'string' && cfg.displayName ? cfg.displayName : 'Chat';
  // Logo via DOM property assignment (never innerHTML); the https prefix guard
  // mirrors the server-side sanitizer, and the page CSP img-src is the network
  // boundary. A broken image removes itself rather than showing a broken glyph.
  if (typeof cfg.logoUrl === 'string' && cfg.logoUrl.indexOf('https://') === 0) {
    var logoEl = document.createElement('img');
    logoEl.id = 'b4m-logo';
    logoEl.src = cfg.logoUrl;
    logoEl.alt = title;
    logoEl.onerror = function () {
      if (logoEl.parentNode) logoEl.parentNode.removeChild(logoEl);
    };
    headerEl.appendChild(logoEl);
  }
  var titleEl = document.createElement('span');
  titleEl.textContent = title;
  headerEl.appendChild(titleEl);
  if (typeof cfg.poweredByLabel === 'string' && cfg.poweredByLabel) {
    footerEl.textContent = cfg.poweredByLabel;
  }

  function addBubble(cls, text) {
    var node = document.createElement('div');
    node.className = 'b4m-msg ' + cls;
    node.textContent = text;
    transcriptEl.appendChild(node);
    scrollToBottom();
    return node;
  }

  function addNote(text) {
    var node = document.createElement('div');
    node.className = 'b4m-note';
    node.textContent = text;
    transcriptEl.appendChild(node);
    scrollToBottom();
  }

  function safeHref(href) {
    try {
      var url = new URL(href);
      return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
    } catch (e) {
      return null;
    }
  }

  // Light markdown built as DOM nodes only (never innerHTML): [label](url), bare http(s) URLs,
  // **bold**. A link that is not http(s) stays plain text.
  function appendInline(parent, text) {
    // URLs may hold one level of balanced brackets, as in .../wiki/A_(b).
    var re = /\\[([^\\]\\n]+)\\]\\(((?:[^()\\s]|\\([^()\\s]*\\))+)\\)|(https?:\\/\\/(?:[^\\s<>()]|\\([^\\s<>()]*\\))+)|\\*\\*([^*\\n]+)\\*\\*/g;
    var last = 0;
    var m;
    while ((m = re.exec(text))) {
      var raw = m[0];
      var tail = '';
      if (m[3] !== undefined) {
        tail = (/[.,;:!?]+$/.exec(raw) || [''])[0];
        raw = raw.slice(0, raw.length - tail.length);
      }
      if (m.index > last) parent.appendChild(document.createTextNode(text.slice(last, m.index)));
      if (m[4] !== undefined) {
        var strong = document.createElement('strong');
        strong.textContent = m[4];
        parent.appendChild(strong);
      } else {
        var href = safeHref(m[2] !== undefined ? m[2] : raw);
        if (href) {
          var a = document.createElement('a');
          a.href = href;
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
          a.textContent = m[1] !== undefined ? m[1] : raw;
          parent.appendChild(a);
        } else {
          parent.appendChild(document.createTextNode(raw));
        }
      }
      if (tail) parent.appendChild(document.createTextNode(tail));
      last = re.lastIndex;
    }
    if (last < text.length) parent.appendChild(document.createTextNode(text.slice(last)));
  }

  // An assistant reply with links, bold and "- " / "* " bullets; user and error bubbles stay plain text.
  function renderRich(node, text) {
    node.textContent = '';
    var list = null;
    var lines = text.split('\\n');
    lines.forEach(function (line, i) {
      var bullet = /^\\s*[-*]\\s+/.exec(line);
      if (bullet) {
        if (!list) {
          list = document.createElement('ul');
          node.appendChild(list);
        }
        var item = document.createElement('li');
        appendInline(item, line.slice(bullet[0].length));
        list.appendChild(item);
        return;
      }
      list = null;
      appendInline(node, line);
      if (i < lines.length - 1 && !/^\\s*[-*]\\s+/.test(lines[i + 1])) node.appendChild(document.createTextNode('\\n'));
    });
  }

  function scrollToBottom() {
    transcriptEl.scrollTop = transcriptEl.scrollHeight;
  }

  function setBusy(b) {
    busy = b;
    inputEl.disabled = b || !!gateNote;
    sendEl.disabled = b || !!gateNote;
    if (!b && !gateNote) inputEl.focus();
  }

  // No usable session (a signed-in only key, or the host's session ended): say so with a Sign in
  // button, and keep the composer off until the host hands over a session.
  function setSignInGate(on, text) {
    if (on && !gateNote) {
      gateNote = document.createElement('div');
      gateNote.className = 'b4m-gate';
      gateNote.appendChild(document.createElement('div'));
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.id = 'b4m-sign-in';
      btn.textContent = 'Sign in';
      btn.addEventListener('click', requestSignIn);
      gateNote.appendChild(btn);
      transcriptEl.appendChild(gateNote);
    }
    if (on) {
      gateNote.firstChild.textContent = text || 'Sign in to chat.';
      scrollToBottom();
    } else if (gateNote) {
      gateNote.parentNode.removeChild(gateNote);
      gateNote = null;
    }
    setBusy(busy);
  }

  // The host's exact origin is unknown until it sends something; a postMessage whose targetOrigin
  // does not match the parent is dropped by the browser, and this one carries nothing secret.
  function requestSignIn() {
    if (window.parent === window) return;
    var targets = hostOrigin ? [hostOrigin] : Array.isArray(cfg.allowedOrigins) ? cfg.allowedOrigins : [];
    targets.forEach(function (o) {
      window.parent.postMessage({ type: '${EMBED_SIGN_IN_MESSAGE_TYPE}' }, o);
    });
  }

  function mintSession() {
    return fetch(cfg.sessionPath, {
      method: 'POST',
      headers: { 'X-API-Key': cfg.embedKey },
      credentials: 'omit'
    }).then(function (res) {
      if (!res.ok) {
        return res.json().catch(function () { return {}; }).then(function (b) {
          var err = new Error('mint failed');
          err.status = res.status;
          err.code = b && b.error;
          throw err;
        });
      }
      return res.json();
    }).then(function (data) {
      sessionToken = data.session_token;
    });
  }

  function waitForHostSession() {
    return new Promise(function (resolve) {
      var timer = setTimeout(function () { done(false); }, HOST_SESSION_WAIT_MS);
      function done(ok) {
        clearTimeout(timer);
        var i = sessionWaiters.indexOf(done);
        if (i !== -1) sessionWaiters.splice(i, 1);
        resolve(ok);
      }
      sessionWaiters.push(done);
    });
  }

  function askHostForSession() {
    window.parent.postMessage({ type: '${EMBED_SESSION_REFRESH_MESSAGE_TYPE}' }, hostOrigin);
  }

  // The session token is a JWT; its exp is read (not trusted) only to time the early refresh.
  function tokenExpMs(t) {
    try {
      var p = t.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
      while (p.length % 4) p += '=';
      var exp = JSON.parse(atob(p)).exp;
      return typeof exp === 'number' ? exp * 1000 : 0;
    } catch (e) {
      return 0;
    }
  }

  function scheduleRefresh() {
    clearTimeout(refreshTimer);
    refreshTimer = null;
    if (!hostOrigin || !sessionToken || !chatted) return;
    var ms = tokenExpMs(sessionToken) - Date.now() - REFRESH_BEFORE_MS;
    if (ms > 0) refreshTimer = setTimeout(askHostForSession, ms);
  }

  // A signed-in reader's saved conversation, shown once per page when the box is still empty.
  function loadHistory() {
    historyLoaded = true;
    fetch(cfg.historyPath, {
      headers: { 'Authorization': 'Bearer ' + sessionToken },
      credentials: 'omit'
    }).then(function (res) {
      return res.ok ? res.json() : null;
    }).then(function (data) {
      if (!data || !Array.isArray(data.messages) || history.length) return;
      data.messages.forEach(function (m) {
        if (!m || (m.role !== 'user' && m.role !== 'assistant') || typeof m.content !== 'string') return;
        history.push({ role: m.role, content: m.content });
        var node = addBubble(m.role === 'user' ? 'b4m-msg-user' : 'b4m-msg-assistant', m.content);
        if (m.role === 'assistant') renderRich(node, m.content);
      });
    }).catch(function () {});
  }

  function ensureSession() {
    if (sessionToken) return Promise.resolve();
    if (!hostOrigin) return mintSession();
    // Wait first: a host may answer synchronously.
    var wait = waitForHostSession();
    askHostForSession();
    return wait.then(function (ok) {
      if (ok) return;
      var err = new Error('session expired');
      err.code = 'session_expired';
      throw err;
    });
  }

  // UTF-8 byte length, NOT String#length (UTF-16 code units): a CJK-heavy
  // conversation is ~3 bytes/char, so a code-unit cap of 900k would let ~2.6MB
  // of real bytes through and trip the route's 1mb express.json limit (413).
  function byteLen(str) {
    return new TextEncoder().encode(str).length;
  }

  // The server resends nothing (stateless), so the full history goes up each
  // turn; keep it bounded under the route's 1mb body cap with headroom.
  function trimHistory() {
    // The page context rides the same body, so it comes out of the history budget.
    var maxBytes = HISTORY_MAX_BYTES - (pageContext ? byteLen(JSON.stringify(pageContext)) : 0);
    while (history.length > HISTORY_MAX_TURNS) history.shift();
    while (history.length > 1 && byteLen(JSON.stringify(history)) > maxBytes) history.shift();
    // A single turn that alone exceeds the cap can't be trimmed away by
    // shifting; hard-truncate its content (by bytes) so the request still fits
    // rather than failing as a generic 413.
    if (history.length === 1 && byteLen(JSON.stringify(history)) > maxBytes) {
      var only = history[0];
      var enc = new TextEncoder();
      var dec = new TextDecoder();
      // Leave headroom for the JSON envelope around the content string.
      var budget = maxBytes - 200;
      var bytes = enc.encode(only.content).slice(0, budget);
      // stream:false drops a trailing partial multibyte char instead of U+FFFD.
      only.content = dec.decode(bytes);
    }
    if (history.length && history[0].role === 'assistant') history.shift();
  }

  function errorTextFor(status) {
    if (status === 403) return 'This chat is not available here.';
    if (status === 422) return 'The assistant is temporarily unavailable.';
    if (status === 429) return 'Too many messages right now - please wait a moment and try again.';
    return 'Could not send your message. Please try again.';
  }

  function streamChat(retried) {
    return ensureSession().then(function () {
      var body = { messages: history };
      if (cfg.agentId) body.agentId = cfg.agentId;
      if (pageContext) body.pageContext = pageContext;
      return fetch(cfg.chatPath, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + sessionToken
        },
        credentials: 'omit',
        body: JSON.stringify(body)
      });
    }).then(function (res) {
      if (res.status === 401 && !retried) {
        // Session tokens are short-lived; expiry is always a pre-stream 401.
        sessionToken = null;
        return streamChat(true);
      }
      if (!res.ok) {
        // The chat route also answers sign_in_required (a raw key, or an anonymous session minted
        // before the key became signed-in only), so read the code here too, not only on the mint.
        return res.json().catch(function () { return {}; }).then(function (b) {
          if (b && b.error === 'sign_in_required') {
            sessionToken = null;
            setSignInGate(true);
            return;
          }
          // Only a signed-in reader pays from their own balance; a guest never learns the owner ran out.
          if (b && b.error === 'insufficient_credits' && hostOrigin) {
            addBubble('b4m-msg-error', 'You are out of Bike4Mind credits. Add credits in Bike4Mind to keep chatting.');
            return;
          }
          addBubble('b4m-msg-error', errorTextFor(res.status));
        });
      }
      var contentType = res.headers.get('content-type') || '';
      if (contentType.indexOf('text/event-stream') === -1 || !res.body) {
        addBubble('b4m-msg-error', errorTextFor(0));
        return;
      }
      return readStream(res);
    }).catch(function (err) {
      var code = err && err.code;
      if (code === 'sign_in_required' || code === 'session_expired') {
        if (code === 'session_expired') {
          // The host did not renew: maybe the reader signed out on a shared computer. Take their
          // conversation off the screen; it comes back from saved history with their next session.
          history.length = 0;
          transcriptEl.textContent = '';
          gateNote = null;
          historyLoaded = false;
        }
        setSignInGate(true, code === 'session_expired' ? 'Your session ended. Sign in again to keep chatting.' : null);
        return;
      }
      addBubble('b4m-msg-error', errorTextFor(err && err.status ? err.status : 0));
    });
  }

  function readStream(res) {
    var reader = res.body.getReader();
    var decoder = new TextDecoder();
    var bubble = null;
    var acc = '';
    var finished = false;

    function finalize(interrupted) {
      if (finished) return;
      finished = true;
      if (acc) {
        history.push({ role: 'assistant', content: acc });
        if (interrupted) addNote('Connection interrupted - the reply may be incomplete.');
      } else if (interrupted) {
        addBubble('b4m-msg-error', 'Connection interrupted. Please try again.');
      }
    }

    var parser = createSseParser({
      onContent: function (delta) {
        if (!delta) return;
        if (!bubble) bubble = addBubble('b4m-msg-assistant', '');
        acc += delta;
        renderRich(bubble, acc);
        scrollToBottom();
      },
      onError: function () {
        finished = true;
        if (acc) history.push({ role: 'assistant', content: acc });
        addBubble('b4m-msg-error', 'The assistant hit an error. Please try again.');
      },
      onDone: function () {
        finalize(false);
      }
    });

    function pump() {
      return reader.read().then(function (step) {
        if (step.done) {
          parser.flush();
          finalize(!parser.isDone());
          return;
        }
        parser.push(decoder.decode(step.value, { stream: true }));
        if (parser.isDone()) {
          // Frames after done/error are ignored by the parser; drain quietly.
          return reader.cancel().catch(function () {});
        }
        return pump();
      }).catch(function () {
        finalize(true);
      });
    }
    return pump();
  }

  function send() {
    if (busy) return;
    var text = inputEl.value.replace(/\\s+$/, '');
    if (!text.trim()) return;
    inputEl.value = '';
    history.push({ role: 'user', content: text });
    trimHistory();
    addBubble('b4m-msg-user', text);
    setBusy(true);
    chatted = true;
    streamChat(false).then(function () {
      setBusy(false);
      scheduleRefresh();
    });
  }

  sendEl.addEventListener('click', send);
  inputEl.addEventListener('keydown', function (e) {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      send();
    }
  });
  inputEl.focus();

  // Page context from the host (see the loader in pages/api/embed/widget.ts).
  // Only the direct parent on an allow-listed origin is heard; anything else is
  // dropped silently. The chat route re-checks the URL against the same origins.
  window.addEventListener('message', function (e) {
    if (window.parent === window || e.source !== window.parent) return;
    if (!Array.isArray(cfg.allowedOrigins) || cfg.allowedOrigins.indexOf(e.origin) === -1) return;
    var d = e.data;
    if (!d || typeof d !== 'object') return;
    if (d.type === '${EMBED_SESSION_MESSAGE_TYPE}') {
      if (d.token === null) {
        // Back to anonymous (e.g. the host signed the reader out): drop their session and transcript.
        if (!hostOrigin) return;
        hostOrigin = null;
        sessionToken = null;
        clearTimeout(refreshTimer);
        chatted = false;
        historyLoaded = false;
        history.length = 0;
        transcriptEl.textContent = '';
        gateNote = null;
        if (cfg.signInRequired) setSignInGate(true);
        return;
      }
      if (typeof d.token !== 'string' || !d.token || d.token.length > ${EMBED_SESSION_TOKEN_MAX}) return;
      hostOrigin = e.origin;
      sessionToken = d.token;
      setSignInGate(false);
      sessionWaiters.slice().forEach(function (done) { done(true); });
      scheduleRefresh();
      if (!historyLoaded && !history.length) loadHistory();
      return;
    }
    if (d.type !== '${EMBED_PAGE_CONTEXT_MESSAGE_TYPE}') return;
    var c = d.context;
    if (!c || typeof c !== 'object' || typeof c.url !== 'string' || !c.url) return;
    if (c.title != null && typeof c.title !== 'string') return;
    if (c.text != null && typeof c.text !== 'string') return;
    pageContext = { url: c.url.slice(0, ${EMBED_PAGE_CONTEXT_URL_MAX}) };
    if (c.title) pageContext.title = c.title.slice(0, ${EMBED_PAGE_CONTEXT_TITLE_MAX});
    if (c.text) pageContext.text = c.text.slice(0, ${EMBED_PAGE_CONTEXT_MAX_CHARS});
  });

  if (cfg.signInRequired) setSignInGate(true);
})();`;

export function renderEmbedWidgetHtml(config: EmbedWidgetConfig): string {
  const resolved: EmbedWidgetConfig = {
    sessionPath: DEFAULT_SESSION_PATH,
    chatPath: DEFAULT_CHAT_PATH,
    historyPath: DEFAULT_HISTORY_PATH,
    ...config,
  };
  // The color never enters the config JSON: it is re-validated here (stored
  // values may predate write validation) and emitted only as a style block,
  // where the strict hex character class is what makes CSS breakout impossible.
  const { primaryColor, ...bootConfig } = resolved;
  const colorOverride = parseBrandingColor(primaryColor);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>Chat</title>
<style>${WIDGET_CSS}</style>
${colorOverride ? `<style>:root{--b4m-primary:${colorOverride}}</style>` : ''}
</head>
<body>
<div id="b4m-header"></div>
<div id="b4m-transcript" role="log" aria-live="polite" aria-label="Conversation"></div>
<div id="b4m-composer">
<textarea id="b4m-input" rows="1" aria-label="Type a message" placeholder="Type a message"></textarea>
<button id="b4m-send" type="button">Send</button>
</div>
<div id="b4m-footer"></div>
<script>window.__B4M_EMBED__ = ${serializeConfigForScript(bootConfig)};</script>
<script>${EMBED_WIDGET_JS}</script>
</body>
</html>
`;
}
