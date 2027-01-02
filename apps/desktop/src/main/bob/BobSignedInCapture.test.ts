import { runInNewContext } from 'node:vm';
import { JSDOM } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ session: { fromPartition: vi.fn() } }));
vi.mock('../chat/browser/BrowserManager', () => ({ ElectronPage: class {} }));
vi.mock('../chat/browser/hardenedSession', () => ({ hardenSession: (s: unknown) => s }));

import type { ScrollTarget } from '../chat/browser/pageScripts';
import { CONTENT_SAMPLE } from './bobContentWait';
import {
  BobSignedInCapture,
  bobCaptureSizes,
  crawlLinks,
  includesCookieValue,
  landingUrlOf,
  redactCookieValues,
  snapshotMarkdown,
  type BobCapturePage,
} from './BobSignedInCapture';

interface FakeSite {
  /** Where the load ends up; defaults to the address asked for. */
  landsOn?: string;
  hops?: string[];
  text?: string;
  html?: string;
  links?: string[];
  passwordFields?: number;
  textChars?: number;
  status?: number;
  loadError?: boolean;
  /** Never finishes loading. */
  hang?: boolean;
  navLinks?: string[];
  /** How many page-downs before the end; lazy text appears once the page has been scrolled. */
  scrollPages?: number;
  lazyText?: string;
  /** Where a script redirects to while Bob waits for content. */
  movesTo?: string;
  /** The address the page gives itself once scrolled. */
  scrollLandsOn?: string;
}

const SESSION_COOKIE = 'fixture-session-value';

class FakePage implements BobCapturePage {
  url = '';
  mainDocumentGeneration = 0;
  navigationGeneration = 0;
  private chain: string[] = [];
  readonly loads: string[] = [];
  readonly evaluated: string[] = [];
  stops = 0;
  closed = 0;
  shots = 0;
  readonly scrolls: ScrollTarget[] = [];
  private scrolled = 0;

  constructor(private readonly sites: Record<string, FakeSite>) {}

