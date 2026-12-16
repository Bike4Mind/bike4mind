import { describe, expect, it } from 'vitest';
import { MailHeadersSchema } from './mailHeaders';

const url = '<https://app.example.test/api/email/lake-digest/one-click?token=abc>';

describe('MailHeadersSchema', () => {
  it('accepts one-click List-Unsubscribe headers', () => {
    const headers = { 'List-Unsubscribe': url, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' };
    expect(MailHeadersSchema.parse(headers)).toEqual(headers);
    expect(MailHeadersSchema.parse({ 'List-Unsubscribe': `${url}, <mailto:u@example.test>` })).toBeTruthy();
  });

  it('rejects any other header', () => {
    expect(MailHeadersSchema.safeParse({ 'List-Unsubscribe': url, Bcc: 'x@example.test' }).success).toBe(false);
  });

  it('rejects a value that could inject a header line or is not a bracketed target', () => {
    const values = [
      `${url}\r\nBcc: x@example.test`,
      '<https://a\r\nBcc: x@example.test>',
      '<https://a\nb>',
      'https://no-brackets.test',
      '<a b>',
      '',
    ];
    for (const value of values) {
      expect(MailHeadersSchema.safeParse({ 'List-Unsubscribe': value }).success).toBe(false);
    }
    expect(MailHeadersSchema.safeParse({ 'List-Unsubscribe': url, 'List-Unsubscribe-Post': 'other' }).success).toBe(
      false
    );
  });
});
