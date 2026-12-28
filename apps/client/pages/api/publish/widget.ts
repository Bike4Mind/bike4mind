import type { NextApiRequest, NextApiResponse } from 'next';
import { ANNOTATION_ANCHOR_TEXT_MAX } from '@bike4mind/common';

/**
 * GET /api/publish/widget - the trusted wrapper-side script for published artifacts,
 * served as first-party JavaScript from the app origin so the wrapper CSP permits it.
 * It is the ONLY script the tightened Approach-B wrapper CSP admits (no 'unsafe-inline'
 * there), which is why both features below live in this one file. The serve handler
 * emits it on every non-embed wrapper.
 *
 * Six independent parts, in order:
 *  1. The PRINT binder - shows the wrapper's "Save as PDF" button and asks the artifact
 *     frame to print ITSELF (printing the wrapper captures only the frame's visible first
 *     screen). The in-frame half is packages/server-utils/src/services/publish/printBridge.ts. It runs for
 *     every wrapper, including artifacts with comments turned off.
 *  1b. The Page theme control - reveals the bar's System / Light / Dark menu once the frame
 *     reports prefers-color-scheme rules, remembers the pick in localStorage and sends it to the
 *     frame. The in-frame half is packages/server-utils/src/services/publish/themeBridge.ts.
 *  2. The signed-in-viewer gate drop - hides the sign-up gate in a frame marked
 *     `data-b4m-gate` and reveals the bar's "Try" link. The in-frame half is
 *     server/services/publish/signupGateBridge.ts.
 *  3. The view reports - a cacheable public page counts its own view through /api/publish/event
 *     (`data-b4m-report-view`), and a signed-in viewer is told to /api/publish/view for the
 *     Published gear (`data-b4m-count-view`). Each runs only when the serve route marked the tag.
 *  4. The artifact event bridge - forwards the artifact's save_image / search postMessages to
 *     /api/publish/event.
 *  5. The comment overlay, which early-returns unless the #b4m-annotate-root mount node
 *     is present - that node's absence is how an artifact opts out of comments.
 *
 * Self-contained vanilla JS (no framework), building its DOM with createElement/
 * textContent - NEVER innerHTML on user data, since comment bodies are untrusted user
 * input rendered on the app origin.
 *
 * It runs in the WRAPPER page on the app origin (see renderBundleWrapper in
 * serve/[...path].ts), never inside the sandboxed bundle iframe - which is what
 * makes the same-origin cookie exchange in `ensureToken` reachable at all.
 *
 * Config (publicId, commentPolicy) is read from the #b4m-annotate-root mount
 * node's data-* attributes; the widget talks to /api/publish/annotations/*.
 */

// Brand attribution for the widget footer, externalized for open-core: no brand
// fallback. Empty when APP_NAME is unset, in which case the footer shows only "Publish yours".
const WIDGET_POWERED_BY = process.env.APP_NAME ? `Powered by ${process.env.APP_NAME} — ` : '';

