import { describe, expect, it } from 'vitest';
import { maskExternalAddress, redactAttemptForAgent, redactJobAddresses } from './campaignRedaction';

const staffDomains = ['staff.example'];

describe('maskExternalAddress', () => {
  it('keeps a staff address and masks any other', () => {
    expect(maskExternalAddress('ann@staff.example', staffDomains)).toBe('ann@staff.example');
    expect(maskExternalAddress('bob@outside.example', staffDomains)).toBe('b***@outside.example');
  });
});

describe('redactJobAddresses', () => {
  it('masks external test and specific addresses and keeps the rest of the job', () => {
    const job = {
      id: 'job-1',
      testEmailAddresses: ['ann@staff.example', 'bob@outside.example'],
      recipientFilter: { allUsers: false, specificEmails: ['cy@outside.example'] },
    };

    expect(redactJobAddresses(job, staffDomains)).toEqual({
      id: 'job-1',
      testEmailAddresses: ['ann@staff.example', 'b***@outside.example'],
      recipientFilter: { allUsers: false, specificEmails: ['c***@outside.example'] },
    });
  });

  it('leaves a job with no stored addresses as it is', () => {
    const job = { id: 'job-1', recipientFilter: null };
    expect(redactJobAddresses(job, staffDomains)).toEqual(job);
  });
});

describe('redactAttemptForAgent', () => {
  it('masks the recipient and drops the tracking token and rendered body', () => {
    expect(
      redactAttemptForAgent(
        {
          id: 'a-1',
          recipientEmail: 'bob@outside.example',
          originalRecipient: 'cy@outside.example',
          trackingToken: 'secret',
          renderedHtml: '<p>Hi Bob</p>',
        },
        staffDomains
      )
    ).toEqual({ id: 'a-1', recipientEmail: 'b***@outside.example', originalRecipient: 'c***@outside.example' });
  });

  const personalised = {
    renderedSubject: 'This week, jane.doe',
    clickedLinks: ['https://example.com/?e=jane.doe@outside.example'],
    errorMessage: '550 <Jane.Doe@outside.example>: user jane.doe unknown',
  };

  it('drops the subject and links and masks the error text for an external recipient', () => {
    expect(
      redactAttemptForAgent({ recipientEmail: 'jane.doe@outside.example', ...personalised }, staffDomains)
    ).toEqual({
      recipientEmail: 'j***@outside.example',
      errorMessage: '550 <j***@outside.example>: user j*** unknown',
    });
  });

  it('does the same when only the original recipient is external', () => {
    const attempt = { recipientEmail: 'ann@staff.example', originalRecipient: 'jane.doe@outside.example' };
    expect(redactAttemptForAgent({ ...attempt, ...personalised }, staffDomains)).toEqual({
      recipientEmail: 'ann@staff.example',
      originalRecipient: 'j***@outside.example',
      errorMessage: '550 <j***@outside.example>: user j*** unknown',
    });
  });

  it.each([
    {
      name: 'a local part with regex characters',
      recipientEmail: 'jane+news@outside.example',
      errorMessage: '550 <jane+news@outside.example>: user unknown',
      expected: '550 <j***@outside.example>: user unknown',
    },
    {
      name: 'a one-letter local part, leaving longer words alone',
      recipientEmail: 'e@outside.example',
      errorMessage: '550 <e@outside.example>: mailbox unavailable',
      expected: '550 <e***@outside.example>: mailbox unavailable',
    },
  ])('masks $name in the error text', ({ recipientEmail, errorMessage, expected }) => {
    expect(redactAttemptForAgent({ recipientEmail, errorMessage }, staffDomains).errorMessage).toBe(expected);
  });

  it('keeps all three for a staff recipient', () => {
    const attempt = { recipientEmail: 'jane.doe@staff.example', ...personalised };
    expect(redactAttemptForAgent(attempt, staffDomains)).toEqual(attempt);
  });
});
