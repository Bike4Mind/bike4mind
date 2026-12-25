// @vitest-environment jsdom
import { createHash } from 'node:crypto';
import { createMocks } from 'node-mocks-http';
import type { NextApiRequest, NextApiResponse } from 'next';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import handler from '../org-artifact-sandbox';

function request(method: 'GET' | 'HEAD' | 'POST') {
  const { req, res } = createMocks<NextApiRequest, NextApiResponse>({ method });
  handler(req, res);
  return { status: res._getStatusCode(), body: String(res._getData()), header: (name: string) => res.getHeader(name) };
}

describe('GET /api/org-artifact-sandbox', () => {
  it('allows exactly one script, the one it serves', () => {
    const { status, body, header } = request('GET');
    const scripts = [...body.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(match => match[1]);
    const hash = createHash('sha256').update(scripts[0]).digest('base64');

    expect(status).toBe(200);
    expect(scripts).toHaveLength(1);
    expect(String(header('Content-Security-Policy'))).toContain(`script-src 'sha256-${hash}';`);
  });

  it('allows no network source and only the scripts flag', () => {
    expect(String(request('GET').header('Content-Security-Policy')).replace(/'sha256-[^']+'/, 'HASH')).toBe(
      "default-src 'none'; script-src HASH; style-src 'unsafe-inline'; img-src data:; font-src data:; " +
        "base-uri 'none'; form-action 'none'; frame-ancestors 'self'; sandbox allow-scripts"
    );
    expect(request('GET').header('Connection-Allowlist')).toBe('()');
  });

  it('answers HEAD without a body and refuses other methods', () => {
    expect(request('HEAD')).toMatchObject({ status: 200, body: '' });
    expect(request('POST').status).toBe(405);
  });
});

describe('the frame script', () => {
  const PARENT_ORIGIN = 'https://app.test';
  const parent = { postMessage: vi.fn() };
  let receive: (event: { source: unknown; origin: string; data: unknown }) => void;

  const show = (html: string, from: { source?: unknown; origin?: string } = {}) =>
    receive({ source: parent, origin: PARENT_ORIGIN, data: { type: 'b4m-org-artifact-document', html }, ...from });
  const press = (selector: string, event: Event) => {
    document.querySelector(selector)!.dispatchEvent(event);
    return event.defaultPrevented;
  };
  const mouse = (type: string, button = 0) => new MouseEvent(type, { bubbles: true, cancelable: true, button });
  const key = (name: string) => new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: name });

  beforeEach(() => {
    // Each run adds listeners to the document, so start from one that has none.
    const page = document.implementation.createHTMLDocument();
    vi.stubGlobal('document', page);
    const frameWindow = {
      parent,
      location: { origin: PARENT_ORIGIN },
      addEventListener: (_: string, listener: typeof receive) => (receive = listener),
    };
    const script = /<script>([\s\S]*?)<\/script>/.exec(request('GET').body)![1];
    new Function('window', 'document', script)(frameWindow, page);
    parent.postMessage.mockClear();
    return () => vi.unstubAllGlobals();
  });

  it('shows the document its parent sends, without anything that runs', () => {
    show(
      '<html lang="en"><head><style>p{}</style></head><body class="a" onclick="x()"><p>Hi</p><script>1</script></body></html>'
    );
    expect(document.documentElement.lang).toBe('en');
    expect(document.head.querySelector('style')?.textContent).toBe('p{}');
    expect(document.body.outerHTML).toBe('<body class="a"><p>Hi</p></body>');
  });

  it('ignores a document from any other window or origin', () => {
    show('<p>Hi</p>', { source: {} });
    show('<p>Hi</p>', { origin: 'https://x.test' });
    expect(document.body.textContent).toBe('');
  });

  it.each([
    ['a click on a link', '#link', () => mouse('click'), 'link'],
    ['a middle click on a link', '#link', () => mouse('auxclick', 1), 'link'],
    ['a click on an image', '#image', () => mouse('click'), 'image'],
    ['Enter on an image', '#image', () => key('Enter'), 'image'],
    ['Space on an image', '#image', () => key(' '), 'image'],
  ])('reports %s by number only', (_, selector, event, target) => {
    show('<a id="link" href="#b4m-link-0" data-b4m-link="0">x</a><img id="image" data-b4m-image="0">');
    expect(press(selector, event())).toBe(true);
    expect(parent.postMessage.mock.calls).toEqual([
      [{ type: 'b4m-org-artifact-click', target, index: 0 }, PARENT_ORIGIN],
    ]);
  });

  it('leaves the right button, places in the page and other keys to the browser', () => {
    show('<a id="link" data-b4m-link="0" href="#b4m-link-0">x</a><a id="place" href="#top">y</a>');
    expect(press('#link', mouse('auxclick', 2))).toBe(false);
    expect(press('#link', key('Tab'))).toBe(false);
    expect(press('#place', mouse('click'))).toBe(false);
    expect(parent.postMessage).not.toHaveBeenCalled();
  });

  it('stops a link that was never numbered', () => {
    show('<a id="link" href="https://x.test">x</a>');
    expect(press('#link', mouse('click'))).toBe(true);
    expect(parent.postMessage).not.toHaveBeenCalled();
  });
});
