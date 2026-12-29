import type { NextApiRequest, NextApiResponse } from 'next';
import { buildBundleScriptSrc } from '@bike4mind/server-utils/services/publish/viewerSecurity';
import { ANY_URL_CONNECTION_ALLOWLIST } from '@server/artifacts/connectionAllowlist';

/**
 * GET /api/print-sandbox - the frame "Save as PDF" prints from (app/utils/printToPdf.ts).
 *
 * The page is served from its own route so it carries its own CSP instead of inheriting
 * the app shell's policy, as a srcdoc frame would. The parent mounts it in a frame
 * sandboxed without allow-same-origin, and the `sandbox` directive below applies the same
 * flags when the URL is opened directly, so author HTML always runs in an opaque origin.
 *
 * Handshake: the page posts `{ type: 'b4m-print-ready' }` to its parent; the parent answers
 * with `{ type: 'b4m-print-document', html }`, which the page writes over itself. The
 * document is never put in the URL. The HTML already carries the print trigger
 * (buildPrintDocument), which pings the parent when printing is done.
 *
 * Same document.write model as /api/artifact-sandbox; keep the two in step.
 */

// CDN script hosts an exported HTML artifact may pull a library from. Mirrors
// /api/artifact-sandbox.
const PRINT_CDN_SCRIPT_HOSTS =
  'https://cdn.jsdelivr.net https://unpkg.com https://cdn.tailwindcss.com https://cdnjs.cloudflare.com https://esm.sh';

// Must match the sandbox attribute printToPdf.ts puts on the frame.
const PRINT_SANDBOX_FLAGS = 'allow-scripts allow-modals';

/**
 * Exports inline their own assets, and blessed libraries resolve to the app host
 * (buildBundleScriptSrc). Images, styles, fonts and media stay open to https so a printed
 * reply keeps its remote images; connect-src and frame-src stay closed.
 */
function buildPrintSandboxCsp(req: NextApiRequest): string {
  const headers = req.headers ?? {};
  const blessedScriptSrc = buildBundleScriptSrc(headers.host, headers['x-forwarded-proto']);
  return [
    "default-src 'none'",
    `script-src 'unsafe-inline' ${PRINT_CDN_SCRIPT_HOSTS} ${blessedScriptSrc}`.trim(),
    "style-src 'unsafe-inline' https:",
    'img-src data: blob: https:',
    'font-src data: https:',
    'media-src data: blob: https:',
    "connect-src 'none'",
    "object-src 'none'",
    "frame-src 'none'",
    "frame-ancestors 'self'",
    "form-action 'none'",
    `sandbox ${PRINT_SANDBOX_FLAGS}`,
  ].join('; ');
}

// location.origin is the URL's origin even in an opaque-origin sandbox, so it names the app
// origin the parent must post from. The source check pins it to the framing window.
const PRINT_SANDBOX_HTML = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>Print</title>
</head>
<body>
<script>
  (function () {
  function handlePrintMessage(event) {
    if (event.source !== window.parent) return;
    if (event.origin !== window.location.origin) return;
    if (!event.data || event.data.type !== 'b4m-print-document' || typeof event.data.html !== 'string') return;
    window.removeEventListener('message', handlePrintMessage);
    document.open();
    document.write(event.data.html);
    document.close();
  }
  window.addEventListener('message', handlePrintMessage);
  window.parent.postMessage({ type: 'b4m-print-ready' }, '*');
  })();
</script>
</body>
</html>`;

export default function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('Allow', 'GET, HEAD');
    return res.status(405).end('Method Not Allowed');
  }

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Content-Security-Policy', buildPrintSandboxCsp(req));
  res.setHeader('Connection-Allowlist', ANY_URL_CONNECTION_ALLOWLIST);
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  // Static body: the document arrives by postMessage. A CSP change takes up to 5 minutes
  // to reach cached copies.
  res.setHeader('Cache-Control', 'public, max-age=300, s-maxage=300');

  return res.status(200).send(req.method === 'HEAD' ? '' : PRINT_SANDBOX_HTML);
}