const WIDGET_JS = String.raw`(function () {
  'use strict';

  // ---- "Save as PDF" ----
  // Self-contained and FIRST, because the comment overlay below early-returns on an
  // artifact with comments disabled and printing must still work there.
  (function () {
    var frame = document.querySelector('iframe');
    if (!frame) return;
    function requestPrint() {
      // targetOrigin '*': in the srcdoc model the frame's origin is opaque, so no other
      // value is deliverable. Safe because the message carries no data - it is a bare
      // request - and the in-frame bridge validates the sender's source (and, on the
      // isolated cross-origin embed, its origin) before acting on it.
      try { frame.contentWindow.postMessage({ b4m: 'print' }, '*'); } catch (e) {}
    }
    var buttons = document.querySelectorAll('.b4m-bar-print,.b4m-print');
    for (var i = 0; i < buttons.length; i++) {
      buttons[i].addEventListener('click', requestPrint);
      buttons[i].hidden = false; // server ships it hidden so there is no dead button without JS
    }
    function isEditing(t) {
      return !!t && (t.isContentEditable === true || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName || ''));
    }
    // Claim the shortcut while focus is on the WRAPPER: the browser would otherwise print
    // this page, which paginates only the frame's visible first screen. Not while typing
    // (the comment box): on macOS Ctrl+P is cursor-up inside a text field.
    document.addEventListener('keydown', function (e) {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return;
      if (e.key !== 'p' && e.key !== 'P') return;
      if (isEditing(e.target)) return;
      e.preventDefault();
      requestPrint();
    });
  })();

  // ---- Page theme ----
  // Before the comment overlay for the same reason as printing. The menu stays hidden until the
  // frame's theme bridge reports light + dark rules, and the pick is (re)sent on every
  // 'theme-ready' so a reload or sub-page navigation inside the frame keeps it. Message contract
  // in packages/server-utils/src/services/publish/themeBridge.ts.
  (function () {
    var frame = document.querySelector('iframe');
    var wrap = document.querySelector('.b4m-theme');
    if (!frame || !wrap) return;
    var button = wrap.querySelector('.b4m-bar-theme');
    var menu = wrap.querySelector('.b4m-theme-menu');
    if (!button || !menu) return;
    var items = menu.querySelectorAll('[data-b4m-theme]');
    // Shared by every published page on this origin, so the pick follows the viewer across pages.
    var KEY = 'b4m-publish-theme';
    var FO = (function () { try { return frame.src ? new URL(frame.src).origin : '*'; } catch (e) { return '*'; } })();
    function stored() {
      try {
        var v = window.localStorage.getItem(KEY);
        return v === 'light' || v === 'dark' ? v : 'system';
      } catch (e) { return 'system'; }
    }
    var mode = stored();
    function paint() {
      button.setAttribute('data-b4m-theme-mode', mode);
      for (var i = 0; i < items.length; i++) {
        items[i].setAttribute('aria-checked', String(items[i].getAttribute('data-b4m-theme') === mode));
      }
    }
    function send() {
      // The message carries only the scheme name; the bridge validates the sender itself.
      try { frame.contentWindow.postMessage({ b4m: 'theme', scheme: mode }, FO); } catch (e) {}
    }
    function isOpen() { return !menu.hidden; }
    function focusItem(index) {
      var n = items.length;
      items[((index % n) + n) % n].focus();
    }
    function checkedIndex() {
      for (var i = 0; i < items.length; i++) if (items[i].getAttribute('data-b4m-theme') === mode) return i;
      return 0;
    }
    function open() {
      // The phones-only "More actions" menu is a CSS checkbox; close it so two menus never overlap.
      var more = document.getElementById('b4m-more');
      if (more) more.checked = false;
      menu.hidden = false;
      button.setAttribute('aria-expanded', 'true');
      focusItem(checkedIndex());
    }
    function close(refocus) {
      if (!isOpen()) return;
      menu.hidden = true;
      button.setAttribute('aria-expanded', 'false');
      if (refocus) button.focus();
    }
    function pick(next) {
      mode = next;
      try {
        if (mode === 'system') window.localStorage.removeItem(KEY);
        else window.localStorage.setItem(KEY, mode);
      } catch (e) {}
      paint();
      send();
    }
    button.addEventListener('click', function (e) {
      e.stopPropagation();
      if (isOpen()) close(false); else open();
    });
    for (var i = 0; i < items.length; i++) {
      items[i].addEventListener('click', function (e) {
        e.stopPropagation();
        pick(this.getAttribute('data-b4m-theme'));
        close(true);
      });
    }
    menu.addEventListener('keydown', function (e) {
      var at = Array.prototype.indexOf.call(items, document.activeElement);
      if (e.key === 'ArrowDown') { e.preventDefault(); focusItem(at + 1); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); focusItem(at - 1); }
      else if (e.key === 'Home') { e.preventDefault(); focusItem(0); }
      else if (e.key === 'End') { e.preventDefault(); focusItem(items.length - 1); }
      else if (e.key === 'Escape') { e.preventDefault(); close(true); }
      else if (e.key === 'Tab') { close(false); }
    });
    document.addEventListener('click', function (e) {
      if (!wrap.contains(e.target)) close(false);
    });
    // A click inside the artifact never reaches this document; it moves focus into the frame,
    // which blurs this window.
    window.addEventListener('blur', function () { close(false); });
    window.addEventListener('message', function (e) {
      if (e.source !== frame.contentWindow) return;
      if (FO !== '*' && e.origin !== FO) return;
      var d = e.data || {};
      if (d.b4m !== 'theme-ready' && d.b4m !== 'theme-state') return;
      if (d.adaptive === true) wrap.hidden = false;
      // Only a fresh frame document is sent the pick again; 'theme-state' is the bridge's reply.
      if (d.b4m === 'theme-ready') send();
    });
    paint();
    // The frame may have announced itself before this script loaded; its reply covers that.
    send();
  })();

  // The app's persisted, non-sensitive session flag - not a credential. Read once for the two
  // signed-in-viewer parts below. MUST STAY IN SYNC with ACCESS_TOKEN_STORAGE_KEY and partialize
  // in app/hooks/useAccessToken.ts. ITP can evict it while the cookie survives; both parts then
  // fall back to the anonymous behavior.
  var hasSession = false;
  try {
    var persisted = JSON.parse(window.localStorage.getItem('access-token-storage') || 'null');
    hasSession = !!(persisted && persisted.state && persisted.state.hasSession === true);
  } catch (e) {}

  // ---- signed-in viewer: drop the sign-up CTAs ----
  // The serve route cannot recognize a session on a plain navigation, so a signed-in viewer of
  // an open-public artifact gets the anonymous render. Read the app's persisted session flag
  // (not a credential, and no network call: an exchange on every public view would burn the
  // per-IP refresh rate limit) and, when set, reveal the bar's "Try" link and ask the frame's
  // gate bridge (server/services/publish/signupGateBridge.ts) to hide the gate. A stale flag
  // only hides a marketing card; an evicted one (WebKit ITP) leaves the anonymous page as-is.
  (function () {
    if (!hasSession) return;
    var ctas = document.querySelectorAll('.b4m-bar-cta[hidden]');
    for (var i = 0; i < ctas.length; i++) ctas[i].hidden = false;
    var frame = document.querySelector('iframe[data-b4m-gate]');
    if (!frame) return;
    var FO = (function () { try { return frame.src ? new URL(frame.src).origin : '*'; } catch (e) { return '*'; } })();
    function tell() { try { frame.contentWindow.postMessage({ b4m: 'member' }, FO); } catch (e) {} }
    // Either side may load first: tell now in case the bridge is already listening, and again
    // when it announces itself in case this ran before it existed.
    window.addEventListener('message', function (e) {
      if (e.source !== frame.contentWindow) return;
      if (FO !== '*' && e.origin !== FO) return;
      if ((e.data || {}).b4m === 'gate-ready') tell();
    });
    tell();
  })();

  // ---- credential ----
  // The viewer's session lives in an HttpOnly refresh cookie; the access token is memory-only
  // and nothing is readable from script storage (see app/hooks/useAccessToken.ts partialize).
  // So a token is OBTAINED, not read: POST /api/auth/refreshToken exchanges the cookie, exactly
  // as the app's own cold load (app/utils/sessionBootstrap.ts) and the gated-bundle loader shell
  // (server/services/publish/renderBundleLoaderShell.ts) do. MUST STAY IN SYNC with those two.
  //
  // Acquired LAZILY, unlike the loader shell's unconditional exchange. This widget loads on every
  // published-artifact view, and the overwhelming majority are anonymous readers of public
  // artifacts who need no credential at all - /api/auth/refreshToken is rate-limited per IP, so
  // an exchange on every view would let one widely-shared artifact behind a NAT exhaust the limit
  // and break real logins from that address. Instead the token is fetched only when something
  // actually needs it: a list request that came back gated, the panel being opened, or the
  // view report or an artifact event below on a browser that believes it is signed in.
  //
  // Above the comment overlay's early return because the view report needs it on artifacts
  // with comments turned off; sharing it keeps the two to ONE exchange per page.
  var origin = window.location.origin;
  var token = null;
  var tokenPromise = null;

  /** Single-flight cookie exchange. Caches the NEGATIVE result too, so an anonymous viewer
   *  makes exactly one attempt per page. The force flag re-arms it after a 401 (expired mid-session). */
  function ensureToken(force) {
    if (force) { token = null; tokenPromise = null; }
    if (token) return Promise.resolve(token);
    tokenPromise = tokenPromise || fetch(origin + '/api/auth/refreshToken', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: '{}'
    })
      .then(function (r) { return r.status === 200 ? r.json() : null; })
      .then(function (d) { token = (d && d.accessToken) || null; return token; })
      .catch(function () { token = null; return null; });
    return tokenPromise;
  }

  // ---- page view report ----
  // A CDN-cacheable public page is not counted by the serve route (a cached copy would count only
  // misses and could never leave out the owner), so it marks this tag and the page counts itself
  // through /api/publish/event. Once per load; the token is only for leaving out a signed-in owner,
  // so an anonymous reader still makes no exchange, and it is shared with the report below.
  (function () {
    if (!document.querySelector('script[data-b4m-report-view]')) return;
    (hasSession ? ensureToken(false) : Promise.resolve(null)).then(function (t) {
      var headers = { 'Content-Type': 'application/json' };
      if (t) headers['Authorization'] = 'Bearer ' + t;
      return fetch(origin + '/api/publish/event', {
        method: 'POST',
        keepalive: true,
        headers: headers,
        credentials: 'same-origin',
        body: JSON.stringify({ path: window.location.pathname, name: 'view' })
      });
    }).catch(function () {});
  })();

  // ---- Published-gear view report ----
  // A navigation to a published page carries no credential, so the serve route counts every
  // viewer of an open-public page or open share link as anonymous - and an anonymous view can
  // never pay the owner's Published gear (it could be the owner). The server marks this script
  // tag while that payout still waits on a first external view; a signed-in viewer is then
  // reported to /api/publish/view, which decides whether they count (not the owner, allowed to
  // see the page). Credentials ride along for a passphrase gate's proof cookie.
  //
  // Gated on hasSession so an anonymous reader still costs ZERO refresh-token exchanges; an
  // evicted flag only skips the report, which is best-effort.
  (function () {
    if (!document.querySelector('script[data-b4m-count-view]')) return;
    if (!hasSession) return;
    ensureToken(false).then(function (t) {
      if (!t) return;
      fetch(origin + '/api/publish/view', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + t },
        credentials: 'same-origin',
        body: JSON.stringify({ path: window.location.pathname })
      }).catch(function () {});
    });
  })();

  // ---- artifact events ----
  // The artifact may report two fixed events with
  //   window.parent.postMessage({ b4m: 'event', name: 'save_image' }, '*')
  //   window.parent.postMessage({ b4m: 'event', name: 'search', term: 'Oakland, CA' }, '*')
  // and this forwards them to /api/publish/event, which counts them as aggregate totals. The frame
  // runs untrusted author JS, so the payload is validated here and again on the server, and the
  // volume per page load is capped. The token lets the server leave the owner out; on a browser
  // without the session flag no exchange is ever started, so anonymous readers cost none.
  (function () {
    var frame = document.querySelector('iframe');
    if (!frame) return;
    var FO = (function () { try { return frame.src ? new URL(frame.src).origin : '*'; } catch (e) { return '*'; } })();
    var MAX_EVENTS = 20;
    var SEARCH_REPEAT_MS = 2000;
    var sent = 0;
    var lastTerm = null;
    var lastTermAt = 0;
    function normalizeTerm(raw) {
      if (typeof raw !== 'string') return null;
      var t = raw.replace(/\s+/g, ' ').trim().toLowerCase();
      if (!t || /[\u0000-\u001f\u007f-\u009f]/.test(t)) return null;
      t = Array.from(t).slice(0, 60).join('').trim();
      return t || null;
    }
    function send(body) {
      var pending = token || tokenPromise || hasSession ? ensureToken(false) : Promise.resolve(null);
      pending.then(function (t) {
        var headers = { 'Content-Type': 'application/json' };
        if (t) headers['Authorization'] = 'Bearer ' + t;
        return fetch(origin + '/api/publish/event', {
          method: 'POST',
          keepalive: true,
          headers: headers,
          credentials: 'same-origin',
          body: JSON.stringify(body)
        });
      }).catch(function () {});
    }
    window.addEventListener('message', function (e) {
      if (e.source !== frame.contentWindow) return;
      if (FO !== '*' && e.origin !== FO) return;
      var d = e.data;
      if (!d || typeof d !== 'object' || d.b4m !== 'event') return;
      if (sent >= MAX_EVENTS) return;
      var body = { path: window.location.pathname, name: d.name };
      if (d.name === 'search') {
        var term = normalizeTerm(d.term);
        if (!term) return;
        var now = Date.now();
        if (term === lastTerm && now - lastTermAt < SEARCH_REPEAT_MS) return;
        lastTerm = term;
        lastTermAt = now;
        body.term = term;
      } else if (d.name !== 'save_image') {
        return;
      }
      sent += 1;
      send(body);
    });
  })();

  var root = document.getElementById('b4m-annotate-root');
  if (!root) return;
  var publicId = root.getAttribute('data-public-id');
  if (!publicId) return;
  var policy = root.getAttribute('data-comment-policy') || 'none';
  var API = origin + '/api/publish/annotations/' + encodeURIComponent(publicId);

  // justPosted holds EVERY comment of ours the server list has not caught up to yet,
  // as [{id, at}] - a single slot would leave an earlier comment unprotected as soon
  // as a second one was posted, and the next stale poll would drop it. Entries expire
  // after PENDING_TTL_MS so a comment deleted before it ever appeared in the list
  // cannot be resurrected indefinitely. Must stay well above the poll cadence (60s
  // closed / 15s open) and the list's cache staleness, or a comment would be dropped
  // while it is still legitimately waiting to show up.
  var PENDING_TTL_MS = 300000;
  var state = { comments: [], mineIds: [], canComment: false, open: false, pinMode: false, pendingAnchor: null, draft: '', justPosted: [], justEdited: [], justDeleted: [] };

  /**
   * Latched once a request has 401ed with a FRESH token AND the gate-proof cookie attached -
   * i.e. nothing this page can hold will satisfy it (a passphrase gate the viewer has not
   * unlocked, a revoked session). Without this the retry ladder restarts on every poll, and
   * because a token IS held each cycle takes the force branch and mints a NEW one: one exchange
   * per poll, forever, which is precisely the rate-limit exhaustion the lazy design exists to
   * prevent. A page reload clears it, which is the right granularity - if the viewer unlocks the
   * gate in another tab, they reload to see comments anyway.
   *
   * NOTE it is a single page-lifetime latch shared by the list, can-comment and the POST, not
   * one per endpoint: a 401 no credential can fix on any of them stops the others retrying too.
   */
  var authCannotFix = false;

  function headers(json) {
    var h = {};
    if (json) h['Content-Type'] = 'application/json';
    if (token) h['Authorization'] = 'Bearer ' + token;
    return h;
  }

  /**
   * The lowest stage known to be NECESSARY on this artifact, learned once per page. Without it
   * the ladder is re-climbed on every request, and since stage 0 always sees a token held by
   * then, each cycle takes the force branch and mints a fresh one - the same runaway
   * authCannotFix exists to end, relocated out of the failure case and into the SUCCESS case.
   * The reachable configuration is a passphrase-gated artifact the viewer has already unlocked:
   * the proof is a cookie, so stages 0 and 1 both 401 and only stage 2 ever gets in.
   *
   * Only ever latches to 2, never 1. Stages 0 and 1 send byte-identical requests - headers()
   * reads the module-level token either way - so remembering 1 would save no traffic while
   * permanently skipping the only branch that re-exchanges a stale token, and a published
   * artifact page routinely outlives the 30-minute access-token TTL more than once.
   */
  var baseStage = 0;

  /**
   * Fetch, escalating only as far as a 401 forces. This is the single place a gated artifact is
   * discovered: the widget is never told the artifact's visibility, it learns from a 401 that
   * the request needed something it had not yet presented.
   *
   *   stage 0  Bearer only, credentials omitted
   *   stage 1  same, after obtaining/refreshing the token (a stale token is the usual 401)
   *   stage 2  plus credentials: 'same-origin', so a passphrase gate's per-artifact proof
   *            cookie can ride along (it is HttpOnly + SameSite=Lax + Path=/, and
   *            requestHasGateProof reads it straight off the request)
   *
   * Escalating rather than sending cookies from the start keeps the OPEN-public path - the
   * overwhelming majority of views, and the only one whose list is shared-cacheable
   * (s-maxage=5; gated lists are no-store) - byte-for-byte as it was: those requests never
   * 401, so they never leave stage 0 and stay cookie-free.
   *
   * Sending the cookie creates no auth-by-cookie path and no CSRF surface: optionalAuth
   * authenticates ONLY from X-API-Key or Authorization: Bearer, never from a cookie.
   *
   * A 401 that survives stage 2 latches authCannotFix, because at that point no credential this
   * page can produce will help and retrying is pure cost.
   *
   * The headers and credentials keys on init are OWNED by this function and overwritten - the
   * whole point is that the stage decides them. Pass anything else (method, body, cache) freely.
   */
  function authedFetch(url, init, stage) {
    var s = Math.max(stage || 0, baseStage);
    // Copy rather than mutate: opts IS init when init is truthy, so writing headers/credentials
    // onto it would scribble on the caller's object and on the retry's own input.
    var opts = init ? Object.assign({}, init) : {};
    opts.headers = headers(opts.method === 'POST' || opts.method === 'PATCH');
    opts.credentials = s >= 2 ? 'same-origin' : 'omit';
    return fetch(url, opts).then(function (r) {
      // A stage we had to climb to that WORKED is where every later request should start.
      if (r.ok && s >= 2) baseStage = 2;
      if (r.status !== 401 || authCannotFix) return r;
      if (s === 0) {
        // Force a re-exchange only when we HELD a token that went stale. Holding none means the
        // cached negative stands, so a signed-out viewer makes one attempt per page, not one per
        // poll.
        return ensureToken(!!token).then(function (t) {
          // Escalate to the cookie even with NO token: a passphrase proof needs no session
          // (checkAccessGate admits on passphraseVerified alone), so an anonymous viewer who
          // unlocked the gate must reach stage 2 as well.
          return authedFetch(url, init, t ? 1 : 2);
        });
      }
      if (s === 1) return authedFetch(url, init, 2);
      authCannotFix = true;
      return r;
    });
  }
  // Server clock minus client clock, learned from the initial list response's Date
  // header. Timestamps come from the server but were being compared against the
  // browser's clock, so a viewer whose clock ran behind saw every comment as "just
  // now". Only the FIRST load is sampled: it is sent no-store, so its Date header is
  // genuinely fresh, whereas a cached response's Date is older by its cache age.
  var serverSkewMs = 0;
  function noteServerClock(r) {
    try {
      var d = r.headers && r.headers.get && r.headers.get('date');
      if (!d) return;
      var t = new Date(d).getTime();
      if (!isNaN(t)) serverSkewMs = t - Date.now();
    } catch (e) { /* header unreadable - leave the skew at 0 */ }
  }
  function timeAgo(iso) {
    var s = Math.max(0, (Date.now() + serverSkewMs - new Date(iso).getTime()) / 1000);
    if (s < 60) return 'just now';
    if (s < 3600) return Math.floor(s / 60) + 'm ago';
    if (s < 86400) return Math.floor(s / 3600) + 'h ago';
    return Math.floor(s / 86400) + 'd ago';
  }

  // ---- styles (style-src allows 'unsafe-inline') ----
  var css = document.createElement('style');
  css.textContent = [
    // Cover all three widget roots, not just #b4m-ov: the panel and the hint toast are
    // appended to <body> (not inside #b4m-ov), so without this they inherit the host
    // page's default serif. Buttons masked the bug by defaulting to a UA sans-serif.
    '#b4m-ov,#b4m-ov *,#b4m-panel,#b4m-panel *,#b4m-hint{box-sizing:border-box;font-family:ui-sans-serif,system-ui,-apple-system,sans-serif}',
    // --b4m-chrome is the height of the wrapper's bottom livery bar (.b4m-bar), measured at
    // boot. That bar is fixed at z-index 2147483647 (the max), so we cannot stack above it -
    // the launcher and panel must sit clear of it instead. Must stay in sync with the bar in
    // renderBundleWrapper (pages/api/publish/serve/[...path].ts).
    '#b4m-ov{position:fixed;z-index:2147483000;bottom:calc(20px + var(--b4m-chrome,0px));right:20px}',
    '#b4m-launch{display:flex;align-items:center;gap:8px;background:#1a1a2e;color:#fff;border:0;border-radius:999px;padding:11px 16px;font-size:14px;font-weight:600;cursor:pointer;box-shadow:0 6px 24px rgba(0,0,0,.28)}',
    '#b4m-launch:hover{background:#2a2a44}',
    '#b4m-launch .dot{background:#8ab4ff;color:#0f0f1a;border-radius:999px;min-width:20px;height:20px;display:inline-flex;align-items:center;justify-content:center;font-size:12px;padding:0 5px}',
    '#b4m-panel{position:fixed;z-index:2147483000;bottom:calc(20px + var(--b4m-chrome,0px));right:20px;width:360px;max-width:calc(100vw - 32px);max-height:min(640px,calc(100vh - 40px - var(--b4m-chrome,0px) - var(--b4m-top,0px)));background:#fff;color:#1a1a2e;border-radius:14px;box-shadow:0 12px 48px rgba(0,0,0,.32);display:none;flex-direction:column;overflow:hidden}',
    '#b4m-panel.b4m-open{display:flex}',
    '#b4m-head{display:flex;align-items:center;justify-content:space-between;padding:13px 15px;border-bottom:1px solid #ececf3}',
    '#b4m-head b{font-size:15px}',
    '#b4m-close{background:0;border:0;font-size:20px;line-height:1;cursor:pointer;color:#8a8aa0;padding:0 4px}',
    '#b4m-list{flex:1;overflow-y:auto;padding:6px 0}',
    '.b4m-c{padding:10px 15px;border-bottom:1px solid #f4f4f8}',
    '.b4m-c .who{font-size:13px;font-weight:600}',
    '.b4m-c .when{font-size:11px;color:#9a9ab0;margin-left:6px;font-weight:400}',
    '.b4m-c .body{font-size:13px;line-height:1.45;margin-top:3px;white-space:pre-wrap;word-wrap:break-word}',
    '.b4m-c .pin{font-size:11px;color:#5566cc;cursor:pointer;margin-top:3px;display:inline-block}',
    '.b4m-c .own-actions{display:flex;gap:10px;margin-top:5px}',
    '.b4m-c .own-actions button{border:0;background:none;color:#3949d4;cursor:pointer;padding:0;font-size:12px}',
    '.b4m-empty{padding:24px 16px;text-align:center;color:#9a9ab0;font-size:13px}',
    '#b4m-compose{border-top:1px solid #ececf3;padding:10px 12px}',
    '#b4m-ta{width:100%;border:1px solid #d8d8e4;border-radius:8px;padding:8px;font-size:13px;resize:vertical;min-height:54px;font-family:inherit}',
    '#b4m-actions{display:flex;align-items:center;gap:8px;margin-top:8px}',
    '#b4m-send{background:#3949d4;color:#fff;border:0;border-radius:8px;padding:8px 14px;font-size:13px;font-weight:600;cursor:pointer}',
    '#b4m-send:disabled{opacity:.5;cursor:default}',
    '#b4m-pintog{background:#eef0fb;color:#3949d4;border:0;border-radius:8px;padding:8px 11px;font-size:12px;font-weight:600;cursor:pointer}',
    '#b4m-pintog.on{background:#3949d4;color:#fff}',
    '#b4m-signin{margin:10px 12px;padding:10px;background:#f4f4fb;border-radius:10px;text-align:center;font-size:13px}',
    '#b4m-signin a{color:#3949d4;font-weight:600;text-decoration:none}',
    '#b4m-foot{padding:9px 12px;border-top:1px solid #ececf3;text-align:center;font-size:11px;color:#9a9ab0}',
    '#b4m-foot a{color:#3949d4;text-decoration:none;font-weight:600}',
    '#b4m-hint{position:fixed;top:calc(14px + var(--b4m-top,0px));left:50%;transform:translateX(-50%);background:#1a1a2e;color:#fff;padding:8px 16px;border-radius:999px;font-size:13px;z-index:2147483600;box-shadow:0 6px 24px rgba(0,0,0,.3)}'
  ].join('\n');
  document.head.appendChild(css);

  // ---- pin bridge: the artifact runs in a sandboxed iframe, so pin markers + the
  // pin-drop click live INSIDE it. We exchange UI messages with the in-iframe bridge
  // (injected at serve time) instead of handling clicks on this wrapper document. ----
  var frame = document.querySelector('iframe');
  // In Approach B the bundle is a TRUE cross-origin frame ({publicId}.usercontent.app.<domain>),
  // so pin its origin from frame.src and use it as the postMessage targetOrigin + an inbound
  // origin allowlist. In the same-origin srcdoc fallback (Approach A) frame.src is empty →
  // FO stays '*' (must target the opaque origin) and the inbound origin check is skipped.
  var FO = (function () { try { return frame && frame.src ? new URL(frame.src).origin : '*'; } catch (e) { return '*'; } })();
  function toFrame(m) {
    if (frame && frame.contentWindow) { try { frame.contentWindow.postMessage(m, FO); } catch (e) {} }
  }
  function pinList() {
    // GEOMETRY ONLY. The bundle in the iframe runs untrusted author JS, which can read
    // anything we postMessage in — so we never send comment text or author names there
    // (that would let a malicious bundle harvest commenters). The author/body live only
    // in the trusted parent panel; clicking a marker posts pin-activate → we open it here.
    var arr = state.comments
      .filter(function (c) { return c.anchor && typeof c.anchor.x === 'number' && typeof c.anchor.y === 'number'; })
      .map(function (c) { return { id: c.id, x: c.anchor.x, y: c.anchor.y }; });
    if (state.pendingAnchor) arr.push({ id: '__pending', x: state.pendingAnchor.x, y: state.pendingAnchor.y, pending: true });
    return arr;
  }
  function sendPins() { toFrame({ b4m: 'pins', pins: pinList() }); }

  // ---- panel ----
  var ov = document.createElement('div');
  ov.id = 'b4m-ov';
  var launch = document.createElement('button');
  launch.id = 'b4m-launch';
  launch.addEventListener('click', openPanel);
  ov.appendChild(launch);

  var panel = document.createElement('div');
  panel.id = 'b4m-panel';
  document.body.appendChild(ov);
  document.body.appendChild(panel);

  // The bottom livery bar is present only on own-tab open-public renders, and its height
  // grows when its contents wrap on narrow viewports - so measure rather than hardcode 52px.
  function syncChrome() {
    // A page without the bottom bar has the same actions in a floating row instead.
    var bar = document.querySelector('.b4m-bar,.b4m-actions');
    var h = bar ? bar.getBoundingClientRect().height : 0;
    document.documentElement.style.setProperty('--b4m-chrome', h + 'px');
    // An official page has its bar on top instead (.b4m-obar).
    var top = document.querySelector('.b4m-obar');
    document.documentElement.style.setProperty('--b4m-top', (top ? Math.ceil(top.getBoundingClientRect().height) : 0) + 'px');
  }
  syncChrome();
  window.addEventListener('resize', syncChrome);

  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }

  function updateLaunch() {
    launch.textContent = '';
    launch.appendChild(document.createTextNode('Comments'));
    var d = el('span', 'dot', String(state.comments.length));
    launch.appendChild(d);
  }

  function isMine(c) { return state.mineIds.indexOf(c.id) !== -1; }

  // Opening the panel is the first moment the composer matters, so it is where the credential
  // is acquired on a public artifact. lastCanComment gates it to one fetch per page.
  function openPanel() {
    state.open = true;
    render();
    if (lastCanComment === null) loadCanComment();
  }
  function closePanel() { state.open = false; panel.classList.remove('b4m-open'); ov.style.display = ''; }

  function render() {
    updateLaunch();
    sendPins();
    if (!state.open) { panel.classList.remove('b4m-open'); ov.style.display = ''; return; }
    ov.style.display = 'none';
    panel.classList.add('b4m-open');
    // A poll-driven re-render rebuilds the composer; capture focus + caret so typing
    // isn't interrupted when someone else's comment arrives mid-keystroke.
    var ae = document.activeElement;
    var wasTyping = !!(ae && ae.id === 'b4m-ta');
    var selStart = wasTyping ? ae.selectionStart : 0;
    var selEnd = wasTyping ? ae.selectionEnd : 0;
    var composerTa = null;
    panel.textContent = '';

    var head = el('div'); head.id = 'b4m-head';
    head.appendChild(el('b', null, 'Comments (' + state.comments.length + ')'));
    var x = el('button', null, '×'); x.id = 'b4m-close'; x.addEventListener('click', closePanel);
    head.appendChild(x);
    panel.appendChild(head);

    var list = el('div'); list.id = 'b4m-list';
    if (!state.comments.length) {
      list.appendChild(el('div', 'b4m-empty', 'No comments yet.'));
    } else {
      state.comments.forEach(function (c) {
        var row = el('div', 'b4m-c');
        var who = el('div');
        who.appendChild(el('span', 'who', c.authorDisplayName));
        who.appendChild(el('span', 'when', timeAgo(c.createdAt)));
        row.appendChild(who);
        row.appendChild(el('div', 'body', c.body));
        if (isMine(c)) {
          var own = el('div', 'own-actions');
          var edit = el('button', null, 'Edit');
          edit.addEventListener('click', function () {
            var body = prompt('Edit comment', c.body);
            if (body === null || !body.trim()) return;
            authedFetch(API + '/' + encodeURIComponent(c.id), { method: 'PATCH', body: JSON.stringify({ body: body.trim() }) })
              .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
              .then(function (updated) {
                state.comments.forEach(function (item) { if (item.id === c.id) item.body = updated.body; });
                state.justEdited = state.justEdited.filter(function (e) { return e.id !== c.id; });
                state.justEdited.push({ id: c.id, body: updated.body, at: Date.now() });
                render();
              })
              .catch(function () { alert('Could not edit comment'); });
          });
          var remove = el('button', null, 'Delete');
          remove.addEventListener('click', function () {
            if (!confirm('Delete this comment?')) return;
            authedFetch(API + '/' + encodeURIComponent(c.id), { method: 'DELETE' })
              .then(function (r) {
                if (!r.ok) throw new Error('HTTP ' + r.status);
                state.comments = state.comments.filter(function (item) { return item.id !== c.id; });
                state.justPosted = state.justPosted.filter(function (p) { return p.id !== c.id; });
                state.justDeleted.push({ id: c.id, at: Date.now() });
                state.mineIds = state.mineIds.filter(function (id) { return id !== c.id; });
                render();
              })
              .catch(function () { alert('Could not delete comment'); });
          });
          own.appendChild(edit);
          own.appendChild(remove);
          row.appendChild(own);
        }
        if (c.anchor && typeof c.anchor.x === 'number') {
          var pin = el('span', 'pin', '📍 pinned');
          pin.addEventListener('click', function () { toFrame({ b4m: 'scrollto', y: c.anchor.y }); });
          row.appendChild(pin);
        }
        list.appendChild(row);
      });
    }
    panel.appendChild(list);

    if (state.canComment) {
      var compose = el('div'); compose.id = 'b4m-compose';
      var ta = el('textarea'); ta.id = 'b4m-ta'; ta.placeholder = 'Add a comment…';
      // Persist the draft in state so a background poll re-render never wipes what
      // the user is typing.
      ta.value = state.draft;
      ta.addEventListener('input', function () { state.draft = ta.value; });
      composerTa = ta;
      compose.appendChild(ta);
      var actions = el('div'); actions.id = 'b4m-actions';
      var pintog = el('button', state.pinMode ? 'on' : null, state.pendingAnchor ? '📍 pin set' : '📍 drop a pin');
      pintog.id = 'b4m-pintog';
      pintog.addEventListener('click', function () { togglePinMode(); });
      var send = el('button', null, 'Comment'); send.id = 'b4m-send';
      send.addEventListener('click', function () {
        var body = ta.value.trim();
        if (!body) return;
        send.disabled = true;
        postComment(body, state.pendingAnchor).then(function () {
          ta.value = ''; state.draft = ''; state.pendingAnchor = null; state.pinMode = false;
          toFrame({ b4m: 'pinmode', on: false });
          render(); // clears the pending marker; the new comment's own pin now renders
        }).catch(function (e) { alert('Could not post comment: ' + (e && e.message || e)); })
          .finally(function () { send.disabled = false; });
      });
      actions.appendChild(pintog);
      actions.appendChild(send);
      compose.appendChild(actions);
      panel.appendChild(compose);
    // Only once capability is KNOWN: openPanel renders synchronously, before the credential
    // exists, so gating on !token alone painted "Sign in to comment" at a signed-in viewer for
    // the round trip - the exact string this change exists to stop showing them. A genuinely
    // signed-out viewer sees a bare footer for that beat instead, the better failure direction.
    } else if (policy !== 'none' && !token && lastCanComment !== null) {
      var si = el('div'); si.id = 'b4m-signin';
      si.appendChild(document.createTextNode('Want to leave feedback? '));
      var a = el('a', null, 'Sign in to comment'); a.href = origin + '/login'; si.appendChild(a);
      panel.appendChild(si);
    }

    var foot = el('div'); foot.id = 'b4m-foot';
    foot.appendChild(document.createTextNode(${JSON.stringify(WIDGET_POWERED_BY)}));
    var pub = el('a', null, 'Publish yours'); pub.href = origin + '/'; pub.target = '_blank'; pub.rel = 'noopener';
    foot.appendChild(pub);
    panel.appendChild(foot);

    // Restore focus + caret if the user was mid-comment when this re-render fired.
    if (wasTyping && composerTa) {
      composerTa.focus();
      try { composerTa.setSelectionRange(selStart, selEnd); } catch (e) {}
    }
  }

  function togglePinMode() {
    state.pinMode = !state.pinMode;
    if (!state.pinMode) state.pendingAnchor = null;
    toFrame({ b4m: 'pinmode', on: state.pinMode });
    showHint(state.pinMode ? 'Click anywhere on the artifact to drop a pin' : null);
    render();
  }

  var hintEl = null;
  function showHint(text) {
    if (hintEl) { hintEl.remove(); hintEl = null; }
    if (!text) return;
    hintEl = el('div', null, text); hintEl.id = 'b4m-hint';
    document.body.appendChild(hintEl);
  }

  // Messages from the in-iframe pin bridge. e.source === frame.contentWindow proves it's
  // OUR iframe; e.origin === FO pins it to the artifact's isolated origin (Approach B) and
  // is skipped only for the opaque-origin srcdoc fallback (FO === '*'). That frame still runs
  // untrusted author JS — so treat the payload as untrusted: validate types, and never act on
  // coords unless the user is in pin mode.
  window.addEventListener('message', function (e) {
    if (!frame || e.source !== frame.contentWindow) return;
    if (FO !== '*' && e.origin !== FO) return;
    var d = e.data || {};
    if (d.b4m === 'ready') {
      // Bridge (re)loaded — resend full UI state so a fresh bridge instance isn't left
      // out of sync (it boots with pinMode=false even if the user had it on).
      sendPins();
      toFrame({ b4m: 'pinmode', on: state.pinMode });
    } else if (d.b4m === 'pin-dropped') {
      if (!state.pinMode) return;
      if (typeof d.x !== 'number' || typeof d.y !== 'number' || !isFinite(d.x) || !isFinite(d.y)) return;
      state.pendingAnchor = { x: Math.max(0, Math.min(1, d.x)), y: Math.max(0, Math.min(1, d.y)) };
      // text is untrusted too: keep only a bounded string, and drop just the field if it is bad.
      var t = typeof d.text === 'string' ? d.text.replace(/\s+/g, ' ').trim().slice(0, ${ANNOTATION_ANCHOR_TEXT_MAX}) : '';
      if (t) state.pendingAnchor.elementText = t;
      state.pinMode = false;
      state.open = true;
      showHint(null);
      render();
    } else if (d.b4m === 'pin-activate') {
      openPanel();
    }
  });

  // ---- data ----
  // The comment LIST is shared across viewers (CDN-cacheable); per-viewer
  // can-comment is a SEPARATE no-store fetch so it never pollutes the cached
  // list. The list is polled; can-comment is fetched on load + tab-refocus only.
  var CAN_API = API + '/can-comment';

  function loadList() {
    // no-store on the INITIAL load only: the list is deliberately cacheable for the
    // polling fan-out, but a reader who just posted (or reloaded right after someone
    // else did) would otherwise be served their own stale pre-comment copy. The
    // in-memory justPosted guard below cannot help here - a reload wipes it.
    // Polls keep the default cache mode, so the fan-out collapse is preserved.
    //
    // On a GATED artifact this 401s, and authedFetch obtains a credential and retries - which
    // is how a gated artifact's comments become visible to an authorized reader at all. That
    // failure used to be swallowed here, leaving the panel saying "No comments yet".
    return authedFetch(API, { cache: 'no-store' })
      .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); noteServerClock(r); return r.json(); })
      .then(function (data) {
        state.comments = data.annotations || [];
        policy = data.commentPolicy || policy;
        render();
      })
      .catch(function () { /* genuinely not readable by this viewer; stay quiet */ render(); });
  }

  function loadCanComment() {
    // Needs a credential by definition (an anonymous viewer can never comment), so acquire
    // first. Only ever called once the panel is open - see openPanel.
    return ensureToken()
      .then(function (t) {
        // No session -> can-comment can only answer false, so skip the round trip. It must still
        // RECORD that false rather than just returning: render() gates the sign-in prompt on
        // capability being known, so leaving lastCanComment null would suppress the prompt for
        // exactly the signed-out viewer it is meant for.
        if (!t) {
          state.canComment = false;
          state.mineIds = [];
          lastCanComment = false;
          render();
          return null;
        }
        return authedFetch(CAN_API, {});
      })
      .then(function (r) { return r && r.ok ? r.json() : null; })
      .then(function (data) {
        if (!data) return;
        if (data.commentPolicy) policy = data.commentPolicy;
        state.mineIds = data.mineIds || [];
        var next = !!data.canComment;
        if (next === state.canComment && lastCanComment !== null) { render(); return; }
        state.canComment = next;
        lastCanComment = next;
        render();
      })
      .catch(function () {});
  }

  // Only the LIST runs on load. can-comment is deferred to the first panel open (openPanel):
  // it is the only thing on a public artifact that needs a credential, and a reader who never
  // opens the panel - the common case by a wide margin - should cost zero auth traffic.
  function load() { loadList(); }

  function postComment(body, anchor) {
    var payload = { body: body };
    if (anchor) payload.anchor = anchor;
    return authedFetch(API, { method: 'POST', body: JSON.stringify(payload) })
      .then(function (r) {
        // authedFetch already re-exchanged the cookie and retried once, so a 401 here means the
        // session is genuinely gone rather than merely stale.
        if (r.status === 401) throw new Error('Please sign in again');
        if (!r.ok) return r.json().then(function (j) { throw new Error(j.error || ('HTTP ' + r.status)); });
        return r.json();
      })
      .then(function (created) {
        state.comments.push(created);
        state.mineIds.push(created.id);
        state.justPosted.push({ id: created.id, at: Date.now() });
        render();
      });
  }

  // ---- smart polling: pick up other users' comments without a reload ----
  // Visibility-gated (a hidden tab polls nothing), self-scheduling so the cadence
  // can differ when the panel is open (15s, you're reading) vs closed (45s, just
  // keeping the launcher badge fresh). Re-renders only when the comment set
  // actually changed, and the draft + pending pin survive the re-render (above).
  function sig(list) {
    return JSON.stringify(list.map(function (c) { return [c.id, c.body, c.resolvedAt]; }));
  }
  var lastCanComment = null;
  function poll() {
    if (document.visibilityState !== 'visible') return;
    // Polls hit the cacheable LIST endpoint only (no per-viewer data) so the CDN
    // can collapse the fan-out across viewers. Sends whatever credential we already hold and
    // refreshes it on a 401 (the access token's TTL is far shorter than a page can stay open),
    // but does not acquire one once the page has settled - a poll must not start auth traffic
    // the page had not already earned by opening the panel or loading a gated list. (A poll CAN
    // acquire in one narrow case: if loadList's first request died on a network error rather
    // than a 401, tokenPromise is still null and stage 0's ensureToken will start an exchange.)
    authedFetch(API, {})
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (data) {
        if (!data) return;
        var incoming = data.annotations || [];
        var now = Date.now();
        // Don't let a poll whose fetch predated your just-posted comments drop them
        // from the list (it self-heals next cycle, but the blink is avoidable). Keep
        // the local copies until the server's list reflects them. Only protects YOUR
        // fresh posts — never resurrects others' deletes.
        if (state.justPosted.length) {
          // Retire an entry once the server list carries it, or once it ages out.
          state.justPosted = state.justPosted.filter(function (p) {
            return now - p.at < PENDING_TTL_MS && !incoming.some(function (c) { return c.id === p.id; });
          });
          var pending = state.comments.filter(function (c) {
            return state.justPosted.some(function (p) { return p.id === c.id; });
          });
          if (pending.length) incoming = incoming.concat(pending);
        }
        // The list can be cached for a few seconds, so a poll soon after your own edit or delete
        // may still carry the old state. Re-apply both until the server list catches up.
        state.justDeleted = state.justDeleted.filter(function (d) {
          return now - d.at < PENDING_TTL_MS && incoming.some(function (c) { return c.id === d.id; });
        });
        state.justEdited = state.justEdited.filter(function (e) {
          return now - e.at < PENDING_TTL_MS && incoming.some(function (c) { return c.id === e.id && c.body !== e.body; });
        });
        incoming = incoming
          .filter(function (c) { return !state.justDeleted.some(function (d) { return d.id === c.id; }); })
          .map(function (c) {
            var e = state.justEdited.filter(function (x) { return x.id === c.id; })[0];
            if (!e) return c;
            var copy = {};
            for (var k in c) copy[k] = c[k];
            copy.body = e.body;
            return copy;
          });
        // Compare against what is actually on screen rather than a remembered
        // signature: an optimistic local copy can diverge from the last server
        // response, and a remembered signature would then early-return forever and
        // never reconcile it away.
        if (sig(incoming) === sig(state.comments)) return; // nothing changed
        state.comments = incoming;
        render();
      })
      .catch(function () {});
  }
  var pollTimer = null;
  function loop() {
    if (pollTimer) clearTimeout(pollTimer);
    // Snappy when actively commenting; slower for passive readers / closed panel to
    // bound origin load on a widely-viewed public artifact.
    var ms = state.open ? (state.canComment ? 15000 : 30000) : 60000;
    pollTimer = setTimeout(function () { poll(); loop(); }, ms);
  }
  // Catch up immediately when the tab regains focus (covers long-hidden tabs) —
  // refresh both the list and the viewer's comment capability (policy/sign-in may
  // have changed while away).
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState !== 'visible') return;
    poll();
    // Only re-check capability if we already established it once - otherwise a backgrounded
    // tab on a public artifact whose panel was never opened would start auth traffic on refocus.
    if (lastCanComment !== null) loadCanComment();
  });

  updateLaunch();
  load();
  loop();
})();
`;

export default function handler(req: NextApiRequest, res: NextApiResponse): void {
  res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=300, s-maxage=3600, stale-while-revalidate=86400');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.status(200).send(WIDGET_JS);
}
