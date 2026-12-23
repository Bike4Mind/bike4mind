import { describe, it, expect } from 'vitest';
import { WEB_VERSION_TOKEN_PATTERN, webVersionDocument } from './campaignWebVersion';

describe('webVersionDocument', () => {
  const robots = '<meta name="robots" content="noindex">';

  it('adds the robots tag to the head of a full document', () => {
    expect(webVersionDocument('<html lang="en"><head><title>T</title></head><body>x</body></html>', 'S')).toBe(
      `<html lang="en"><head>${robots}<title>T</title></head><body>x</body></html>`
    );
  });

  it('adds a head to a document without one', () => {
    expect(webVersionDocument('<html><body>x</body></html>', 'S')).toBe(
      `<html><head>${robots}</head><body>x</body></html>`
    );
  });

  it('wraps a fragment in a document titled with the escaped subject', () => {
    const doc = webVersionDocument('<p>x</p>', 'A <b> & "c"');
    expect(doc).toContain(robots);
    expect(doc).toContain('<title>A &lt;b&gt; &amp; &quot;c&quot;</title>');
    expect(doc).toContain('<body><p>x</p></body>');
  });
});

describe('WEB_VERSION_TOKEN_PATTERN', () => {
  it.each([
    ['AbCdEfGhIjKlMnOpQrStU-', true],
    ['AbCdEfGhIjKlMnOpQrStU', false],
    ['AbCdEfGhIjKlMnOpQrStU+', false],
    ['{"$ne":null}', false],
  ])('%s -> %s', (token, ok) => {
    expect(WEB_VERSION_TOKEN_PATTERN.test(token)).toBe(ok);
  });
});
