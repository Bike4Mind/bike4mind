import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ session: { fromPartition: vi.fn() } }));
vi.mock('../chat/browser/BrowserManager', () => ({ ElectronPage: class {} }));
vi.mock('../chat/browser/hardenedSession', () => ({ hardenSession: (s: unknown) => s }));

import {
  BobSignedInCapture,
  bobCaptureSizes,
  crawlLinks,
  landingUrlOf,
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
}

const SESSION_COOKIE = 'fixture-session-value';

class FakePage implements BobCapturePage {
  url = '';
  private chain: string[] = [];
  readonly loads: string[] = [];
  readonly evaluated: string[] = [];
  stops = 0;
  closed = 0;
  shots = 0;

  constructor(private readonly sites: Record<string, FakeSite>) {}

  private site(): FakeSite {
    return this.sites[this.url] ?? {};
  }

  async navigate(url: string): Promise<unknown> {
    if (this.closed) throw new Error('closed');
    this.loads.push(url);
    const site = this.sites[url] ?? {};
    if (site.loadError) throw new Error('Test navigation error');
    if (site.hang) return new Promise(() => undefined);
    this.url = site.landsOn ?? url;
    this.chain = [url, ...(site.hops ?? []), this.url];
    return { url: this.url };
  }
  hops = () => [...this.chain];
  currentUrl = () => this.url;
  httpStatus = () => this.site().status ?? 200;
  /** What the session holds; a capture must never carry it out. */
  cookieValues = async () => [SESSION_COOKIE, 'en'];
  settle = async () => undefined;
  async snapshot() {
    return { text: this.site().text ?? `# Page ${this.url}`, truncated: false };
  }
  async evaluate(expression: string): Promise<unknown> {
    this.evaluated.push(expression);
    const site = this.site();
    return {
      html: site.html ?? `<html><body>${this.url}</body></html>`,
      links: site.links ?? [],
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

function capture(sites: Record<string, FakeSite>, limits = {}) {
  const page = new FakePage(sites);
  return { page, service: new BobSignedInCapture(() => page, limits) };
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
    expect(bobCaptureSizes(result.bundle, result.screenshots).pages).toHaveLength(2);
    expect(page.closed).toBe(1);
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
      page.url = `${LANDING}login`;
      return probe;
    };

    expect(await service.capture(LANDING)).toMatchObject({ ok: false, kind: 'failed' });
    expect(page.shots).toBe(0);
  });

  it('gives the not-signed-in result for a landing page that is mostly a password form', async () => {
    const { service } = capture({ [LANDING]: { passwordFields: 1, textChars: 200 } });

    expect(await service.capture(LANDING)).toMatchObject({ ok: false, kind: 'not-signed-in' });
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

  it('strips session cookie values the page echoes into its text or HTML', async () => {
    const { service } = capture({
      [LANDING]: {
        text: `# Home\ntoken ${SESSION_COOKIE}`,
        html: `<html><body><input type=hidden value="${SESSION_COOKIE}"></body></html>`,
      },
    });

    const result = await service.capture(LANDING);

    if (!result.ok) throw new Error(result.error);
    expect(result.bundle.pages[0].markdown).toBe('# Home\ntoken [removed]');
    expect(result.bundle.pages[0].html).toContain('value="[removed]"');
    expect(JSON.stringify(result.bundle)).not.toContain(SESSION_COOKIE);
  });

  it('reads a full page whose path only sounds like sign-in', async () => {
    const { service } = capture({ [LANDING]: { landsOn: 'https://app.example.com/settings/sso' } });

    expect(await service.capture(LANDING)).toMatchObject({ ok: true });
  });

  it('treats a sign-in-sounding path with a password field as a sign-in page', async () => {
    const landsOn = 'https://app.example.com/oauth/authorize';
    const { service } = capture({ [LANDING]: { landsOn }, [landsOn]: { passwordFields: 1, textChars: 5_000 } });

    expect(await service.capture(LANDING)).toMatchObject({ ok: false, kind: 'not-signed-in' });
  });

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
