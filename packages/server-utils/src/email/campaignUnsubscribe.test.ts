import { describe, it, expect } from 'vitest';
import { MailHeadersSchema } from '../utils/mailer/mailHeaders';
import {
  CAMPAIGN_ONE_CLICK_UNSUBSCRIBE_API_PATH,
  campaignUnsubscribeHeaders,
  campaignUnsubscribePageUrl,
} from './campaignUnsubscribe';

describe('campaignUnsubscribeHeaders', () => {
  it('points List-Unsubscribe at the one-click endpoint with the token in the query', () => {
    const headers = campaignUnsubscribeHeaders('https://app.example.com', 'tok-1');
    expect(headers).toEqual({
      'List-Unsubscribe': `<https://app.example.com${CAMPAIGN_ONE_CLICK_UNSUBSCRIBE_API_PATH}?token=tok-1>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    });
  });

  it('adds a mailto target only when one is given', () => {
    const headers = campaignUnsubscribeHeaders('https://app.example.com', 'tok-1', {
      mailto: 'unsubscribe@example.com',
    });
    expect(headers['List-Unsubscribe']).toBe(
      `<https://app.example.com${CAMPAIGN_ONE_CLICK_UNSUBSCRIBE_API_PATH}?token=tok-1>, ` +
        '<mailto:unsubscribe@example.com?subject=unsubscribe>'
    );
  });

  it('encodes the token so it cannot break out of the target', () => {
    const headers = campaignUnsubscribeHeaders('https://app.example.com', 'a b>,<x');
    expect(headers['List-Unsubscribe']).toContain('?token=a%20b%3E%2C%3Cx>');
  });

  it.each([
    ['without a mailto', {}],
    ['with a mailto', { mailto: 'unsubscribe@example.com' }],
  ])('passes the mailer header allowlist %s', (_label, options) => {
    const headers = campaignUnsubscribeHeaders('https://app.example.com', 'tok-1', options);
    expect(MailHeadersSchema.safeParse(headers).success).toBe(true);
  });

  it('keeps the page link token in the fragment', () => {
    expect(campaignUnsubscribePageUrl('https://app.example.com', 'tok-1')).toBe(
      'https://app.example.com/email/unsubscribe#token=tok-1'
    );
  });
});
