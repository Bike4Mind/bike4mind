/**
 * Lead-gen footer for published share pages (reply/fabfile viewers + artifact
 * bundles). Pure string builder - NO imports beyond the inlined logo, NO JS -
 * so it's safe under the strict serve CSP (`script-src 'none'`) and passes
 * `validateBundle` (no external asset fetch). Used by `renderViewerPage` (serve
 * handler) and `renderArtifactIndexHtml` (server artifact renderer).
 *
 * Dark-navy card, a brand wordmark (the inlined built-in SVG when the operator
 * opts in via NEXT_PUBLIC_SHARE_BUILTIN_LOGO, otherwise a text wordmark of the
 * brand name), a lime-green accent, and a solid orange CTA linking to the
 * marketing site with UTM attribution.
 */

import { B4M_HORIZONTAL_LOGO_SVG, B4M_FAVICON_SVG } from '@client/app/utils/b4mLogo';
// Marketing-site URL sourced from config (empty when unconfigured).
import { WEBSITE_URL, getBrandName } from '@client/config/general';
import { escapeAttr } from './htmlEscape';
import { sanitizeRedirectTo } from './authRedirect';
import type { PublishVisibility } from '@bike4mind/common';

const SITE_URL = WEBSITE_URL;

// Share-footer palette - configurable for forks via NEXT_PUBLIC_SHARE_BRAND_*,
// defaulting to the project's own palette so the hosted look is unchanged.
const BRAND_NAVY = process.env.NEXT_PUBLIC_SHARE_BRAND_NAVY || '#0d1830';
const BRAND_LIME = process.env.NEXT_PUBLIC_SHARE_BRAND_LIME || '#84CC16';
const BRAND_ORANGE = process.env.NEXT_PUBLIC_SHARE_BRAND_ORANGE || '#F26C1F';

export interface ShareFooterOptions {
  /** Optional "Shared by {name}" attribution line. */
  sharedBy?: string;
  /** Distinguishes which surface drove the click (utm_content). */
  source?: 'reply' | 'fabfile' | 'artifact' | 'bundle';
  /**
   * When set, render a subtle "Report this page" link to the app-origin report
   * flow (/report/{publicId}). A plain anchor (no JS) so it stays valid under
   * the strict serve CSP (`script-src 'none'`). Omitted for footers baked into an
   * artifact page at render time, where the publicId isn't known until finalize.
   */
  reportPublicId?: string;
  /** Brand shown in the wordmark and CTA; defaults to getBrandName(). */
  brandName?: string;
  /** Render only the report link (no brand card); used when the sign-up gate is the page's CTA. */
  hideCta?: boolean;
  /**
   * The page lays its `<body>` out as a flex row (see hasFlexRowBody). The card then carries a
   * style that lets the body wrap and gives the card its own full-width row below the content.
   */
  flexRowBody?: boolean;
}

/**
 * Public attribution name for a share page: the owner's display name, never the raw login
 * handle. Returns undefined (no "Shared by" line) when the only name on file is the username
 * itself or an email address.
 */
export function pickSharedByName(
  user: { name?: string | null; username?: string | null } | null | undefined
): string | undefined {
  const name = user?.name?.trim();
  if (!name || name.includes('@')) return undefined;
  if (user?.username && name.toLowerCase() === user.username.trim().toLowerCase()) return undefined;
  return name;
}

/**
 * Wordmark for the share footer. The inline SVG in b4mLogo.ts is the project's
 * OWN brand artwork, so it only renders when the operator opts in via
 * NEXT_PUBLIC_SHARE_BUILTIN_LOGO=true. A fork renders its brand name as a CSP-safe text wordmark
 * instead, so a fork's share pages never embed the upstream logo. Both paths are inline (no
 * external fetch) to stay valid under the strict serve CSP (`script-src 'none'`).
 */
/**
 * Icon for the gate panel. Inlined SVG when the operator opts in (no external fetch,
 * passes validateBundle); empty string for forks so they never embed the upstream icon.
 */
function gateIconHtml(): string {
  if (process.env.NEXT_PUBLIC_SHARE_BUILTIN_LOGO === 'true') return B4M_FAVICON_SVG;
  return '';
}

function shareWordmarkHtml(brandName: string): string {
  if (process.env.NEXT_PUBLIC_SHARE_BUILTIN_LOGO === 'true') return B4M_HORIZONTAL_LOGO_SVG;
  return `<span style="display:block;font-size:20px;font-weight:800;color:#fff;letter-spacing:-.01em">${escapeAttr(
    brandName
  )}</span>`;
}

