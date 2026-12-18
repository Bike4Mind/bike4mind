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
});
