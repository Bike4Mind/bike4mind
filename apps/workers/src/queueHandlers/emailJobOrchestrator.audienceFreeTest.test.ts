import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ resolveFromFilter: vi.fn(), resolveForUserIds: vi.fn() }));
vi.mock('@bike4mind/server-utils/email/emailRecipients', () => ({
  configuredInternalStaffDomains: () => ['example.com'],
  filterUnsubscribed: vi.fn(),
  resolveRecipientsForUserIds: mocks.resolveForUserIds,
  resolveRecipientsFromFilter: mocks.resolveFromFilter,
}));

import { buildAudienceFreeTestRecipients } from './emailJobOrchestrator';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.resolveFromFilter.mockImplementation(async (filter: { specificEmails: string[] }) =>
    filter.specificEmails.map(email => ({ id: `id-${email}`, type: 'direct' as const, email }))
  );
});

describe('buildAudienceFreeTestRecipients', () => {
  it('renders each test address as itself, never pairing it with a real recipient', async () => {
    const recipients = await buildAudienceFreeTestRecipients(['Me@Example.com'], ['example.com']);

    expect(mocks.resolveFromFilter).toHaveBeenCalledExactlyOnceWith(
      { specificEmails: ['me@example.com'] },
      {
        staffDomains: ['example.com'],
      }
    );
    expect(mocks.resolveForUserIds).not.toHaveBeenCalled();
    expect(recipients).toEqual([
      { id: 'id-me@example.com', type: 'direct', email: 'me@example.com', isTestEmail: true },
    ]);
    expect(recipients[0]).not.toHaveProperty('originalRecipient');
  });

  it('sends one email per distinct address', async () => {
    const recipients = await buildAudienceFreeTestRecipients(['a@example.com', ' A@example.com ', 'b@example.com'], []);
    expect(recipients.map(recipient => recipient.email)).toEqual(['a@example.com', 'b@example.com']);
  });

  it('resolves nobody for an empty list', async () => {
    expect(await buildAudienceFreeTestRecipients([], [])).toEqual([]);
    expect(mocks.resolveFromFilter).not.toHaveBeenCalled();
  });
});