/**
 * Dismissible sign-up prompt card injected into published artifact pages, offered only to
 * an anonymous visitor at a plain public link (see `signupGate` on `renderViewerPage`) --
 * never a share-link holder or a signed-in viewer, both of whom already have full access.
 * It sits in the normal page flow after the content, not over it: the content above it is
 * already fully delivered, so this invites the visitor to make their own rather than
 * pretending to withhold anything. Links to the app's own /register carrying a `redirectTo`
 * back to the artifact (see authRedirect.ts), in a new tab so a framed bundle's sandbox does
 * not trap the signup page and the visitor keeps the artifact open.
 *
 * Pure inline CSS + an HTML checkbox-trick dismiss (no JS) so it passes the same
 * `script-src 'none'` CSP constraint as the share footer.
 */
export function buildSignupGateHtml(opts: SignupGateOptions = {}): { styles: string; html: string } {
  const signupHref = buildSignupHref(opts);
  const brandName = escapeAttr(opts.brandName ?? getBrandName());

  // All gate CSS lives here so the PAGE template injects it into the existing <style> block --
  // avoids a second <style> tag and keeps the page valid. Prefixed b4m-gate-* / b4m-* to
  // avoid collisions with the artifact's own styles.
  const styles = [
    '@keyframes b4m-gatein{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:translateY(0)}}',
    // Checkbox-trick dismiss: checking the hidden input hides the card.
    '#b4m-gate-dismiss:checked~#b4m-gate-panel{display:none!important}',
    // In-flow card, not a fixed overlay -- it sits after the content (which is already
    // fully rendered above it) and never covers or blocks anything.
    '#b4m-gate-panel{position:relative;margin:2rem auto 0;max-width:860px;background:#fff;',
    'border:1px solid rgba(11,21,36,.1);border-radius:20px;padding:30px 40px 26px;',
    'font-family:ui-sans-serif,system-ui,-apple-system,sans-serif;',
    'animation:b4m-gatein .4s ease both;box-shadow:0 8px 40px rgba(11,21,36,.1)}',
    // Layout.
    '.b4m-gate-inner{display:flex;align-items:center;gap:40px;max-width:860px;margin:0 auto}',
    '.b4m-gate-left{flex:1;min-width:0;text-align:left}',
    '.b4m-gate-right{flex:0 0 340px;display:flex;flex-direction:column;align-items:stretch;gap:12px}',
    // Typography.
    '.b4m-gate-title{margin:12px 0 6px;font-size:22px;font-weight:700;line-height:1.25;color:#0B1524}',
    '.b4m-gate-body{margin:0;font-size:14px;line-height:1.55;color:#5b6878}',
    // Credits inline (no badge box): large number + label side by side.
    '.b4m-credits-inline{display:flex;align-items:baseline;gap:8px;justify-content:flex-end;margin-bottom:4px}',
    '.b4m-credits-num{font:700 34px/1 JetBrains Mono,ui-monospace,monospace;color:#0A7DC1}',
    '.b4m-credits-label{font:600 13px Manrope,sans-serif;color:#6b7787}',
    // CTA button.
    '.b4m-cta-btn{display:block;width:100%;text-align:center;text-decoration:none;background:#17479E;box-sizing:border-box;',
    'color:#fff!important;font-weight:700;font-size:15px;font-family:Sora,system-ui,sans-serif;',
    'border-radius:12px;padding:15px;white-space:nowrap}',
    '.b4m-cta-btn:hover{background:#123a83}',
    // Dismiss label (outlined button style).
    '.b4m-dismiss-label{display:block;width:100%;text-align:center;cursor:pointer;font-family:Manrope,sans-serif;box-sizing:border-box;',
    'font-size:13px;font-weight:600;color:#6b7787;border:1px solid rgba(11,21,36,.14);',
    'border-radius:12px;padding:13px;margin-top:0}',
    '.b4m-dismiss-label:hover{color:#0B1524;border-color:rgba(11,21,36,.3)}',
    // Mobile overrides (1c).
    '@media(max-width:600px){',
    '#b4m-gate-panel{border-radius:20px;padding:22px 22px 26px}',
    '.b4m-gate-inner{flex-direction:column;align-items:stretch;gap:16px}',
    '.b4m-gate-right{flex:none;width:100%;flex-direction:column;align-items:stretch}',
    '.b4m-gate-title{font-size:18px;margin:14px 0 6px}',
    '.b4m-credits-inline{justify-content:flex-start}',
    '.b4m-cta-btn{font-size:15px;padding:15px}',
    '}',
    // Dark mode overrides.
    '@media(prefers-color-scheme:dark){',
    '#b4m-gate-panel{background:#0d1829;border-color:rgba(255,255,255,.1);box-shadow:0 8px 40px rgba(0,0,0,.4)}',
    '.b4m-gate-title{color:#e6e6f0}',
    '.b4m-gate-body{color:#94a3b8}',
    '.b4m-credits-num{color:#29D3F5}',
    '.b4m-credits-label{color:#94a3b8}',
    '.b4m-dismiss-label{color:#94a3b8;border-color:rgba(255,255,255,.15)}',
    '.b4m-dismiss-label:hover{color:#e6e6f0;border-color:rgba(255,255,255,.3)}',
    '}',
  ].join('');

  const html = [
    // Hidden checkbox -- sibling to the panel so the CSS ~ selector can reach it.
    '<input type="checkbox" id="b4m-gate-dismiss" style="display:none">',
    // A non-modal region, not a dialog: it neither covers the content above it nor
    // implies there's more to unlock. `aria-label` matches the visible title below.
    `<div id="b4m-gate-panel" role="region" aria-label="Create a free ${brandName} account">`,
    '<div class="b4m-gate-inner">',
    '<div class="b4m-gate-left">',
    gateIconHtml(),
    `<h2 class="b4m-gate-title">Like this? Make your own with a free ${brandName} account</h2>`,
    `<p class="b4m-gate-body">Create a free ${brandName} account to explore this artifact and build your own \u2014 no credit card required.</p>`,
    '</div>',
    '<div class="b4m-gate-right">',
    starterCreditsHtml(opts.starterCredits),
    `<a href="${escapeAttr(signupHref)}" target="_blank" rel="noopener" class="b4m-cta-btn">Create free account</a>`,
    '<label for="b4m-gate-dismiss" class="b4m-dismiss-label">No thanks</label>',
    '</div>',
    '</div>',
    '</div>',
  ].join('');

  return { styles, html };
}

