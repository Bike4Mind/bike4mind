import { createHash } from 'node:crypto';
import type { NextApiRequest, NextApiResponse } from 'next';

/**
 * GET /api/org-artifact-sandbox - the frame an organization's artifact is shown in.
 *
 * The page carries its own CSP: the only script that may run is the one below, matched by hash, and nothing
 * loads from the network. The parent mounts it with sandbox="allow-scripts" and nothing else; the `sandbox`
 * directive applies the same flags when the URL is opened directly.
 *
 * Handshake: the page posts `{ type: 'b4m-org-artifact-ready' }`, and the parent answers with
 * `{ type: 'b4m-org-artifact-document', html }`, the output of prepareOrgArtifactFrame
 * (packages/server-utils/src/orgArtifacts/orgArtifactHtml.ts). After that the page reports clicks as
 * `{ type: 'b4m-org-artifact-click', target: 'link' | 'image', index }` and nothing else.
 */
const FRAME_SCRIPT = `(function () {
  var NEVER_SHOWN = 'script,iframe,frame,object,embed,base,meta,link,form,template,noscript,animate,set';
  var parentOrigin = window.location.origin;

  function show(event) {
    if (event.source !== window.parent || event.origin !== parentOrigin) return;
    var data = event.data;
    if (!data || data.type !== 'b4m-org-artifact-document' || typeof data.html !== 'string') return;

    var next = new DOMParser().parseFromString(data.html, 'text/html');
    next.querySelectorAll(NEVER_SHOWN).forEach(function (element) { element.remove(); });
    copyAttributes(next.documentElement, document.documentElement);
    copyAttributes(next.body, document.body);
    document.querySelectorAll('head style').forEach(function (style) { style.remove(); });
    next.head.querySelectorAll('style').forEach(function (style) { document.head.append(style); });
    var content = document.createDocumentFragment();
    while (next.body.firstChild) content.append(next.body.firstChild);
    document.body.replaceChildren(content);
  }

  function copyAttributes(from, to) {
    Array.from(to.attributes).forEach(function (attribute) { to.removeAttribute(attribute.name); });
    Array.from(from.attributes).forEach(function (attribute) {
      if (!/^on/i.test(attribute.name)) to.setAttribute(attribute.name, attribute.value);
    });
  }

  function activate(event) {
    if (!(event.target instanceof Element)) return;
    var link = event.target.closest('a');
    var href = link && (link.getAttribute('href') || link.getAttribute('xlink:href'));
    if (href && href.charAt(0) !== '#') event.preventDefault();

    var marked = event.target.closest('[data-b4m-link],[data-b4m-image]');
    if (!marked) return;
    var target = marked.hasAttribute('data-b4m-link') ? 'link' : 'image';
    var index = Number(marked.getAttribute('data-b4m-' + target));
    if (!Number.isInteger(index) || index < 0) return;
    event.preventDefault();
    window.parent.postMessage({ type: 'b4m-org-artifact-click', target: target, index: index }, parentOrigin);
  }

  window.addEventListener('message', show);
  document.addEventListener('click', activate, true);
  // Middle click opens a link; the right button only opens the browser's menu.
  document.addEventListener('auxclick', function (event) {
    if (event.button === 1) activate(event);
  }, true);
  // Links and buttons turn these keys into a click by themselves; an image does not.
  document.addEventListener('keydown', function (event) {
    var onImage = event.target instanceof Element && event.target.hasAttribute('data-b4m-image');
    if (onImage && (event.key === 'Enter' || event.key === ' ')) activate(event);
  }, true);
  window.parent.postMessage({ type: 'b4m-org-artifact-ready' }, '*');
})();`;

const FRAME_SCRIPT_HASH = createHash('sha256').update(FRAME_SCRIPT).digest('base64');

const FRAME_CSP = [
  "default-src 'none'",
  `script-src 'sha256-${FRAME_SCRIPT_HASH}'`,
  "style-src 'unsafe-inline'",
  'img-src data:',
  'font-src data:',
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'self'",
  'sandbox allow-scripts',
].join('; ');

const FRAME_HTML = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Artifact</title>
</head>
<body><script>${FRAME_SCRIPT}</script></body>
</html>`;

export default function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('Allow', 'GET, HEAD');
    return res.status(405).end('Method Not Allowed');
  }

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Content-Security-Policy', FRAME_CSP);
  // The page makes no request of its own. Browsers that do not know this header ignore it.
  res.setHeader('Connection-Allowlist', '()');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  // Static body: the document arrives by postMessage, so nothing private is ever cached.
  res.setHeader('Cache-Control', 'public, max-age=300, s-maxage=300');

  return res.status(200).send(req.method === 'HEAD' ? '' : FRAME_HTML);
}
