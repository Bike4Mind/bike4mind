import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMocks } from 'node-mocks-http';
import type { OfficialFeed } from '@server/services/publish/officialFeed';

const refs = vi.hoisted(() => ({ load: vi.fn(), baseApiOptions: undefined as unknown }));
vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: (options: unknown) => {
    refs.baseApiOptions = options;
    return { get: (fn: unknown) => fn };
  },
}));
vi.mock('@server/services/publish/officialFeed', () => ({ loadOfficialFeed: refs.load }));

import handler from '../[...path]';

const POST = {
  path: '/p/o/org1/hello',
  title: 'Fish & <Chips>',
  description: 'All "about" it',
  authorName: 'Ada <A>',
  publishedAt: new Date('2026-12-15T23:30:00.000Z'),
};
const FEED: OfficialFeed = {
  slug: 'acme',
  organizationName: 'Acme & Co',
  page: 1,
  hasOlder: false,
  posts: [POST, { ...POST, path: '/p/o/org1/older', title: 'Older', description: undefined, authorName: undefined }],
};

async function get(path: string[], accept = 'text/html') {
  const { req, res } = createMocks({ method: 'GET', query: { path }, headers: { accept, host: 'localhost:3000' } });
  await (handler as unknown as (req: unknown, res: unknown) => Promise<void>)(req, res);
  return { status: res._getStatusCode(), body: String(res._getData()), header: (name: string) => res.getHeader(name) };
}
const page = async (over: Partial<OfficialFeed> = {}, path = ['acme']) => {
  refs.load.mockResolvedValue({ ...FEED, ...over });
  return get(path);
};

beforeEach(() => {
  refs.load.mockReset().mockResolvedValue(FEED);
});

describe('GET /o/{slug}', () => {
  it('needs no sign-in', () => {
    expect(refs.baseApiOptions).toEqual({ auth: false });
  });

  it('serves the newest post large and the rest as a list, with everything escaped', async () => {
    const { status, body, header } = await get(['acme']);
    expect(status).toBe(200);
    expect(refs.load).toHaveBeenCalledWith('acme', 1);
    expect(header('Content-Type')).toBe('text/html; charset=utf-8');
    expect(body).toContain('<title>Acme &amp; Co - Posts</title>');
    expect(body).toMatch(/class="lead" href="\/p\/o\/org1\/hello"[^>]*><h2>Fish &amp; &lt;Chips&gt;<\/h2>/);
    expect(body).toContain('by <b>Ada &lt;A&gt;</b>');
    expect(body.match(/data-testid="org-feed-post"/g)).toHaveLength(1);
    expect(body).toContain('aria-label="Verified organization"');
    expect(body).toContain('<h1>Acme &amp; <span class="last">Co<svg');
    // Dates are UTC, so every reader and the cache agree on the day.
    expect(body).toContain('<time datetime="2026-12-15T23:30:00.000Z">Dec 15, 2026</time>');
    expect(body).not.toContain('<Chips>');
  });

  it('runs no script and stays briefly cached', async () => {
    const { body, header } = await get(['acme']);
    expect(body).not.toContain('<script');
    expect(header('Content-Security-Policy')).toContain("default-src 'none'");
    expect(header('Content-Security-Policy')).not.toContain('script-src');
    expect(header('Cache-Control')).toBe('public, max-age=0, s-maxage=30');
  });

  it('points search engines and feed readers at the right addresses', async () => {
    const { body } = await page({ page: 2 }, ['acme', 'page', '2']);
    expect(body).toMatch(/<link rel="canonical" href="https?:\/\/[^"]+\/o\/acme\/page\/2">/);
    expect(body).toMatch(/<link rel="alternate" type="application\/rss\+xml"[^>]+\/o\/acme\/feed\.xml">/);
  });

  it('allows the logo origin only when the logo is on another one', async () => {
    const remote = await page({ logoUrl: 'https://files.example.com/a.png' });
    expect(remote.header('Content-Security-Policy')).toMatch(/img-src [^;]*https:\/\/files\.example\.com/);
    expect(remote.body).toContain('<img class="logo" src="https://files.example.com/a.png" alt="">');
    expect((await page({ logoUrl: '/files/a.png' })).body).toMatch(
      /og:image" content="https?:\/\/[^"]+\/files\/a\.png"/
    );
  });

  it('links to newer and older posts only where there are some', async () => {
    expect((await page()).body).not.toContain('aria-label="Posts"');
    const first = (await page({ hasOlder: true })).body;
    expect(first).toContain('href="/o/acme/page/2"');
    expect(first).not.toContain('Newer posts');
    const second = (await page({ page: 2 }, ['acme', 'page', '2'])).body;
    expect(second).toContain('href="/o/acme">&larr; Newer posts');
    expect(second).not.toContain('Older posts');
    expect(second).not.toContain('class="lead"');
  });

  it('says so when there are no posts yet', async () => {
    const { status, body } = await page({ posts: [] });
    expect(status).toBe(200);
    expect(body).toContain('No posts yet');
    expect(body).toContain('New posts from Acme &amp; Co will appear here.');
  });

  it('answers a missing feed with the shared not-found page', async () => {
    refs.load.mockResolvedValue(null);
    const html = await get(['nobody']);
    expect(html.status).toBe(404);
    expect(html.body).toContain('data-testid="publish-not-found"');
    expect(html.header('Cache-Control')).toBe('no-store');
    expect((await get(['nobody'], 'application/json')).body).toContain('Not found');
  });

  it.each([
    [['acme', 'page', '0']],
    [['acme', 'page', '1e3']],
    [['acme', 'page', '12345']],
    [['acme', 'nope']],
    [['acme', 'page']],
  ])('rejects the address %j without a lookup', async path => {
    expect((await get(path)).status).toBe(404);
    expect(refs.load).not.toHaveBeenCalled();
  });
});

describe('GET /o/{slug}/feed.xml', () => {
  it('serves well-formed RSS with absolute links', async () => {
    refs.load.mockResolvedValue({ ...FEED, posts: [{ ...POST, title: 'Bell \u0007 & <b>' }, FEED.posts[1]] });
    const { status, body, header } = await get(['acme', 'feed.xml']);
    expect(status).toBe(200);
    expect(header('Content-Type')).toBe('application/rss+xml; charset=utf-8');
    const { JSDOM } = await import('jsdom');
    const xml = new JSDOM(body, { contentType: 'text/xml' }).window.document;
    const items = [...xml.querySelectorAll('item')];
    expect(items).toHaveLength(2);
    expect(items[0].querySelector('title')?.textContent).toBe('Bell  & <b>');
    expect(items[0].querySelector('link')?.textContent).toMatch(/^https?:\/\/.+\/p\/o\/org1\/hello$/);
    expect(items[0].querySelector('pubDate')?.textContent).toBe('Tue, 15 Dec 2026 23:30:00 GMT');
    expect(items[1].querySelector('description')).toBeNull();
  });
});