const SIGNUP_GATE_MARKER = '<input type="checkbox" id="b4m-gate-dismiss"';

export interface SignupGateOptions {
  /**
   * Credits a new account starts with (getOpenSignupStarterCredits: the staged signup tranche). Omitted
   * or non-positive renders no number, so a page baked at publish time never states a stale amount -
   * the serve handler re-renders the gate with the live value (replaceSignupGateHtml).
   */
  starterCredits?: number | null;
  /** Same-origin path of the artifact, sent as /register's `redirectTo` so signup lands back on it. */
  returnTo?: string;
  /**
   * App origin to anchor /register to. Needed where the gate renders inside a bundle that may be
   * served from the isolated usercontent origin, where a root-relative link would miss the app.
   */
  appOrigin?: string;
  /** Brand shown in the gate copy; defaults to getBrandName(). */
  brandName?: string;
}

/** The gate's signup URL: the app's /register, with a `redirectTo` when the artifact path is safe. */
export function buildSignupHref({ returnTo, appOrigin }: SignupGateOptions = {}): string {
  const params = new URLSearchParams();
  const redirectTo = sanitizeRedirectTo(returnTo);
  if (redirectTo) params.set('redirectTo', redirectTo);
  params.set('utm_source', 'shared-artifact');
  params.set('utm_medium', 'signup-gate');
  params.set('utm_campaign', 'publish');
  return `${appOrigin ?? ''}/register?${params.toString()}`;
}

function starterCreditsHtml(starterCredits: number | null | undefined): string {
  if (typeof starterCredits !== 'number' || !Number.isFinite(starterCredits) || starterCredits <= 0) return '';
  return [
    '<div class="b4m-credits-inline">',
    `<span class="b4m-credits-num">${Math.floor(starterCredits).toLocaleString('en-US')}</span>`,
    '<span class="b4m-credits-label">free credits</span>',
    '</div>',
  ].join('');
}

/**
 * Whether a served page should carry the sign-up gate. Only an anonymous viewer of an
 * artifact whose EFFECTIVE visibility is `public` (open-public: no access gate) is a
 * sign-up prospect; a gated page is by definition reached by an account holder or a
 * token/passphrase holder the owner chose. `viewer` is the request's resolved identity
 * (req.user), which a plain top-level navigation never carries - see bumpViewCount in
 * the serve handler.
 */
