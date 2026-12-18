import { describe, expect, it } from 'vitest';
import { PUBLIC_SLUG_PATTERN } from './types';
import { UNFURL_PATH_PREFIX, productUnfurlTarget } from './productUnfurlEdge';

const SLACK = 'Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)';
const BROWSER = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0 Safari/537.36';

describe('productUnfurlTarget', () => {
  it('keeps its inlined slug pattern and prefix equal to the exported ones', () => {
    const source = productUnfurlTarget.toString();
    expect(source).toContain(PUBLIC_SLUG_PATTERN.source.replace(/^\^|\$$/g, ''));
    expect(source).toContain(UNFURL_PATH_PREFIX);
  });

  it.each([
    ['Slack', SLACK],
    ['X', 'Twitterbot/1.0'],
    ['Facebook', 'facebookexternalhit/1.1'],
    ['LinkedIn', 'LinkedInBot/1.0 (compatible; Mozilla/5.0)'],
    ['Discord', 'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)'],
    ['WhatsApp', 'WhatsApp/2.23.20.0'],
    ['Telegram', 'TelegramBot (like TwitterBot)'],
    ['Microsoft Teams', 'Mozilla/5.0 (Windows NT 6.1; WOW64) SkypeUriPreview Preview/0.5'],
    ['Mastodon', 'http.rb/5.1.1 (Mastodon/4.2.0; +https://mastodon.social/)'],
  ])('sends the %s unfurler to the stub', (_name, userAgent) => {
    expect(productUnfurlTarget('/products/example-app', userAgent)).toBe(`${UNFURL_PATH_PREFIX}example-app.html`);
  });

  it('accepts a trailing slash', () => {
    expect(productUnfurlTarget('/products/example-app/', SLACK)).toBe(`${UNFURL_PATH_PREFIX}example-app.html`);
  });

  it('leaves a browser on the page', () => {
    expect(productUnfurlTarget('/products/example-app', BROWSER)).toBeNull();
    expect(productUnfurlTarget('/products/example-app', '')).toBeNull();
  });

  it.each([
    '/products/..',
    '/products/../summary',
    '/products/Example-App',
    '/products/ex',
    '/products/example-app/x',
    '/products/example-app.html',
    '/incidents/k3v9q2m7xa',
    '/',
  ])('refuses %s', uri => {
    expect(productUnfurlTarget(uri, SLACK)).toBeNull();
  });
});
