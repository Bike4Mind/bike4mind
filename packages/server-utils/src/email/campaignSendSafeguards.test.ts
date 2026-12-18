import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EmailCategory } from '@bike4mind/common';

const { hasDeliveredToRealRecipients, resolveEligibleRecipients } = vi.hoisted(() => ({
  hasDeliveredToRealRecipients: vi.fn(),
  resolveEligibleRecipients: vi.fn(),
}));

vi.mock('@bike4mind/database/models/infra/email/EmailSendAttemptModel', () => ({
  emailSendAttemptRepository: { hasDeliveredToRealRecipients },
}));

vi.mock('./emailRecipients', async importOriginal => ({
  ...(await importOriginal<typeof import('./emailRecipients')>()),
  resolveEligibleRecipients,
}));

import { assertCampaignSendAllowed, assertScheduledCampaignSendAllowed } from './campaignSendSafeguards';
import { InternalStaffDomainsNotConfiguredError } from './emailRecipients';

const recipients = (...emails: string[]) => emails.map((email, index) => ({ id: `r${index}`, type: 'user', email }));

const manyOffStaff = (count: number) =>
  recipients('a@staff.example', ...Array.from({ length: count - 1 }, (_, i) => `u${i}@other.example`));

const baseInput = {
  jobId: 'job-1',
  category: EmailCategory.NEWSLETTER,
  testMode: false,
  confirmRecipientCount: undefined,
};

beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_INTERNAL_STAFF_DOMAINS', 'staff.example');
  hasDeliveredToRealRecipients.mockResolvedValue(false);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe('assertCampaignSendAllowed', () => {
  it('sends to the internal_staff segment without a typed count', async () => {
    resolveEligibleRecipients.mockResolvedValue(recipients('a@staff.example', 'b@staff.example'));

    await expect(assertCampaignSendAllowed({ ...baseInput, filter: { segment: 'internal_staff' } })).resolves.toEqual({
      recipientCount: 2,
      internalOnly: true,
    });
  });

  it('requires the typed count for a non-internal audience of 50 or more', async () => {
    resolveEligibleRecipients.mockResolvedValue(manyOffStaff(50));

    await expect(assertCampaignSendAllowed({ ...baseInput, filter: { allUsers: true } })).rejects.toThrow(
      'This audience has 50 recipients'
    );
    await expect(
      assertCampaignSendAllowed({ ...baseInput, filter: { allUsers: true }, confirmRecipientCount: 49 })
    ).rejects.toThrow('This audience has 50 recipients');
    await expect(
      assertCampaignSendAllowed({ ...baseInput, filter: { allUsers: true }, confirmRecipientCount: 50 })
    ).resolves.toEqual({ recipientCount: 50, internalOnly: false });
  });

  it('sends to a non-internal audience of 49 without a typed count', async () => {
    resolveEligibleRecipients.mockResolvedValue(manyOffStaff(49));

    await expect(assertCampaignSendAllowed({ ...baseInput, filter: { allUsers: true } })).resolves.toEqual({
      recipientCount: 49,
      internalOnly: false,
    });
  });

  it('treats hand-picked addresses off the staff domains as non-internal', async () => {
    resolveEligibleRecipients.mockResolvedValue(manyOffStaff(50));

    await expect(
      assertCampaignSendAllowed({ ...baseInput, filter: { specificEmails: ['c@other.example'] } })
    ).rejects.toThrow('This audience has 50 recipients');
  });

  it('judges explicit user ids by the addresses they resolve to', async () => {
    resolveEligibleRecipients.mockResolvedValue(manyOffStaff(50));

    await expect(
      assertCampaignSendAllowed({ ...baseInput, filter: { segment: 'internal_staff' }, userIds: ['u1'] })
    ).rejects.toThrow('This audience has 50 recipients');
    expect(resolveEligibleRecipients).toHaveBeenCalledWith(expect.objectContaining({ userIds: ['u1'] }));
  });

  it('refuses a campaign that already delivered to real recipients', async () => {
    hasDeliveredToRealRecipients.mockResolvedValue(true);

    await expect(
      assertCampaignSendAllowed({ ...baseInput, filter: { segment: 'internal_staff' } })
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(resolveEligibleRecipients).not.toHaveBeenCalled();
  });

  it('refuses an audience with nobody eligible', async () => {
    resolveEligibleRecipients.mockResolvedValue([]);

    await expect(assertCampaignSendAllowed({ ...baseInput, filter: { segment: 'internal_staff' } })).rejects.toThrow(
      'no eligible recipients'
    );
  });

  it('lets test sends through without the resend or count checks', async () => {
    hasDeliveredToRealRecipients.mockResolvedValue(true);

    await expect(
      assertCampaignSendAllowed({ ...baseInput, testMode: true, filter: { allUsers: true } })
    ).resolves.toEqual({ recipientCount: null, internalOnly: false });
    expect(resolveEligibleRecipients).not.toHaveBeenCalled();
  });

  it('fails a test send of the segment loudly when no staff domain is configured', async () => {
    vi.stubEnv('NEXT_PUBLIC_INTERNAL_STAFF_DOMAINS', '');

    await expect(
      assertCampaignSendAllowed({ ...baseInput, testMode: true, filter: { segment: 'internal_staff' } })
    ).rejects.toThrow(InternalStaffDomainsNotConfiguredError);
  });
});

describe('assertScheduledCampaignSendAllowed', () => {
  const scheduledJob = { id: 'job-1', category: EmailCategory.NEWSLETTER };

  it('fires an internal-only audience with no confirmed count', async () => {
    resolveEligibleRecipients.mockResolvedValue(recipients('a@staff.example'));

    await expect(
      assertScheduledCampaignSendAllowed({ ...scheduledJob, recipientFilter: { segment: 'internal_staff' } })
    ).resolves.toEqual({ recipientCount: 1, internalOnly: true });
  });

  it('refuses a non-internal audience that was never confirmed', async () => {
    resolveEligibleRecipients.mockResolvedValue(recipients('a@staff.example', 'c@other.example'));

    await expect(
      assertScheduledCampaignSendAllowed({
        ...scheduledJob,
        recipientFilter: { allUsers: true },
        confirmedRecipientCount: null,
      })
    ).rejects.toThrow('no recipient count was confirmed');
  });

  it('fires a confirmed non-internal audience whose count has drifted', async () => {
    resolveEligibleRecipients.mockResolvedValue(recipients('a@staff.example', 'c@other.example', 'd@other.example'));

    await expect(
      assertScheduledCampaignSendAllowed({
        ...scheduledJob,
        recipientFilter: { allUsers: true },
        confirmedRecipientCount: 2,
      })
    ).resolves.toEqual({ recipientCount: 3, internalOnly: false });
  });

  it('refuses an audience that grew past the typed-count threshold after it was confirmed below it', async () => {
    resolveEligibleRecipients.mockResolvedValue(manyOffStaff(50));

    await expect(
      assertScheduledCampaignSendAllowed({
        ...scheduledJob,
        recipientFilter: { allUsers: true },
        confirmedRecipientCount: 49,
      })
    ).rejects.toThrow('grown to 50 recipients');
  });

  it('refuses a campaign that already delivered, and an empty audience', async () => {
    hasDeliveredToRealRecipients.mockResolvedValueOnce(true);
    await expect(
      assertScheduledCampaignSendAllowed({ ...scheduledJob, recipientFilter: { allUsers: true } })
    ).rejects.toThrow('already been sent');

    resolveEligibleRecipients.mockResolvedValue([]);
    await expect(
      assertScheduledCampaignSendAllowed({ ...scheduledJob, recipientFilter: { allUsers: true } })
    ).rejects.toThrow('no eligible recipients');
  });
});

describe('assertScheduledCampaignSendAllowed in test mode', () => {
  const testJob = {
    id: 'job-1',
    category: EmailCategory.NEWSLETTER,
    recipientFilter: { allUsers: true },
    isTestMode: true,
    confirmedRecipientCount: null,
  };

  it('passes as a test send, with no resend or typed-count check', async () => {
    await expect(
      assertScheduledCampaignSendAllowed({ ...testJob, testEmailAddresses: ['qa@other.example'] })
    ).resolves.toEqual({ recipientCount: null, internalOnly: false });
    expect(hasDeliveredToRealRecipients).not.toHaveBeenCalled();
    expect(resolveEligibleRecipients).not.toHaveBeenCalled();
  });

  it('refuses a test-mode job with no test addresses, which would otherwise reach the real audience', async () => {
    await expect(assertScheduledCampaignSendAllowed({ ...testJob, testEmailAddresses: [] })).rejects.toThrow(
      'Test mode requires at least one test recipient'
    );
  });
});