export function shouldShowSignupGate(
  effectiveVisibility: PublishVisibility,
  viewer: { id?: unknown } | null | undefined
): boolean {
  return effectiveVisibility === 'public' && !viewer?.id;
}

// The panel opening tag in every gate version published (the pre-#3283 gate had a
// `<div id="b4m-gate-ol">` overlay between the checkbox and the panel; it is tolerated below).
const SIGNUP_GATE_PANEL_OPEN = '<div id="b4m-gate-panel"';
const SIGNUP_GATE_PREAMBLE =
  /^<input type="checkbox" id="b4m-gate-dismiss"[^>]*>\s*(?:<div id="b4m-gate-ol"[^>]*><\/div>\s*)?$/;

// Index just past the `</div>` that closes the div opening at `openAt`, or -1 if unbalanced.
function matchingDivCloseEnd(html: string, openAt: number): number {
  const tags = /<div\b|<\/div>/gi;
  tags.lastIndex = openAt;
  let depth = 0;
  for (let m = tags.exec(html); m; m = tags.exec(html)) {
    depth += m[0][1] === '/' ? -1 : 1;
    if (depth === 0) return m.index + m[0].length;
  }
  return -1;
}

/**
 * Locate a sign-up gate baked into stored artifact bytes, as [start, end) where `end` is the
 * page's closing `</body>`. Only the position renderArtifactIndexHtml writes it counts: the
 * checkbox and one balanced panel div, followed by nothing but the document's final
 * `</body></html>`. Matching the marker anywhere would let an artifact whose own content
 * contains the gate markup lose everything after it on serve.
 *
 * Known limit: a full-HTML artifact that ends its body with an exact copy of the gate is only
 * rejected because renderArtifactIndexHtml injects the share footer after it; with no marketing
 * URL configured nothing follows it and it is treated as baked.
 */
function findBakedSignupGate(html: string): { start: number; end: number } | null {
  const end = html.lastIndexOf('</body>');
  if (end === -1 || !/^\s*<\/html>\s*$/i.test(html.slice(end + '</body>'.length))) return null;
  const start = html.lastIndexOf(SIGNUP_GATE_MARKER, end);
  if (start === -1) return null;
  const panelAt = html.indexOf(SIGNUP_GATE_PANEL_OPEN, start);
  if (panelAt === -1 || panelAt > end || !SIGNUP_GATE_PREAMBLE.test(html.slice(start, panelAt))) return null;
  const panelEnd = matchingDivCloseEnd(html, panelAt);
  if (panelEnd === -1 || panelEnd > end || html.slice(panelEnd, end).trim() !== '') return null;
  return { start, end };
}

/**
 * Remove a sign-up gate baked into stored artifact bytes (see findBakedSignupGate). The gate's
 * CSS is left in place: every rule keys off the removed elements, so it goes inert.
 */
export function stripSignupGateHtml(html: string): string {
  const gate = findBakedSignupGate(html);
  return gate ? html.slice(0, gate.start) + html.slice(gate.end) : html;
}

/**
 * Swap a gate baked into stored bytes for a freshly built one, so the starter-credit number
 * reflects the current setting rather than whatever was true at publish time. The baked CSS
 * is reused as-is (it does not depend on the number). No-op on a page without a gate.
 */
export function replaceSignupGateHtml(html: string, opts: SignupGateOptions = {}): string {
  const gate = findBakedSignupGate(html);
  return gate ? html.slice(0, gate.start) + buildSignupGateHtml(opts).html + html.slice(gate.end) : html;
}

// Exact opening tag of the brand card buildShareFooterHtml emits. Already-published pages carry
// these bytes, so changing them strands holdShareFooterCtaBeforeGate on old content.
const SHARE_FOOTER_CARD_OPEN =
  '<div style="margin-top:3rem;display:flex;justify-content:center;font-family:ui-sans-serif,system-ui,-apple-system,sans-serif">';
const SHARE_FOOTER_UTM = 'utm_medium=share-footer';

// Tolerates CRLF or other whitespace a pipeline may have introduced around the card's close.
function endsWithCardClose(card: string): boolean {
  const trimmed = card.trimEnd();
  return trimmed.endsWith('</div>') && trimmed.slice(0, -'</div>'.length).trimEnd().endsWith('</a>');
}

