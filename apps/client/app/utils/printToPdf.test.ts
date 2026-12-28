import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { buildPrintDocument, printHtmlForPdf, PRINT_SANDBOX_PATH } from './printToPdf';

describe('buildPrintDocument', () => {
  it('appends the print trigger after the whole document', () => {
    const html = '<html><body><h1>Hi</h1></body></html>';
    const doc = buildPrintDocument(html);
    expect(doc.startsWith(html)).toBe(true);
    expect(doc.slice(html.length)).toContain('window.print()');
  });

  it('leaves an embedded full-page artifact intact and keeps the trigger outside it', () => {
    const artifact = '<!DOCTYPE html><html><body class="report"><p>Chart &amp; data</p></body></html>';
    // Same escaping as srcdocFrame in pages/api/publish/serve/[...path].ts.
    const srcdoc = artifact.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
    const html = `<!DOCTYPE html><html><body><p>Reply</p><iframe srcdoc="${srcdoc}"></iframe></body></html>`;

    const parsed = new DOMParser().parseFromString(buildPrintDocument(html), 'text/html');

    expect(parsed.querySelector('iframe')?.getAttribute('srcdoc')).toBe(artifact);
    const triggers = [...parsed.querySelectorAll('script')].filter(s => s.textContent?.includes('window.print()'));
    expect(triggers).toHaveLength(1);
  });

  it('appends the trigger when there is no body tag (e.g. a bare fragment)', () => {
    const doc = buildPrintDocument('<svg></svg>');
    expect(doc.startsWith('<svg></svg>')).toBe(true);
    expect(doc).toContain('window.print()');
  });

  it('drops an author CSP meta that would otherwise block the inline trigger', () => {
    const html =
      '<html><head><meta http-equiv="Content-Security-Policy" content="script-src \'none\'"></head>' +
      '<body>x</body></html>';
    const doc = buildPrintDocument(html);
    expect(doc.toLowerCase()).not.toContain('content-security-policy');
    expect(doc).toContain('window.print()');
  });
});

describe('printHtmlForPdf', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const frame = () => document.querySelector('iframe');

  it('mounts an opaque-origin sandboxed frame on the print route, with no content in the URL', () => {
    printHtmlForPdf('<html><body>doc</body></html>');
    const f = frame();
    expect(f).not.toBeNull();
    const sandbox = f!.getAttribute('sandbox') ?? '';
    expect(sandbox).toContain('allow-scripts');
    expect(sandbox).toContain('allow-modals');
    // No allow-same-origin: the frame cannot reach app cookies/DOM.
    expect(sandbox).not.toContain('allow-same-origin');
    expect(f!.getAttribute('src')).toBe(PRINT_SANDBOX_PATH);
    expect(f!.hasAttribute('srcdoc')).toBe(false);
  });

  it('posts the print document to the frame once it reports ready, and only once', () => {
    printHtmlForPdf('<html><body>doc</body></html>');
    const f = frame()!;
    const post = vi.spyOn(f.contentWindow!, 'postMessage');

    window.dispatchEvent(new MessageEvent('message', { data: { type: 'b4m-print-ready' }, source: f.contentWindow }));
    window.dispatchEvent(new MessageEvent('message', { data: { type: 'b4m-print-ready' }, source: f.contentWindow }));

    expect(post).toHaveBeenCalledTimes(1);
    const [message, targetOrigin] = post.mock.calls[0] as [{ type: string; html: string }, string];
    expect(message.type).toBe('b4m-print-document');
    expect(message.html).toContain('doc');
    expect(message.html).toContain('window.print()');
    expect(targetOrigin).toBe('*');
  });

  it('does not send the document to a window other than its own frame', () => {
    printHtmlForPdf('<html><body>doc</body></html>');
    const f = frame()!;
    const post = vi.spyOn(f.contentWindow!, 'postMessage');
    window.dispatchEvent(new MessageEvent('message', { data: { type: 'b4m-print-ready' }, source: window }));
    expect(post).not.toHaveBeenCalled();
  });

  it('removes the frame when it reports completion from its own window', () => {
    printHtmlForPdf('<html><body>doc</body></html>');
    const f = frame();
    expect(f).not.toBeNull();

    // A completion ping from the frame we created reclaims the node.
    window.dispatchEvent(new MessageEvent('message', { data: 'b4m-print-complete', source: f!.contentWindow }));
    expect(frame()).toBeNull();
  });

  it('ignores completion pings from an unrelated window', () => {
    printHtmlForPdf('<html><body>doc</body></html>');
    window.dispatchEvent(new MessageEvent('message', { data: 'b4m-print-complete', source: window }));
    expect(frame()).not.toBeNull();
  });

  it('reclaims the frame on the backstop timeout if no completion arrives', () => {
    printHtmlForPdf('<html><body>doc</body></html>');
    expect(frame()).not.toBeNull();
    vi.advanceTimersByTime(120000);
    expect(frame()).toBeNull();
  });
});