  private site(): FakeSite {
    return this.sites[this.url] ?? this.sites[this.url.replace(/[?#].*$/, '')] ?? {};
  }

  async navigate(url: string): Promise<unknown> {
    if (this.closed) throw new Error('closed');
    this.loads.push(url);
    const site = this.sites[url] ?? {};
    if (site.loadError) throw new Error('Test navigation error');
    if (site.hang) return new Promise(() => undefined);
    this.url = site.landsOn ?? url;
    this.chain = [url, ...(site.hops ?? []), this.url];
    this.mainDocumentGeneration += 1;
    this.navigationGeneration += 1;
    this.scrolled = 0;
    return { url: this.url };
  }
  hops = () => [...this.chain];
  currentUrl = () => this.url;
  httpStatus = () => this.site().status ?? 200;
  cookies = [SESSION_COOKIE];
  redactCookies = vi.fn(async (_url: string, htmls: readonly string[]) =>
    htmls.map(html => redactCookieValues(html, this.cookies))
  );
  hasCookieEcho = vi.fn(async (_url: string, fields: readonly string[]) =>
    this.cookies.some(value => includesCookieValue(fields, value))
  );
  settle = async () => undefined;
  async snapshot() {
    const site = this.site();
    const lazy = site.lazyText && this.scrolled > 0 ? `\n${site.lazyText}` : '';
    return { text: (site.text ?? `# Page ${this.url}`) + lazy, truncated: false };
  }
  async scroll(target: ScrollTarget) {
    this.scrolls.push(target);
    if ('direction' in target && target.direction === 'top') return 'Scrolled to the top of the page.';
    if (this.scrolled >= (this.site().scrollPages ?? 0)) return 'Already at the bottom of the page; nothing moved.';
    this.scrolled += 1;
    const movesTo = this.site().scrollLandsOn;
    if (movesTo) {
      this.url = movesTo;
      this.navigationGeneration += 1;
    }
    return 'Scrolled down 800px in the page.';
  }
  async evaluate(expression: string): Promise<unknown> {
    const site = this.site();
    if (expression === CONTENT_SAMPLE) {
      if (site.movesTo) this.url = site.movesTo;
      return { textChars: 100, elements: 10 };
    }
    if (expression.includes('document.documentElement')) this.evaluated.push(expression);
    return {
      text: site.text ?? '',
      html: site.html ?? `<html><body>${this.url}</body></html>`,
      links: site.links ?? [],
      navLinks: site.navLinks ?? [],
      passwordFields: site.passwordFields ?? 0,
      textChars: site.textChars ?? 5_000,
    };
  }
  async screenshot() {
    this.shots += 1;
    return Buffer.from(`desktop:${this.url}`);
  }
  async screenshotAt(viewport: { width: number }) {
    return Buffer.from(`phone@${viewport.width}:${this.url}`);
  }
  stop() {
    this.stops += 1;
  }
  async close() {
    this.closed += 1;
  }
}

const LANDING = 'https://app.example.com/';
const linked = (n: number) => Array.from({ length: n }, (_, i) => `https://app.example.com/p${i + 1}`);

const FAST = { minMs: 0, quietMs: 0, capMs: 50, pollMs: 1 };
const FAST_PACING = {
  settle: FAST,
  resettle: FAST,
  scroll: { maxSteps: 3, pauseMs: 0 },
};

function capture(sites: Record<string, FakeSite>, limits = {}) {
  const page = new FakePage(sites);
  return { page, service: new BobSignedInCapture(() => page, limits, FAST_PACING) };
}

describe('BobSignedInCapture', () => {
  it('returns text, HTML, both screenshots and the redirect chain of each page', async () => {
    const { page, service } = capture({
      'https://app.example.com/': {
        landsOn: 'https://app.example.com/dashboard',
        hops: ['https://www.app.example.com/'],
      },
      'https://app.example.com/dashboard': {
        text: '# Dashboard\nWelcome back\n[1] link "Billing" -> /p1\n[2] input[text] "Search"',
        html: '<html><body><h1>Dashboard</h1></body></html>',
        links: ['https://app.example.com/p1'],
      },
    });

    const result = await service.capture('app.example.com');

    if (!result.ok) throw new Error(result.error);
    expect(result.bundle.landingUrl).toBe(LANDING);
    expect(result.bundle.pages[0]).toEqual({
      url: 'https://app.example.com/dashboard',
      redirects: ['https://app.example.com/', 'https://www.app.example.com/'],
      markdown: '# Dashboard\nWelcome back\n[Billing](https://app.example.com/p1)',
      html: '<html><body><h1>Dashboard</h1></body></html>',
      truncated: false,
    });
    expect(result.bundle.pages.map(p => p.url)).toEqual([
      'https://app.example.com/dashboard',
      'https://app.example.com/p1',
    ]);
    expect(result.bundle.pages[1].redirects).toEqual([]);
    expect(result.screenshots[0].desktop.toString()).toBe('desktop:https://app.example.com/dashboard');
    expect(result.screenshots[0].phone.toString()).toBe('phone@390:https://app.example.com/dashboard');
    expect(bobCaptureSizes(Buffer.from(JSON.stringify(result.bundle)), result.screenshots).pages).toHaveLength(2);
    expect(page.closed).toBe(1);
  });

  it('leaves consent and settings controls untouched', async () => {
    const { service } = capture({
      [LANDING]: { text: 'Cookie settings\n[1] button "Reject all"\n[2] button "Save choices"' },
    });

    const result = await service.capture(LANDING);

    if (!result.ok) throw new Error(result.error);
    expect(result.bundle.pages[0].markdown).toContain('Cookie settings');
  });

  it.each(['https://other.example.org/', `${LANDING}other`])('stops scrolling if the page moves to %s', async other => {
    const { page, service } = capture({
      [LANDING]: { scrollPages: 2, scrollLandsOn: other },
      [other]: { scrollPages: 3 },
    });

    expect(await service.capture(LANDING)).toMatchObject({ ok: false, kind: 'failed' });
    expect(page.scrolls).toEqual([{ direction: 'down', pages: 1 }]);
    expect(page.shots).toBe(0);
  });

  it('does not scroll after a redirect to another site during the first wait', async () => {
    const other = 'https://other.example.org/';
    const { page, service } = capture({
      [LANDING]: { movesTo: other },
      [other]: { scrollPages: 3 },
    });

    expect(await service.capture(LANDING)).toMatchObject({ ok: false, kind: 'not-signed-in' });
    expect(page.scrolls).toEqual([]);
  });

  it('gives the not-signed-in result for a late redirect to a sign-in page', async () => {
    const { service } = capture({ [LANDING]: { movesTo: `${LANDING}login` } });

    expect(await service.capture(LANDING)).toMatchObject({ ok: false, kind: 'not-signed-in' });
  });

  it('reads the page a late same-site redirect lands on', async () => {
    const dashboard = `${LANDING}dashboard`;
    const { service } = capture({ [LANDING]: { movesTo: dashboard } });

    const result = await service.capture(LANDING);

    if (!result.ok) throw new Error(result.error);
    expect(result.bundle.pages[0].url).toBe(dashboard);
  });

  it.each(['?page=2', '#section'])('stops scrolling and validates the settled address after %s', async suffix => {
    const updated = `${LANDING}${suffix}`;
    const { page, service } = capture({
      [LANDING]: { scrollPages: 2, scrollLandsOn: updated, lazyText: 'Fixture content below the fold' },
    });

    const result = await service.capture(LANDING);
    if (!result.ok) throw new Error(result.error);
    expect(page.scrolls).toEqual([{ direction: 'down', pages: 1 }]);
    expect(result.bundle.pages[0]).toMatchObject({
      url: updated,
      markdown: expect.stringContaining('Fixture content'),
    });
    expect(page.hasCookieEcho).toHaveBeenCalledWith(updated, expect.arrayContaining([updated]));
    expect(result.screenshots[0].desktop.toString()).toBe(`desktop:${updated}`);
  });

  it('checks session data at the updated address before taking a screenshot', async () => {
    const { page, service } = capture({
      [LANDING]: { scrollPages: 1, scrollLandsOn: `${LANDING}?item=${SESSION_COOKIE}` },
    });

    expect(await service.capture(LANDING)).toMatchObject({
      ok: false,
      kind: 'failed',
      error: 'The page contains session data and cannot be captured.',
    });
    expect(page.shots).toBe(0);
  });

  it('keeps content when a subframe loads during scrolling', async () => {
    const { page, service } = capture({ [LANDING]: { scrollPages: 1, lazyText: 'Embedded fixture' } });
    const scroll = page.scroll.bind(page);
    page.scroll = async target => {
      const result = await scroll(target);
      if ('direction' in target && target.direction === 'down') page.navigationGeneration += 1;
      return result;
    };

    const result = await service.capture(LANDING);
    if (!result.ok) throw new Error(result.error);
    expect(result.bundle.pages[0].markdown).toContain('Embedded fixture');
  });

  it('discards the page when its main document is replaced during scrolling at the same URL', async () => {
    const { page, service } = capture({ [LANDING]: { scrollPages: 2 } });
    const scroll = page.scroll.bind(page);
    page.scroll = async target => {
      const result = await scroll(target);
      page.mainDocumentGeneration += 1;
      return result;
    };

    expect(await service.capture(LANDING)).toMatchObject({ ok: false, kind: 'failed' });
    expect(page.scrolls).toEqual([{ direction: 'down', pages: 1 }]);
    expect(page.hasCookieEcho).not.toHaveBeenCalled();
    expect(page.shots).toBe(0);
  });

  it('discards a screenshot when a frame changes after the capture is validated', async () => {
    const { page, service } = capture({});
    const screenshot = page.screenshot.bind(page);
    const phone = vi.spyOn(page, 'screenshotAt');
    page.screenshot = async () => {
      const bytes = await screenshot();
      page.navigationGeneration += 1;
      return bytes;
    };

    expect(await service.capture(LANDING)).toMatchObject({ ok: false, kind: 'failed' });
    expect(phone).not.toHaveBeenCalled();
  });

  it('scrolls so lazy-loaded content is in the capture', async () => {
    const { service } = capture({ [LANDING]: { text: '# Home', scrollPages: 2, lazyText: 'Below the fold' } });

    const result = await service.capture(LANDING);

    if (!result.ok) throw new Error(result.error);
    expect(result.bundle.pages[0].markdown).toBe('# Home\nBelow the fold');
  });

  it('follows primary navigation first, staying on the consented site', async () => {
    const { page, service } = capture(
      {
        [LANDING]: {
          links: ['https://app.example.com/footer', 'https://other.example.org/nav', 'https://app.example.com/nav'],
          navLinks: ['https://other.example.org/nav', 'https://app.example.com/nav'],
        },
      },
      { pages: 2 }
    );

    const result = await service.capture(LANDING);

    expect(result.ok && result.bundle.pages.map(p => p.url)).toEqual([LANDING, 'https://app.example.com/nav']);
    expect(page.loads).not.toContain('https://other.example.org/nav');
  });

  it('stays within the page limit', async () => {
    const { page, service } = capture({ [LANDING]: { links: linked(10) } }, { pages: 3 });

    const result = await service.capture(LANDING);

    expect(result.ok && result.bundle.pages).toHaveLength(3);
    expect(page.loads).toEqual([LANDING, 'https://app.example.com/p1', 'https://app.example.com/p2']);
  });

  it('stays within the size limits, cutting a long page and marking it truncated', async () => {
    const big = 'x'.repeat(5_000);
    const { service } = capture(
      { [LANDING]: { html: big, links: linked(3) }, 'https://app.example.com/p1': { html: big } },
      { htmlChars: 3_000, bundleBytes: 4_000 }
    );

    const result = await service.capture(LANDING);

    if (!result.ok) throw new Error(result.error);
    expect(result.bundle.pages).toHaveLength(1);
    expect(result.bundle.pages[0].html).toHaveLength(3_000);
    expect(result.bundle.pages[0].truncated).toBe(true);
  });

  it('stays within the time limit, keeping the pages read before it', async () => {
    const { page, service } = capture(
      { [LANDING]: { links: linked(2) }, 'https://app.example.com/p1': { hang: true } },
      { timeoutMs: 50 }
    );

    const result = await service.capture(LANDING);

    expect(result.ok && result.bundle.pages.map(p => p.url)).toEqual([LANDING]);
    expect(page.stops).toBeGreaterThan(0);
    expect(page.closed).toBe(1);
  });

  it('fails when the landing page does not load in time', async () => {
    const { page, service } = capture({ [LANDING]: { hang: true } }, { timeoutMs: 20 });

    expect(await service.capture(LANDING)).toMatchObject({ ok: false, kind: 'failed' });
    expect(page.closed).toBe(1);
  });

  it.each([
    ['a sign-in page on the site', 'https://app.example.com/login?next=%2F'],
    ['another site', 'https://accounts.idp.example.org/authorize'],
  ])('gives the not-signed-in result for a redirect to %s', async (_name, landsOn) => {
    const { page, service } = capture({ [LANDING]: { landsOn, links: linked(3) } });

    expect(await service.capture(LANDING)).toMatchObject({ ok: false, kind: 'not-signed-in' });
    expect(page.loads).toEqual([LANDING]);
    expect(page.shots).toBe(0);
    expect(page.evaluated).toEqual([]);
    expect(page.closed).toBe(1);
  });

  it.each([
    [401, 'not-signed-in'],
    [403, 'failed'],
    [500, 'failed'],
  ])('stops before reading a landing page with HTTP %i', async (status, kind) => {
    const { page, service } = capture({ [LANDING]: { status } });

    expect(await service.capture(LANDING)).toMatchObject({ ok: false, kind });
    expect(page.evaluated).toEqual([]);
    expect(page.shots).toBe(0);
  });

  it('reports a failed landing load without exposing the navigation error', async () => {
    const { page, service } = capture({ [LANDING]: { loadError: true } });

    expect(await service.capture(LANDING)).toEqual({
      ok: false,
      kind: 'failed',
      error: 'The site could not be loaded.',
    });
    expect(page.closed).toBe(1);
  });

  it('skips an HTTP error on a followed link and continues with the next link', async () => {
    const [unavailable, available] = linked(2);
    const { page, service } = capture({ [LANDING]: { links: linked(2) }, [unavailable]: { status: 503 } });

    const result = await service.capture(LANDING);

    expect(result.ok && result.bundle.pages.map(capturedPage => capturedPage.url)).toEqual([LANDING, available]);
    expect(page.evaluated).toHaveLength(2);
  });

  it('discards content when the page changes while it is being read', async () => {
    const { page, service } = capture({});
    const evaluate = page.evaluate.bind(page);
    page.evaluate = async expression => {
      const probe = await evaluate(expression);
      if (expression.includes('document.documentElement')) page.url = `${LANDING}login`;
      return probe;
    };

    expect(await service.capture(LANDING)).toMatchObject({ ok: false, kind: 'failed' });
    expect(page.shots).toBe(0);
  });

  it('gives the not-signed-in result for a landing page that is mostly a password form', async () => {
    const { page, service } = capture({ [LANDING]: { passwordFields: 1, textChars: 200 } });

    expect(await service.capture(LANDING)).toMatchObject({ ok: false, kind: 'not-signed-in' });
    expect(page.scrolls).toEqual([]);
  });

  it('stops every load and closes its page when cancelled mid-capture', async () => {
    const { page, service } = capture({
      [LANDING]: { links: linked(3) },
      'https://app.example.com/p1': { hang: true },
    });
    const controller = new AbortController();
    const navigate = page.navigate.bind(page);
    page.navigate = async url => {
      if (url !== LANDING) queueMicrotask(() => controller.abort());
      return navigate(url);
    };

    const result = await service.capture(LANDING, controller.signal);

    expect(result).toMatchObject({ ok: false, kind: 'cancelled' });
    expect(page.loads).toEqual([LANDING, 'https://app.example.com/p1']);
    expect(page.stops).toBeGreaterThan(0);
    expect(page.closed).toBe(1);
  });

  it('opens no page when cancelled before it starts', async () => {
    const open = vi.fn(() => new FakePage({}));
    const controller = new AbortController();
    controller.abort();

    expect(await new BobSignedInCapture(open).capture(LANDING, controller.signal)).toMatchObject({ kind: 'cancelled' });
    expect(open).not.toHaveBeenCalled();
  });

  it('closes the page when cancelled during the network wait', async () => {
    const { page, service } = capture({});
    const controller = new AbortController();
    page.settle = async () => {
      controller.abort();
      throw new Error('Work was stopped');
    };

    expect(await service.capture(LANDING, controller.signal)).toMatchObject({ ok: false, kind: 'cancelled' });
    expect(page.evaluated).toEqual([]);
    expect(page.closed).toBe(1);
  });

  it('reads the document without querying browser state and returns only the capture fields', async () => {
    const { page, service } = capture({});
    const html = '<html><body>Fixture dashboard</body></html>';
    const readCookie = vi.fn(() => 'fixture-cookie-value');
    const document = {
      documentElement: { outerHTML: html },
      body: { innerText: 'Fixture dashboard' },
      querySelectorAll: () => [],
      get cookie() {
        return readCookie();
      },
    };
    page.evaluate = async expression => runInNewContext(expression, { document }) as unknown;

    const result = await service.capture(LANDING);

    if (!result.ok) throw new Error(result.error);
    expect(Object.keys(result.bundle).sort()).toEqual(['capturedAt', 'landingUrl', 'pages']);
    expect(Object.keys(result.bundle.pages[0]).sort()).toEqual(['html', 'markdown', 'redirects', 'truncated', 'url']);
    expect(result.bundle.pages[0].html).toBe(html);
    expect(readCookie).not.toHaveBeenCalled();
  });

  it('leaves browser element refs out of the captured HTML', async () => {
    const { page, service } = capture({});
    const document = {
      documentElement: { outerHTML: '<html><body><button data-b4m-ref="12">Reject all</button></body></html>' },
      body: { innerText: 'Reject all' },
      querySelectorAll: () => [],
    };
    page.evaluate = async expression => runInNewContext(expression, { document }) as unknown;

    const result = await service.capture(LANDING);

    if (!result.ok) throw new Error(result.error);
    expect(result.bundle.pages[0].html).toBe('<html><body><button>Reject all</button></body></html>');
  });

  it.each([
    ['visible text', { text: `# Home\n${SESSION_COOKIE}` }],
    ['a resolved address', { landsOn: `${LANDING}page?id=${SESSION_COOKIE}` }],
    ['a redirect', { hops: [`${LANDING}redirect?id=${SESSION_COOKIE}`] }],
    ['a candidate link', { links: [`${LANDING}page?id=${SESSION_COOKIE}`] }],
    ['a Markdown label', { text: `[1] link "${SESSION_COOKIE.replace('-', '\\u002d')}" -> /docs` }],
  ] satisfies Array<[string, FakeSite]>)(
    'refuses a capture when a synthetic marker appears in %s',
    async (_name, site) => {
      const { page, service } = capture({ [LANDING]: site });

      expect(await service.capture(LANDING)).toEqual({
        ok: false,
        kind: 'failed',
        error: 'The page contains session data and cannot be captured.',
      });
      expect(page.shots).toBe(0);
      expect(page.closed).toBe(1);
    }
  );

  it('discards previous captures if a later page detects a marker in the landing address', async () => {
    const landing = `${LANDING}?id=${SESSION_COOKIE}`;
    const [next] = linked(1);
    const { page, service } = capture({ [landing]: { links: [next] } });
    page.hasCookieEcho.mockImplementationOnce(async () => false);

    const result = await service.capture(landing);

    expect(result).toMatchObject({ ok: false, kind: 'failed' });
    expect(JSON.stringify(result)).not.toContain(SESSION_COOKIE);
    expect(page.loads).toEqual([landing, next]);
    expect(page.shots).toBe(1);
    expect(page.closed).toBe(1);
  });

  const FORMS_VALUE = 'fixture <a&"b> value';

  it.each([
    ['raw', FORMS_VALUE],
    ['URL-encoded', encodeURIComponent(FORMS_VALUE)],
    ['HTML-escaped text', 'fixture &lt;a&amp;"b&gt; value'],
    ['HTML-escaped attribute', 'fixture &lt;a&amp;&quot;b&gt; value'],
  ])('stores HTML with a %s cookie value redacted', async (_name, form) => {
    const { page, service } = capture({ [LANDING]: { html: `<main data-a="${form}">${form}</main>` } });
    page.cookies = [FORMS_VALUE];

    const result = await service.capture(LANDING);

    if (!result.ok) throw new Error(result.error);
    expect(result.bundle.pages[0].html).toBe('<main data-a="[redacted]">[redacted]</main>');
    expect(result.bundle.pages[0].truncated).toBe(false);
  });

  it.each([
    ['URL-decoded', 'fixture%2Fa%26b', 'fixture/a&b'],
    ['lowercase percent-encoded', 'fixture/a&b', 'fixture%2fa%26b'],
    ['JSON-escaped quote', 'fixture"a"b', String.raw`fixture\"a\"b`],
    ['JSON-escaped slash', 'fixture/a/b', String.raw`fixture\/a\/b`],
    ['JSON unicode-escaped', 'fixture<a&b', String.raw`fixture\u003ca\u0026b`],
    ['JSON uppercase unicode-escaped', 'fixture<a&b', String.raw`fixture\u003Ca\u0026b`],
    ['JSON unicode- and slash-escaped', 'fixture/a&b', String.raw`fixture\/a\u0026b`],
    ['JSON-escaped URL-decoded', 'fixture%2Fa%26b', String.raw`fixture\/a\u0026b`],
  ])('covers a %s cookie value in the redaction and the check', (_name, value, form) => {
    expect(includesCookieValue([`<i>${form}</i>`], value)).toBe(true);
    expect(redactCookieValues(`<i>${form}</i>`, [value])).toBe('<i>[redacted]</i>');
  });

  it('keeps a value whose URL-decoded form is too short, and accepts one that cannot be decoded', () => {
    expect(redactCookieValues('<i>a/b/c</i>', ['a%2Fb%2Fc'])).toBe('<i>a/b/c</i>');
    expect(redactCookieValues('<i>fixture-100%</i>', ['fixture-100%'])).toBe('<i>[redacted]</i>');
  });

  it.each([
    ['a value inside another', ['fixture-inner', 'outer-fixture-inner-end'], '<i>outer-fixture-inner-end</i>'],
    ['values that share characters', ['fixture-left-mid', 'left-mid-fixture'], '<i>fixture-left-mid-fixture</i>'],
  ])('leaves no remainder of %s', async (_name, cookies, html) => {
    const { page, service } = capture({ [LANDING]: { html } });
    page.cookies = cookies;

    const result = await service.capture(LANDING);

    if (!result.ok) throw new Error(result.error);
    expect(result.bundle.pages[0].html).toBe('<i>[redacted]</i>');
  });

  it('redacts a value the HTML limit cut short and still marks the page truncated', async () => {
    const { service } = capture({ [LANDING]: { html: `<i>${SESSION_COOKIE.slice(0, 12)}` } }, { htmlChars: 14 });

    const result = await service.capture(LANDING);

    if (!result.ok) throw new Error(result.error);
    expect(result.bundle.pages[0]).toMatchObject({ html: '<i>[redacted]', truncated: true });
  });

  it('redacts an earlier page when its value becomes a cookie later', async () => {
    const later = 'fixture-later-value';
    const [next] = linked(1);
    const { page, service } = capture({ [LANDING]: { html: `<i>${later}</i>`, links: [next] } });
    const navigate = page.navigate.bind(page);
    page.navigate = async url => {
      if (url === next) page.cookies = [later];
      return navigate(url);
    };

    const result = await service.capture(LANDING);

    if (!result.ok) throw new Error(result.error);
    expect(result.bundle.pages).toHaveLength(2);
    expect(JSON.stringify(result.bundle)).not.toContain(later);
  });

  it('refuses a value in visible text the snapshot does not hold', async () => {
    const { page, service } = capture({});
    const evaluate = page.evaluate.bind(page);
    page.evaluate = async expression => {
      const probe = (await evaluate(expression)) as object;
      return { ...probe, text: SESSION_COOKIE };
    };

    expect(await service.capture(LANDING)).toMatchObject({
      ok: false,
      error: 'The page contains session data and cannot be captured.',
    });
    expect(page.shots).toBe(0);
  });

  it.each([
    ['value', { value: SESSION_COOKIE, placeholder: '' }],
    ['placeholder', { value: '', placeholder: SESSION_COOKIE }],
  ])('refuses a value shown as a form field %s', async (_name, field) => {
    const { page, service } = capture({});
    const document = {
      documentElement: { outerHTML: '<html></html>' },
      body: { innerText: 'Fixture' },
      querySelectorAll: (selector: string) =>
        selector.includes('textarea') ? [{ ...field, getClientRects: () => [{}] }] : [],
    };
    page.evaluate = async expression => runInNewContext(expression, { document }) as unknown;

    expect(await service.capture(LANDING)).toMatchObject({
      ok: false,
      error: 'The page contains session data and cannot be captured.',
    });
    expect(page.shots).toBe(0);
  });

  it.each([
    ['checkbox', true],
    ['radio', true],
    ['text', false],
  ])('reads a page whose %s input holds a cookie value: %s', async (type, readable) => {
    const { page, service } = capture({});
    const input = `<input type="${type}" value="${SESSION_COOKIE}">`;
    const dom = new JSDOM(input).window.document;
    // jsdom has no layout or innerText, so it only matches the selectors.
    const document = {
      documentElement: { outerHTML: `<html>${input}</html>` },
      body: { innerText: 'Fixture' },
      querySelectorAll: (selector: string) =>
        Array.from(dom.querySelectorAll(selector), () => ({ value: SESSION_COOKIE, getClientRects: () => [{}] })),
    };
    page.evaluate = async expression => runInNewContext(expression, { document }) as unknown;

    const result = await service.capture(LANDING);

    expect(result.ok).toBe(readable);
    expect(JSON.stringify(result)).not.toContain(SESSION_COOKIE);
  });

  it('refuses a value visible on an earlier page once it becomes a cookie', async () => {
    const later = 'fixture-later-value';
    const [next] = linked(1);
    const { page, service } = capture({ [LANDING]: { links: [next] } });
    const evaluate = page.evaluate.bind(page);
    page.evaluate = async expression => {
      const probe = (await evaluate(expression)) as object;
      return page.url === LANDING ? { ...probe, text: later } : probe;
    };
    const navigate = page.navigate.bind(page);
    page.navigate = async url => {
      if (url === next) page.cookies = [later];
      return navigate(url);
    };

    expect(await service.capture(LANDING)).toMatchObject({
      ok: false,
      error: 'The page contains session data and cannot be captured.',
    });
  });

  it('keeps short cookie values', async () => {
    const { page, service } = capture({ [LANDING]: { html: '<html lang="en-US"></html>' } });
    page.cookies = ['en-US'];

    const result = await service.capture(LANDING);

    expect(result.ok && result.bundle.pages[0].html).toBe('<html lang="en-US"></html>');
  });

  it('fails safely when cookies cannot be read for redaction', async () => {
    const { page, service } = capture({});
    page.redactCookies.mockRejectedValueOnce(new Error(SESSION_COOKIE));

    expect(await service.capture(LANDING)).toEqual({
      ok: false,
      kind: 'failed',
      error: 'The page could not be checked for session data.',
    });
    expect(page.shots).toBe(0);
    expect(page.closed).toBe(1);
  });

  it('fails safely when the echo check fails', async () => {
    const { page, service } = capture({});
    page.hasCookieEcho.mockRejectedValueOnce(new Error(SESSION_COOKIE));

    expect(await service.capture(LANDING)).toEqual({
      ok: false,
      kind: 'failed',
      error: 'The page could not be checked for session data.',
    });
    expect(page.shots).toBe(0);
    expect(page.closed).toBe(1);
  });

  it.each(['/settings/sso', '/oauth/authorize'])(
    'refuses an ambiguous sign-in path %s before the echo check',
    async path => {
      const { page, service } = capture({ [LANDING]: { landsOn: new URL(path, LANDING).href } });

      expect(await service.capture(LANDING)).toMatchObject({ ok: false, kind: 'not-signed-in' });
      expect(page.hasCookieEcho).not.toHaveBeenCalled();
      expect(page.shots).toBe(0);
    }
  );

  it('refuses an address the server does not read, without opening a page', async () => {
    const open = vi.fn(() => new FakePage({}));
    for (const url of ['file:///etc/passwd', 'https://app.example.com:8443/', 'localhost', '10.0.0.1', '']) {
      expect(await new BobSignedInCapture(open).capture(url)).toMatchObject({ ok: false, kind: 'failed' });
    }
    expect(open).not.toHaveBeenCalled();
  });
});

describe('crawlLinks', () => {
  it('keeps same-site pages once, and never a sign-out, sign-in, file or other-site link', () => {
    const landing = new URL(LANDING);
    const links = [
      'https://app.example.com/billing#top',
      'https://www.app.example.com/team',
      'https://app.example.com/billing',
      'https://app.example.com/logout',
      'https://app.example.com/users/sign_out',
      'https://app.example.com/index.php?action=log%6fut',
      'https://app.example.com/index.php?sign_out=1',
      'https://fixture@app.example.com/',
      'https://app.example.com/login',
      'https://app.example.com/auth/callback',
      'https://app.example.com/report.pdf',
      'http://app.example.com/plain',
      'https://other.example.org/',
      'mailto:help@example.com',
      LANDING,
    ];

    expect(crawlLinks(links, landing, new Set([LANDING]))).toEqual([
      'https://app.example.com/billing',
      'https://www.app.example.com/team',
    ]);
  });
});

describe('landingUrlOf', () => {
  it('reads a bare host as https', () => {
    expect(landingUrlOf('app.example.com/x')?.href).toBe('https://app.example.com/x');
  });
});

describe('snapshotMarkdown', () => {
  it('keeps text and links, and drops form fields and landmarks', () => {
    const text = [
      '# Title',
      '<dialog>',
      '  Body text',
      '  [3] link "Docs [beta]" -> /docs',
      '  [4] button "Save"',
      '  [5] input[password] "Password"',
      '  [6] link "Mail" -> mailto:a@b.c',
    ].join('\n');

    expect(snapshotMarkdown(text, 'https://app.example.com/home')).toBe(
      '# Title\nBody text\n[Docs beta](https://app.example.com/docs)\nSave\nMail'
    );
  });
});