/** Whether the page carries a baked sign-up gate (see renderArtifactIndexHtml). */
export function hasSignupGateHtml(html: string): boolean {
  return findBakedSignupGate(html) !== null;
}

/**
 * Whether the page carries the brand footer card buildShareFooterHtml bakes in at publish time:
 * the exact opening tag whose first child is the share-footer UTM link.
 */
export function hasShareFooterCardHtml(html: string): boolean {
  for (let at = html.indexOf(SHARE_FOOTER_CARD_OPEN); at !== -1; at = html.indexOf(SHARE_FOOTER_CARD_OPEN, at + 1)) {
    const tagStart = at + SHARE_FOOTER_CARD_OPEN.length;
    const tagEnd = html.indexOf('>', tagStart);
    if (tagEnd === -1) return false;
    const anchorTag = html.slice(tagStart, tagEnd);
    if (anchorTag.trimStart().startsWith('<a href="') && anchorTag.includes(SHARE_FOOTER_UTM)) return true;
  }
  return false;
}

/**
 * Id of the hidden holder holdShareFooterCtaBeforeGate wraps the footer card in. The in-frame
 * signup-gate bridge (server/services/publish/signupGateBridge.ts) reveals it for a viewer the
 * wrapper reports as signed in.
 */
export const SHARE_FOOTER_HELD_ID = 'b4m-footer-held';

/**
 * Hide the brand footer card that renderArtifactIndexHtml bakes directly in front of the
 * sign-up gate, so a viewer shown the gate gets one sign-up CTA rather than two (the
 * reply/fabfile viewer drops it with `hideCta`). The card is wrapped in a `display:none`
 * holder rather than removed so a signed-in viewer, whom the server cannot recognize on a
 * cached open-public page, gets it back when the gate bridge hides the gate. Only an exact
 * card sitting immediately before the gate is held, so it works on pages published before
 * this existed and never touches the artifact's own content. No-op on a page without that
 * pairing.
 */
export function holdShareFooterCtaBeforeGate(html: string): string {
  const gateStart = findBakedSignupGate(html)?.start ?? -1;
  if (gateStart === -1) return html;
  const cardStart = html.lastIndexOf(SHARE_FOOTER_CARD_OPEN, gateStart);
  if (cardStart === -1) return html;
  const card = html.slice(cardStart, gateStart);
  const isExactCard =
    endsWithCardClose(card) &&
    card.indexOf('</div>') === card.lastIndexOf('</div>') &&
    card.indexOf('</a>') === card.lastIndexOf('</a>') &&
    card.includes(SHARE_FOOTER_UTM);
  return isExactCard
    ? `${html.slice(0, cardStart)}<div id="${SHARE_FOOTER_HELD_ID}" style="display:none">${card.trimEnd()}</div>${html.slice(gateStart)}`
    : html;
}

function stripCssComments(css: string): string {
  let out = '';
  let from = 0;
  for (let at = css.indexOf('/*'); at !== -1; at = css.indexOf('/*', from)) {
    out += css.slice(from, at);
    const end = css.indexOf('*/', at + 2);
    if (end === -1) return out;
    from = end + 2;
  }
  return out + css.slice(from);
}

// A selector whose subject is the body element (`body`, `html body`, `body.dark`), not `.body` or `tbody`.
const BODY_SUBJECT = /(?:^|[\s>+~])body(?![\w-])[^\s>+~]*$/i;

/**
 * Whether the page's own CSS makes `<body>` a flex row, where the card appended to the body would
 * sit beside the content instead of below it. Reads only `<style>` blocks and the body's style
 * attribute, and answers false when any body rule sets a column direction: wrapping a column body
 * of fixed height can move its own content into a second column.
 */
