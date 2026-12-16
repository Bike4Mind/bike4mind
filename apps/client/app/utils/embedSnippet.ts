/**
 * The embed snippet contract, shared by the loader route
 * (pages/api/embed/widget.ts), the snippet-generator UI, and docs - one source
 * of truth for the customer-facing paths and the two copy-paste snippets, so
 * the served code and the generated snippets cannot drift apart.
 *
 * Script-tag variant: `<script src="<host>/api/embed/widget" data-key data-position data-sign-in-url>`.
 * The loader (widget.ts) reads exactly `data-key` (required), `data-position`
 * (`bottom-right` default | `bottom-left`) and `data-sign-in-url` (optional: where the widget's
 * Sign in button sends the reader when the host does not handle the `b4m:sign-in` window event
 * itself; http(s) only); keep any new option in lockstep with
 * both `buildScriptSnippet` here and the loader's attribute reads.
 * Iframe variant: `<iframe src="<host>/embed/chat?k=<key>">` at a fixed size.
 *
 * Signed-in session: `B4MChat.setSession(token)` posts `{ type: EMBED_SESSION_MESSAGE_TYPE, token }`
 * (token: a session the host's backend minted in identified mode at /api/embed/session, or
 * null to go back to anonymous). Shortly before it expires (once the reader is chatting), or when a
 * turn finds it expired, the frame posts EMBED_SESSION_REFRESH_MESSAGE_TYPE to the host and the
 * loader fires a `b4m:session-refresh` window event; the host answers with a fresh setSession. The widget page never mints an anonymous session while a host session is set.
 *
 * Page context: the loader exposes `window.B4MChat = { setContext, setSession, open, close }`
 * and posts `{ type: EMBED_PAGE_CONTEXT_MESSAGE_TYPE, context: { url, title?, text? } }`
 * to the widget frame (targeted at the app origin, never '*'). A host using the
 * iframe variant posts the same message itself. The caps below are shared by the
 * loader, the widget page (server/embed/embedWidgetPage.ts) and the chat route's
 * request schema (server/chatCompletion/external/embedRoute.ts).
 */

import { escapeAttr } from './htmlEscape';

/** Pretty widget-page path (rewritten to /api/embed/serve; key rides `?k=`). */
export const EMBED_CHAT_PATH = '/embed/chat';
/** The script-tag loader that injects the floating chat bubble. */
export const EMBED_WIDGET_PATH = '/api/embed/widget';
/** Raw keys are shown once at mint time and are not recoverable afterwards;
 *  the generator emits this placeholder unless the user pastes their key. */
export const EMBED_KEY_PLACEHOLDER = 'YOUR_EMBED_KEY';

/** postMessage `type` for host page context sent into the widget frame. */
export const EMBED_PAGE_CONTEXT_MESSAGE_TYPE = 'b4m:page-context';
/** Max chars of page text; clients trim to it, the route rejects anything longer. */
export const EMBED_PAGE_CONTEXT_MAX_CHARS = 20_000;
export const EMBED_PAGE_CONTEXT_TITLE_MAX = 300;
export const EMBED_PAGE_CONTEXT_URL_MAX = 2048;

/** postMessage `type` for a host-minted (identified) session token sent into the widget frame. */
export const EMBED_SESSION_MESSAGE_TYPE = 'b4m:session';
/** postMessage `type` the widget frame sends to its host when it needs a fresh session. */
export const EMBED_SESSION_REFRESH_MESSAGE_TYPE = 'b4m:session-refresh';
/** postMessage `type` the widget frame sends when the reader clicks Sign in; the loader re-fires it as a window event. */
export const EMBED_SIGN_IN_MESSAGE_TYPE = 'b4m:sign-in';
/** A session token is a compact JWT; anything longer is not one of ours. */
export const EMBED_SESSION_TOKEN_MAX = 4096;

export type EmbedPosition = 'bottom-right' | 'bottom-left';

export interface EmbedSnippetParams {
  /** Full app origin, e.g. https://app.example.com (trailing slashes tolerated). */
  baseUrl: string;
  embedKey: string;
  /** Agent display name, used for the iframe's accessible title. */
  title?: string;
  position?: EmbedPosition;
  /** Script-tag variant only: the host's sign-in page for the widget's Sign in button. */
  signInUrl?: string;
  width?: string | number;
  height?: string | number;
}

function trimBase(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '');
}

/** Floating-bubble variant: one script tag, config via data attributes. */
export function buildScriptSnippet(params: EmbedSnippetParams): string {
  const attrs = [
    `src="${escapeAttr(trimBase(params.baseUrl) + EMBED_WIDGET_PATH)}"`,
    `data-key="${escapeAttr(params.embedKey)}"`,
  ];
  if (params.position) attrs.push(`data-position="${escapeAttr(params.position)}"`);
  if (params.signInUrl) attrs.push(`data-sign-in-url="${escapeAttr(params.signInUrl)}"`);
  return `<script ${attrs.join(' ')} async></scr` + `ipt>`;
}

/** Inline variant: the widget page framed directly at a fixed size. */
export function buildIframeSnippet(params: EmbedSnippetParams): string {
  const src = `${trimBase(params.baseUrl)}${EMBED_CHAT_PATH}?k=${encodeURIComponent(params.embedKey)}`;
  const width = params.width ?? 400;
  const height = params.height ?? 600;
  const title = params.title ? `${params.title} chat` : 'Chat';
  return (
    `<iframe src="${escapeAttr(src)}" width="${escapeAttr(String(width))}" ` +
    `height="${escapeAttr(String(height))}" style="border:0" loading="lazy" ` +
    `title="${escapeAttr(title)}"></iframe>`
  );
}
