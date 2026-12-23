import type { ArtifactType } from '@bike4mind/common';
import { escapeHtml } from '@client/app/utils/htmlEscape';
import { buildShareFooterHtml, buildSignupGateHtml, hasFlexRowBody } from '@client/app/utils/shareFooter';
import { getPublicBrandName } from '@client/config/general';

/**
 * Server-authoritative renderer: turn a B4M artifact's RAW content into the canonical
 * published `index.html`. This is the single source of truth for artifact -> published
 * bytes; every publish surface (web client, MCP publish tool, CLI) can upload raw content
 * and let `finalize` render it here rather than re-implementing the wrapper and drifting.
 *
 * React is NOT handled here - it needs transpilation (see `buildReactArtifactBundle`) and
 * finalize routes it separately. Every other artifact type renders to a self-contained
 * static page: full HTML docs pass through with only the share footer injected; HTML
 * fragments and inline SVG are wrapped in a minimal page shell; all source-bearing types
 * (code/python/mermaid/recharts/json/...) render their source in a code view.
 *
 * Already-published /p/ pages were built from these exact bytes, so the output is pinned per
 * type in `renderArtifactHtml.test.ts`; any change here re-renders live pages on re-publish.
 */

/** Render an artifact to a single static index.html based on its type. */
export function renderArtifactIndexHtml(type: ArtifactType, content: string, title: string): string {
  // React is transpiled via buildReactArtifactBundle, never rendered here. Enforce the
  // contract at runtime (not just in the docstring) so a future caller passing artifact.type
  // straight through gets a loud failure instead of raw JSX quietly published as escaped source.
  if (type === 'react') {
    throw new Error('react artifacts must be transpiled via buildReactArtifactBundle, not rendered here');
  }

  const t = escapeHtml(title || 'Shared artifact');
  // The browser-bundle brand, not getBrandName(): server-only APP_NAME/SEED_APP_NAME would
  // otherwise change the bytes of every page the web client used to render itself.
  const brandName = getPublicBrandName();
  const footer = buildShareFooterHtml({
    source: 'artifact',
    brandName,
    flexRowBody: type === 'html' && hasFlexRowBody(content),
  });
  // Full HTML doc -> serve as-is, but still inject the lead-gen footer before
  // </body> (fall back to appending) so every published page is branded.
  if (type === 'html' && /<html[\s>]/i.test(content)) {
    return /<\/body>/i.test(content) ? content.replace(/<\/body>/i, `${footer}</body>`) : content + footer;
  }

  // Baked unconditionally: the serve handler strips it per request (stripSignupGateHtml) for
  // any viewer or visibility that should not see it, since visibility can change after publish.
  const gate = buildSignupGateHtml({ brandName });
  const PAGE = (inner: string, extraStyle = '') => `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta property="og:title" content="${t}"><title>${t}</title>
<style>:root{color-scheme:light dark}body{font-family:ui-sans-serif,system-ui,-apple-system,sans-serif;line-height:1.6;max-width:900px;margin:0 auto;padding:2rem 1.25rem 4rem}pre{background:rgba(127,127,127,.12);padding:1rem;border-radius:8px;overflow-x:auto;white-space:pre-wrap;word-wrap:break-word}img,svg{max-width:100%;height:auto}${extraStyle}${gate.styles}</style>
</head><body>${inner}${footer}${gate.html}</body></html>`;

  if (type === 'html') return PAGE(content); // HTML fragment
  if (type === 'svg') return PAGE(content); // inline SVG markup
  // Source-bearing types (code/python/recharts/mermaid/json/...) -> code view.
  return PAGE(`<pre><code>${escapeHtml(content)}</code></pre>`);
}