export function hasFlexRowBody(html: string): boolean {
  const declarations: string[] = [];
  // indexOf scans rather than regex searches keep this linear on any page an author uploads.
  const lower = html.toLowerCase();
  for (let at = lower.indexOf('<style'); at !== -1; at = lower.indexOf('<style', at + 1)) {
    const open = lower.indexOf('>', at);
    const close = open === -1 ? -1 : lower.indexOf('</style>', open);
    if (close === -1) break;
    const css = stripCssComments(html.slice(open + 1, close));
    // Each `}` ends a rule; inside @media the text after the last `{` is the block, before it the selectors.
    for (const rule of css.split('}')) {
      const parts = rule.split('{');
      if (parts.length < 2) continue;
      const block = parts[parts.length - 1];
      const selectors = parts[parts.length - 2];
      if (selectors.split(',').some(selector => BODY_SUBJECT.test(selector.trim()))) declarations.push(block);
    }
    at = close;
  }
  const bodyAt = lower.search(/<body[\s>]/);
  const bodyTag = bodyAt === -1 ? '' : html.slice(bodyAt, html.indexOf('>', bodyAt) + 1 || undefined);
  const inline = /\sstyle\s*=\s*(["'])([^"']*)\1/i.exec(bodyTag);
  if (inline) declarations.push(inline[2]);
  const css = declarations.join(';');
  return (
    /(?:^|[;\s])display\s*:\s*(?:inline-)?flex\b/i.test(css) && !/flex-(?:direction|flow)\s*:[^;]*column/i.test(css)
  );
}

// Precedes the card (whose bytes stay as SHARE_FOOTER_CARD_OPEN) and reaches it as the next sibling,
// which is also the holder holdShareFooterCtaBeforeGate wraps it in.
const SHARE_FOOTER_LAYOUT_ID = 'b4m-share-card-css';
const SHARE_FOOTER_FLEX_ROW_STYLE = `<style id="${SHARE_FOOTER_LAYOUT_ID}">body{flex-wrap:wrap}body>#${SHARE_FOOTER_LAYOUT_ID}+div{box-sizing:border-box;flex:0 1 100%;align-self:flex-start;padding:0 1rem}</style>`;

/** Returns the footer as an HTML string ready to inject before `</body>`. */
export function buildShareFooterHtml(opts: ShareFooterOptions = {}): string {
  // The footer is a brand lead-gen card (inlined brand wordmark + a CTA to the marketing
  // site). With no marketing URL configured there is nothing to link to and
  // the brand wordmark shouldn't ship - render nothing rather than a self-referential `/?utm`
  // CTA and a hardcoded logo.
  if (!SITE_URL) return '';
  const utm = `utm_source=shared-artifact&utm_medium=share-footer&utm_campaign=publish${
    opts.source ? `&utm_content=${opts.source}` : ''
  }`;
  const href = `${SITE_URL}/?${utm}`;
  const sharedBy = opts.sharedBy
    ? `<span style="display:block;margin-top:2px;opacity:.6;font-size:12px;color:#cbd5e1">Shared by ${escapeAttr(opts.sharedBy)}</span>`
    : '';

  // Abuse-report link. Root-relative so it resolves to the app origin
  // (e.g. app.example.com/report/{id}); rel=nofollow keeps crawlers off it.
  const report = opts.reportPublicId
    ? `<div style="margin-top:10px;text-align:center;font-family:ui-sans-serif,system-ui,-apple-system,sans-serif">
    <a href="/report/${encodeURIComponent(opts.reportPublicId)}" rel="nofollow"
       style="font-size:11.5px;color:#94a3b8;text-decoration:none">⚑ Report this page</a>
  </div>`
    : '';

  if (opts.hideCta) return report;
  const brandName = opts.brandName ?? getBrandName();

  // Self-contained navy card (inline styles only) so it renders consistently on
  // any host page, light or dark.
  return `${opts.flexRowBody ? SHARE_FOOTER_FLEX_ROW_STYLE : ''}${SHARE_FOOTER_CARD_OPEN}
  <a href="${href}" target="_blank" rel="noopener noreferrer"
     style="display:flex;align-items:center;gap:16px;max-width:600px;width:100%;padding:14px 18px;
            border:1px solid rgba(255,255,255,.14);border-radius:14px;text-decoration:none;
            background:${BRAND_NAVY};box-shadow:0 6px 24px rgba(0,0,0,.25)">
    <span style="flex:1;min-width:0">
      ${shareWordmarkHtml(brandName)}
      <span style="display:block;margin-top:7px;font-size:12.5px;color:#9fb3c8;line-height:1.4">
        <span style="color:${BRAND_LIME};font-weight:700">✓</span> Create &amp; share AI artifacts like this — in seconds.
      </span>
      ${sharedBy}
    </span>
    <span style="flex:0 0 auto;padding:9px 15px;border-radius:10px;font-weight:700;font-size:13px;white-space:nowrap;
                 background:${BRAND_ORANGE};color:#fff">Try ${escapeAttr(brandName)} \u2192</span>
  </a>
</div>${report}`;
}
