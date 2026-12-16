import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { protocol, type CustomScheme } from 'electron';
import { ARTIFACT_LIB_DIR, artifactLibFile } from './artifactLibs';

export const ARTIFACT_SCHEME = 'b4m-artifact';

/** What the renderer points the frame at. A host is required: the scheme is `standard`. */
export const ARTIFACT_SANDBOX_URL = `${ARTIFACT_SCHEME}://sandbox/`;

/**
 * The document an artifact is rendered inside: an HTML one as written, a React or recharts one as
 * the document main compiled from it (compile.ts).
 *
 * Ported from the server's `/api/artifact-sandbox` (apps/client/pages/api/artifact-sandbox.ts),
 * which the renderer cannot use directly: that route lives on the backend origin, and the
 * renderer's CSP is `default-src 'self'` - framing a remote origin would mean admitting the
 * configurable environment URL into `frame-src`, which is the one thing this client's policy
 * has never done. Serving the same document from this app's own scheme keeps the frame local
 * and leaves `frame-src b4m-artifact:` as a closed addition to that policy.
 *
 * The content arrives by postMessage, not in the URL and not in the document: the frame runs
 * with an opaque origin (`sandbox="allow-scripts"`, no `allow-same-origin`), so the parent must
 * post with targetOrigin '*', and no other window can hold a reference to this frame - which is
 * what makes `event.source === window.parent` sufficient provenance. `document.write` is
 * deliberate, as upstream: it swaps in a whole document with its own <head>, which innerHTML
 * cannot do.
 *
 * A chart's message also carries the palette it is drawn in, left on `window` for the document that
 * replaces this one. No background is set here, so the frame element's own shows until then.
 */
const SANDBOX_HTML = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <style>html,body{margin:0;padding:0;width:100%;height:100%}</style>
</head>
<body>
<script>
  window.parent.postMessage({ type: 'artifact-sandbox-ready' }, '*');
  function handleArtifactMessage(event) {
    if (event.source !== window.parent) return;
    if (!event.data || event.data.type !== 'artifact-html') return;
    window.removeEventListener('message', handleArtifactMessage);
    if (event.data.palette) window.__b4mChartPalette = event.data.palette;
    document.open();
    document.write(event.data.content);
    document.close();
  }
  window.addEventListener('message', handleArtifactMessage);
</script>
</body>
</html>`;

/**
 * The frame's own policy, and the second half of its isolation.
 *
 * Stricter than the server route this is ported from, which admits a set of public CDN hosts
 * for script and style. Nothing remote is allowed here at all: the desktop prompt already tells
 * the model an artifact has no network, and a client whose renderer admits no remote origin
 * should not open one inside a frame showing model-written code. `connect-src 'none'` is what
 * stops an artifact exfiltrating whatever it was given; `frame-src 'none'` stops it nesting
 * another document to get a less restricted one.
 *
 * This is a header rather than a meta tag on purpose: a policy the artifact's own markup could
 * contain would be a policy the artifact could choose.
 */
export const SANDBOX_CSP = [
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  "script-src 'unsafe-inline'",
  'img-src data: blob:',
  'media-src data: blob:',
  'font-src data:',
  "connect-src 'none'",
  "object-src 'none'",
  "frame-src 'none'",
  "child-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
  // No `frame-ancestors`, which the server route this is ported from does set. There it reads
  // 'self' and matches, because the page doing the framing is served from the same origin. Here
  // the embedder is the renderer - http://localhost:5175 under electron-vite, file:// in a
  // packaged build - and the frame is b4m-artifact:, so 'self' can never match and the directive
  // blocks every artifact from rendering at all. Naming both renderer origins instead would be a
  // rule that silently stops matching the day either changes. It guards nothing here in any
  // case: a custom scheme registered by this app is not navigable from any page outside it.
].join('; ');

/**
 * The inline frame's policy: SANDBOX_CSP plus this scheme's own library files, which a compiled
 * React or chart artifact loads by `<script src>`. Only that folder is named, and the handler below
 * serves nothing from it but the fixed list. There is no `'unsafe-eval'`: the document arrives
 * already compiled. The browser pane's views keep SANDBOX_CSP, since only HTML opens there.
 */
export const FRAME_CSP = SANDBOX_CSP.replace(
  "script-src 'unsafe-inline'",
  `script-src 'unsafe-inline' ${ARTIFACT_SANDBOX_URL}static/lib/`
);

/**
 * The headers every answer carries. An empty Connection-Allowlist lets the document, and any document
 * nested in it, open no connection of any kind. scripts/artifact-sandbox-probe.mjs checks that in
 * every packaged build, since it depends on the Chromium that Electron ships.
 */
const FRAME_HEADERS = {
  'Content-Security-Policy': FRAME_CSP,
  'Connection-Allowlist': '()',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

/**
 * The scheme's privileges, declared once with every other scheme (main/privilegedSchemes.ts).
 *
 * `standard` gives it an origin so the frame is a normal document rather than an opaque
 * one-off, and `secure` keeps it from counting as mixed content. Deliberately NOT `bypassCSP`,
 * and deliberately without `supportFetchAPI`: nothing inside the frame is allowed to make a
 * request, and the CSP above says so too.
 */
export const ARTIFACT_PRIVILEGED_SCHEME: CustomScheme = {
  scheme: ARTIFACT_SCHEME,
  privileges: { standard: true, secure: true },
};

/**
 * Serve the sandbox document. Must run after the app is ready.
 *
 * One static document for every artifact, and it carries no artifact content. The library files a
 * compiled artifact names are the only other answer, looked up in a fixed list (artifactLibs.ts),
 * and any other URL under the scheme gets the same inert shell. `libDir` holds the files the build
 * copies there.
 */
export function registerArtifactProtocol(libDir: string = join(__dirname, ARTIFACT_LIB_DIR)): void {
  protocol.handle(ARTIFACT_SCHEME, async request => {
    const url = new URL(request.url);
    const lib = url.host === 'sandbox' ? artifactLibFile(url.pathname) : null;
    if (lib) {
      try {
        return new Response(new Uint8Array(await readFile(join(libDir, lib))), {
          status: 200,
          headers: {
            'Content-Type': 'text/javascript; charset=utf-8',
            ...FRAME_HEADERS,
          },
        });
      } catch (error) {
        console.warn(`Artifact library ${lib} could not be read: ${String(error)}`);
        return new Response('Not found', { status: 404, headers: FRAME_HEADERS });
      }
    }
    return new Response(SANDBOX_HTML, {
      status: 200,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        ...FRAME_HEADERS,
      },
    });
  });
}
