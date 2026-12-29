// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';
import handler from '../print-sandbox';

function makeRes() {
  const headers: Record<string, string> = {};
  let statusCode = 200;
  let body = '';
  const res = {
    setHeader: (key: string, value: string) => {
      headers[key] = value;
    },
    status(code: number) {
      statusCode = code;
      return res;
    },
    send(payload: string) {
      body = payload ?? '';
      return res;
    },
    end(payload?: string) {
      if (payload !== undefined) body = payload;
      return res;
    },
  } as unknown as NextApiResponse;
  return { res, headers, getStatus: () => statusCode, getBody: () => body };
}

function makeReq(method: string, headers: Record<string, string> = {}): NextApiRequest {
  return { method, headers } as unknown as NextApiRequest;
}

function directives(csp: string): Map<string, string> {
  return new Map(
    csp.split(';').map(part => {
      const [name, ...values] = part.trim().split(/\s+/);
      return [name, values.join(' ')];
    })
  );
}

describe('GET /api/print-sandbox', () => {
  it('serves the print page as HTML with its own CSP', () => {
    const { res, headers, getStatus, getBody } = makeRes();
    handler(makeReq('GET', { host: 'localhost:3000' }), res);

    expect(getStatus()).toBe(200);
    expect(headers['Content-Type']).toContain('text/html');
    expect(getBody()).toContain('b4m-print-ready');

    const csp = directives(headers['Content-Security-Policy']);
    expect(csp.get('default-src')).toBe("'none'");
    // Opaque origin even when the URL is opened outside the frame printToPdf builds.
    expect(csp.get('sandbox')).toBe('allow-scripts allow-modals');
    expect(csp.get('connect-src')).toBe("'none'");
    expect(csp.get('frame-src')).toBe("'none'");
    expect(csp.get('object-src')).toBe("'none'");
    expect(csp.get('frame-ancestors')).toBe("'self'");
    expect(csp.get('form-action')).toBe("'none'");
    expect(csp.get('script-src')).toContain("'unsafe-inline'");
    expect(csp.get('script-src')).not.toContain("'unsafe-eval'");
    expect(headers['X-Frame-Options']).toBe('SAMEORIGIN');
    expect(headers['Connection-Allowlist']).toBe('(response-origin "*://*:*/*"); redirects=allow');
  });

  it('answers HEAD with headers and no body', () => {
    const { res, headers, getStatus, getBody } = makeRes();
    handler(makeReq('HEAD'), res);
    expect(getStatus()).toBe(200);
    expect(headers['Content-Security-Policy']).toBeTruthy();
    expect(getBody()).toBe('');
  });

  it('rejects other methods', () => {
    const { res, headers, getStatus } = makeRes();
    handler(makeReq('POST'), res);
    expect(getStatus()).toBe(405);
    expect(headers.Allow).toBe('GET, HEAD');
  });
});

describe('print page script', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Runs the page's inline script in this jsdom window, where window.parent is the window
  // itself, so the test can play the parent.
  function runPageScript() {
    const { res, getBody } = makeRes();
    handler(makeReq('GET'), res);
    const script = /<script>([\s\S]*?)<\/script>/.exec(getBody())?.[1];
    if (!script) throw new Error('print page has no inline script');
    const write = vi.spyOn(document, 'write').mockImplementation(() => undefined);
    vi.spyOn(document, 'open').mockImplementation(() => document);
    vi.spyOn(document, 'close').mockImplementation(() => undefined);
    const announce = vi.spyOn(window, 'postMessage').mockImplementation(() => undefined);
    new Function(script)();
    return { write, announce };
  }

  const printMessage = (origin: string, html = '<p>doc</p>') =>
    new MessageEvent('message', { data: { type: 'b4m-print-document', html }, origin, source: window });

  // One run: each run leaves a listener on this shared window, so a second run would see
  // the first one's writes.
  it('announces itself, then writes only a document its parent posts from the app origin, once', () => {
    const { write, announce } = runPageScript();
    expect(announce).toHaveBeenCalledWith({ type: 'b4m-print-ready' }, '*');

    window.dispatchEvent(printMessage('https://attacker.example'));
    window.dispatchEvent(printMessage('null'));
    const other = document.createElement('iframe');
    document.body.appendChild(other);
    window.dispatchEvent(
      new MessageEvent('message', {
        data: { type: 'b4m-print-document', html: '<p>x</p>' },
        origin: window.location.origin,
        source: other.contentWindow,
      })
    );
    other.remove();
    expect(write).not.toHaveBeenCalled();

    window.dispatchEvent(printMessage(window.location.origin, '<p>first</p>'));
    window.dispatchEvent(printMessage(window.location.origin, '<p>second</p>'));
    expect(write).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith('<p>first</p>');
  });
});
