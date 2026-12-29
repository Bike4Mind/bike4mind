import { describe, expect, it, vi } from 'vitest';
import { NewsletterIssueSchema } from '@bike4mind/common';
import { SAMPLE_ISSUE } from './__fixtures__/sampleIssue';
import { authorNewsletter } from './author';

vi.mock('../../utils/config', () => ({ Config: {} }));

const issue = (signoff?: { text?: string; name?: string; role?: string }) =>
  NewsletterIssueSchema.parse({ ...SAMPLE_ISSUE, signoff });
const JANE = { name: 'Jane Roe', email: 'jane@example.com' };
const codes = (result: ReturnType<typeof authorNewsletter>) => result.problems.map(p => `${p.severity}:${p.code}`);

describe('authorNewsletter sender', () => {
  it('sends as the author at the app, with replies to the author', () => {
    const result = authorNewsletter(issue(), JANE, 'Acme');
    expect(result.sender).toEqual({ fromName: 'Jane Roe at Acme', replyTo: 'jane@example.com' });
    expect(result.problems).toEqual([]);
  });

  it.each([undefined, '', '  '])('uses the name alone when the app name is %j', app => {
    expect(authorNewsletter(issue(), JANE, app).sender.fromName).toBe('Jane Roe');
  });

  it.each([null, undefined, '', '   ', 'jane@example.com', 'Jane <x>', 'Jane\r\nBcc: x', 'J'.repeat(95)])(
    'leaves the sender name and sign-off alone for an unusable name (%j)',
    name => {
      const result = authorNewsletter(issue(), { ...JANE, name }, 'Acme');
      expect(result.sender).toEqual({ replyTo: 'jane@example.com' });
      expect(codes(result)).toEqual(['warning:sender_name_unavailable']);
      expect(result.issue.signoff?.name).toBeUndefined();
    }
  );

  it('accepts a sender name of exactly 100 characters', () => {
    const name = 'J'.repeat(100 - ' at Acme'.length);
    expect(authorNewsletter(issue(), { ...JANE, name }, 'Acme').sender.fromName).toHaveLength(100);
  });

  it.each([null, undefined, '', 'not an address', 'a@example.com, b@example.com', 'Jane <jane@example.com>'])(
    'leaves the reply-to unset for an unusable address (%j)',
    email => {
      const result = authorNewsletter(issue(), { ...JANE, email }, 'Acme');
      expect(result.sender).toEqual({ fromName: 'Jane Roe at Acme' });
      expect(codes(result)).toEqual(['warning:reply_to_unavailable']);
    }
  );
});

describe('authorNewsletter sign-off', () => {
  it('signs an unsigned issue as the author and keeps the authored text and role', () => {
    const { issue: signed } = authorNewsletter(issue({ text: 'Thanks.', role: 'Editor' }), JANE, 'Acme');
    expect(signed.signoff).toEqual({ text: 'Thanks.', name: 'Jane Roe', role: 'Editor' });
    expect(authorNewsletter(issue({ name: '  ' }), JANE, 'Acme').issue.signoff?.name).toBe('Jane Roe');
  });

  it.each(['Jane Roe', '  jane   ROE ', '**Jane Roe**'])('accepts the same person written as %j', name => {
    const result = authorNewsletter(issue({ name }), JANE, 'Acme');
    expect(result.problems).toEqual([]);
    expect(result.issue.signoff?.name).toBe(name);
  });

  it('treats composed and decomposed accents as the same name', () => {
    const result = authorNewsletter(issue({ name: 'Zoe\u0301' }), { ...JANE, name: 'Zo\u00e9' }, 'Acme');
    expect(result.problems).toEqual([]);
  });

  it('reports a sign-off by someone else as an error', () => {
    expect(codes(authorNewsletter(issue({ name: 'John Doe' }), JANE, 'Acme'))).toEqual(['error:signoff_mismatch']);
  });

  it('refuses a supplied sign-off name when the account has no name to match', () => {
    expect(codes(authorNewsletter(issue({ name: 'Jane Roe' }), { email: JANE.email }, 'Acme'))).toContain(
      'error:signoff_mismatch'
    );
  });
});
