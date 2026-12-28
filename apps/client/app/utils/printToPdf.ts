/**
 * "Save as PDF" for published artifacts via the browser's own print dialog - no
 * server-side headless renderer, no new infra.
 *
 * The one constraint that shapes this file: author HTML must never execute in the
 * app origin. The rest of the export pipeline serves it sandboxed or as an
 * attachment for exactly that reason. So we do NOT `window.open` the content. Instead
 * an off-screen iframe loads /api/print-sandbox (pages/api/print-sandbox.ts), sandboxed
 * WITHOUT `allow-same-origin`, giving it an opaque origin that cannot read app cookies,
 * storage, or DOM. That page carries its own CSP rather than the app shell's, and the
 * document reaches it by postMessage, never in the URL. `allow-scripts` lets a bundle
 * (React/HTML) actually render, and `allow-modals` lets the injected trigger open the
 * print dialog. Because the parent cannot reach into a cross-origin frame's `print()`,
 * the trigger lives inside the frame and reports back over `postMessage` so we can
 * reclaim the node.
 *
 * This is the OWNER path, and it prints a FRESH render of the HTML export. The public
 * viewer offers its own "Save as PDF" by a different route - it prints the artifact frame
 * that is already on screen, so live interactive state survives (server/services/publish/
 * printBridge.ts plus the button binder in pages/api/publish/widget.ts). The CSP-locked
 * reply/fabfile footers still cannot offer either (see publishExport.ts).
 */

export const PRINT_SANDBOX_PATH = '/api/print-sandbox';
// The handshake with pages/api/print-sandbox.ts; keep the type names in step.
const READY = 'b4m-print-ready';
const DOCUMENT = 'b4m-print-document';
const COMPLETE = 'b4m-print-complete';

// Runs inside the sandboxed frame: print once painted, then ping the parent so it
// can remove the frame (afterprint is unreliable in some browsers, hence the
// post-print fallback ping).
const PRINT_BOOTSTRAP =
  '<script>(function(){' +
  'function done(){try{parent.postMessage("' +
  COMPLETE +
  '","*");}catch(e){}}' +
  'window.addEventListener("afterprint",done);' +
  'window.addEventListener("load",function(){' +
  'setTimeout(function(){try{window.focus();window.print();}catch(e){}setTimeout(done,500);},400);' +
  '});' +
  '})();</script>';

/**
 * Inject the print trigger into an HTML export. An author `Content-Security-Policy`
 * meta would only block the inline trigger without adding any protection here (the
 * opaque-origin sandbox is the real boundary), so it is dropped.
 */
export function buildPrintDocument(html: string): string {
  const withoutCsp = html.replace(/<meta\b[^>]*http-equiv\s*=\s*["']?content-security-policy["']?[^>]*>/gi, '');
  // Append rather than target `</body>`: that text can also sit inside an embedded frame's
  // srcdoc attribute or a script. The parser still runs a script placed after `</html>`.
  return withoutCsp + PRINT_BOOTSTRAP;
}

/**
 * Render a self-contained HTML export in an isolated frame and open the print
 * dialog, where the user picks "Save as PDF". Fire-and-forget: the frame removes
 * itself once printing finishes (or after a backstop timeout if the dialog is
 * dismissed without an afterprint event).
 */
export function printHtmlForPdf(html: string): void {
  if (typeof document === 'undefined') return;

  const printDocument = buildPrintDocument(html);
  const iframe = document.createElement('iframe');
  // Must match the CSP sandbox flags pages/api/print-sandbox.ts sends.
  iframe.setAttribute('sandbox', 'allow-scripts allow-modals');
  iframe.setAttribute('aria-hidden', 'true');
  // Off-screen but sized so the content lays out and paints (a 0x0 or display:none
  // frame prints blank). Letter-ish dimensions in px.
  iframe.style.cssText = 'position:fixed;left:-10000px;top:0;width:816px;height:1056px;border:0';
  iframe.src = PRINT_SANDBOX_PATH;

  let cleaned = false;
  let sent = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    window.removeEventListener('message', onMessage);
    window.clearTimeout(fallback);
    iframe.remove();
  };
  const onMessage = (e: MessageEvent) => {
    // The frame's origin is opaque ("null"), so its window is the only provenance there is.
    if (e.source !== iframe.contentWindow) return;
    if (e.data === COMPLETE) {
      cleanup();
      return;
    }
    if (!sent && typeof e.data === 'object' && e.data !== null && (e.data as { type?: unknown }).type === READY) {
      sent = true;
      // An opaque-origin frame can only be addressed with '*'; the target is the window we created.
      iframe.contentWindow?.postMessage({ type: DOCUMENT, html: printDocument }, '*');
    }
  };
  window.addEventListener('message', onMessage);
  // Backstop for a dialog dismissed without firing afterprint.
  const fallback = window.setTimeout(cleanup, 120000);

  document.body.appendChild(iframe);
}
