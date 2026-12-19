import { describe, expect, it } from 'vitest';
import { wrapLinksForTracking } from './trackedLinks';

const BASE = 'https://app.example.com';
const TOKEN = '6f1c2d3e-0000-4000-8000-000000000001';

/** The URL a reader lands on: the redirect's `url` parameter, read from the href as a browser reads it. */
function landingUrls(html: string): string[] {
  return [...html.matchAll(/href="([^"]*)"/g)].map(([, href]) => {
    const link = new URL(href.replace(/&amp;/g, '&'));
    expect(link.pathname).toBe(`/api/email/track/click/${TOKEN}`);
    return link.searchParams.get('url') ?? '';
  });
}

describe('wrapLinksForTracking', () => {
  it('sends the reader to the decoded URL with every query parameter kept', () => {
    const html =
      '<a href="https://app.bike4mind.com/?utm_source=newsletter&amp;utm_medium=email&amp;utm_campaign=b4m-a-2026-12&amp;utm_content=cta">Open</a>';
    const [landing] = landingUrls(wrapLinksForTracking(html, TOKEN, BASE));
    expect(landing).toBe(
      'https://app.bike4mind.com/?utm_source=newsletter&utm_medium=email&utm_campaign=b4m-a-2026-12&utm_content=cta'
    );
    expect(Object.fromEntries(new URL(landing).searchParams)).toEqual({
      utm_source: 'newsletter',
      utm_medium: 'email',
      utm_campaign: 'b4m-a-2026-12',
      utm_content: 'cta',
    });
  });

  it('decodes numeric entities and handles single-quoted and unquoted hrefs', () => {
    const html =
      "<a href='https://blog.example.org/post?a=1&#38;b=2'>x</a>" +
      '<a href=https://example.org/p?a=1&#x26;b=2>y</a>' +
      '<a href="https://example.org/plain?x=1&y=2">z</a>';
    expect(landingUrls(wrapLinksForTracking(html, TOKEN, BASE))).toEqual([
      'https://blog.example.org/post?a=1&b=2',
      'https://example.org/p?a=1&b=2',
      'https://example.org/plain?x=1&y=2',
    ]);
  });

  it('leaves unsubscribe, tracking, mailto and anchor links alone', () => {
    const html =
      '<a href="https://app.example.com/email/unsubscribe#token=t">u</a>' +
      '<a href="https://app.example.com/api/email/track/click/x?url=y">t</a>' +
      '<a href="mailto:hi@example.com">m</a><a href="#top">a</a>';
    expect(wrapLinksForTracking(html, TOKEN, BASE)).toBe(html);
  });
});
