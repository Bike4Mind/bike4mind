import { describe, expect, it } from 'vitest';
import { wrapLinksForTracking } from '@bike4mind/server-utils/utils/mailer/trackedLinks';
import { isIssuedTrackingLink } from './issuedTrackingLink';

const TOKEN = '6f1c2d3e-0000-4000-8000-000000000001';

describe('isIssuedTrackingLink', () => {
  it('accepts the decoded target of every link the campaign wrapper issued', () => {
    const html = wrapLinksForTracking(
      '<a href="https://app.example.com/?utm_source=newsletter&amp;utm_medium=email">a</a>' +
        "<a href='https://blog.example.org/post?x=1&#38;y=caf\u00e9#top'>b</a>",
      TOKEN,
      'https://app.example.com'
    );
    expect(isIssuedTrackingLink(html, TOKEN, 'https://app.example.com/?utm_source=newsletter&utm_medium=email')).toBe(
      true
    );
    expect(isIssuedTrackingLink(html, TOKEN, 'https://blog.example.org/post?x=1&y=caf\u00e9#top')).toBe(true);
  });

  it('rejects a target the issued HTML does not link to, including the entity-encoded form', () => {
    const html = wrapLinksForTracking('<a href="https://e.org/?a=1&amp;b=2">a</a>', TOKEN, 'https://app.example.com');
    expect(isIssuedTrackingLink(html, TOKEN, 'https://e.org/?a=1&amp;b=2')).toBe(false);
    expect(isIssuedTrackingLink(html, TOKEN, 'https://evil.example/')).toBe(false);
  });
});
