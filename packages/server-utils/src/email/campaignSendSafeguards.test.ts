import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EmailCategory } from '@bike4mind/common';

const { hasDeliveredToRealRecipients, resolveEligibleRecipients, findTemplate, listByCampaign } = vi.hoisted(() => ({
  hasDeliveredToRealRecipients: vi.fn(),
  resolveEligibleRecipients: vi.fn(),
  findTemplate: vi.fn(),
  listByCampaign: vi.fn(),
}));

vi.mock('@bike4mind/database/models/infra/email/EmailTemplateModel', () => ({
  emailTemplateRepository: { findById: findTemplate },
}));

vi.mock('@bike4mind/database/models/content/GearPromotionModel', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/database/models/content/GearPromotionModel')>()),
  gearPromotionRepository: { listByCampaign },
}));

vi.mock('@bike4mind/database/models/infra/email/EmailSendAttemptModel', () => ({
  emailSendAttemptRepository: { hasDeliveredToRealRecipients },
}));

vi.mock('./emailRecipients', async importOriginal => ({
  ...(await importOriginal<typeof import('./emailRecipients')>()),
  resolveEligibleRecipients,
}));

import {
  assertBonusTokensResolvable,
  assertCampaignSendAllowed,
  assertMayChangeLiveCampaignContent,
  assertScheduledCampaignSendAllowed,
  assertTestAddressesAllowed,
  CAMPAIGN_CONTENT_LOCKED,
  campaignSenderOf,
  INTERNAL_ONLY_FOR_AGENTS,
  maskEmailAddress,
} from './campaignSendSafeguards';
import { markChatDispatch, markInProcessDispatch } from '../auth/dispatchMarker';
import { InternalStaffDomainsNotConfiguredError } from './emailRecipients';

const recipients = (...emails: string[]) => emails.map((email, index) => ({ id: `r${index}`, type: 'user', email }));

const manyOffStaff = (count: number) =>
  recipients('a@staff.example', ...Array.from({ length: count - 1 }, (_, i) => `u${i}@other.example`));

const baseInput = {
  jobId: 'job-1',
  category: EmailCategory.NEWSLETTER,
  testMode: false,
  confirmRecipientCount: undefined,
  filter: undefined,
  sender: { actor: 'session' as const, mayBroadSend: true },
};
const keySender = { actor: 'apiKey' as const, mayBroadSend: false };
const managerSession = { actor: 'session' as const, mayBroadSend: false };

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

describe('the internal-only rule for keys and agents', () => {
  const refusal = async (promise: Promise<unknown>) => {
    const error = (await promise.then(
      () => {
        throw new Error('expected a refusal');
      },
      (caught: unknown) => caught
    )) as { statusCode?: number; additionalInfo?: Record<string, unknown> };
    return error;
  };

  it.each(['apiKey', 'mcp', 'chat', 'desktop', 'cli'] as const)(
    'refuses a %s send to a non-internal audience with 403 internal_only_for_agents, typed count or not',
    async actor => {
      resolveEligibleRecipients.mockResolvedValue(recipients('a@staff.example', 'c@other.example'));
      const error = await refusal(
        assertCampaignSendAllowed({
          ...baseInput,
          filter: { allUsers: true },
          confirmRecipientCount: 2,
          sender: { actor, mayBroadSend: true },
        })
      );
      expect(error.statusCode).toBe(403);
      expect(error.additionalInfo).toEqual({ errorCode: INTERNAL_ONLY_FOR_AGENTS });
    }
  );

  it('lets a key send to the internal staff segment', async () => {
    resolveEligibleRecipients.mockResolvedValue(recipients('a@staff.example'));
    await expect(
      assertCampaignSendAllowed({ ...baseInput, filter: { segment: 'internal_staff' }, sender: keySender })
    ).resolves.toEqual({ recipientCount: 1, internalOnly: true });
  });

  it('refuses a key send to listed users when one of them is outside the staff domains', async () => {
    resolveEligibleRecipients.mockResolvedValue(recipients('a@staff.example', 'c@other.example'));
    const error = await refusal(
      assertCampaignSendAllowed({ ...baseInput, filter: { allUsers: true }, userIds: ['u1', 'u2'], sender: keySender })
    );
    expect(error.additionalInfo).toEqual({ errorCode: INTERNAL_ONLY_FOR_AGENTS });
  });

  it('lets a key test-send to staff addresses only', async () => {
    await expect(
      assertCampaignSendAllowed({
        ...baseInput,
        testMode: true,
        testRecipients: ['me@staff.example'],
        sender: keySender,
      })
    ).resolves.toEqual({ recipientCount: null, internalOnly: true });

    const error = await refusal(
      assertCampaignSendAllowed({
        ...baseInput,
        testMode: true,
        testRecipients: ['me@staff.example', 'me@other.example'],
        sender: keySender,
      })
    );
    expect(error.additionalInfo).toEqual({ errorCode: INTERNAL_ONLY_FOR_AGENTS });
  });

  it('refuses a session without email:send a non-internal send, but not a test to any address', async () => {
    resolveEligibleRecipients.mockResolvedValue(recipients('c@other.example'));
    const error = await refusal(
      assertCampaignSendAllowed({
        ...baseInput,
        filter: { allUsers: true },
        confirmRecipientCount: 1,
        sender: managerSession,
      })
    );
    expect(error.statusCode).toBe(403);
    expect(error.additionalInfo).toEqual({ required_any_of: ['settings:manage', 'email:send'] });

    await expect(
      assertCampaignSendAllowed({
        ...baseInput,
        testMode: true,
        testRecipients: ['me@other.example'],
        sender: managerSession,
      })
    ).resolves.toEqual({ recipientCount: null, internalOnly: false });
  });

  it('lets a session with email:send send to anyone after the typed count', async () => {
    resolveEligibleRecipients.mockResolvedValue(recipients('c@other.example'));
    await expect(
      assertCampaignSendAllowed({
        ...baseInput,
        filter: { allUsers: true },
        confirmRecipientCount: 1,
        sender: campaignSenderOf({ user: { adminPermissions: ['email:send'] } }),
      })
    ).resolves.toEqual({ recipientCount: 1, internalOnly: false });
  });
});

describe('campaignSenderOf', () => {
  const actorOf = (
    { headers, apiKeyInfo }: { headers?: Record<string, string>; apiKeyInfo?: unknown } = {},
    ...marks: ((req: object) => void)[]
  ) => {
    const req = { headers, apiKeyInfo, user: { isAdmin: true } };
    marks.forEach(mark => mark(req));
    return campaignSenderOf(req).actor;
  };
  const key = { scopes: ['email-campaigns:write'] };
  const browser = 'Mozilla/5.0 (Macintosh)';

  it('derives chat, then mcp, then apiKey from what the server knows', () => {
    expect(actorOf({ apiKeyInfo: key }, markInProcessDispatch, markChatDispatch)).toBe('chat');
    expect(actorOf({}, markChatDispatch)).toBe('chat');
    expect(actorOf({ apiKeyInfo: key }, markInProcessDispatch)).toBe('mcp');
    expect(actorOf({ apiKeyInfo: key, headers: { 'user-agent': 'b4m-mcp/claude-code/1' } })).toBe('mcp');
    expect(actorOf({ apiKeyInfo: key, headers: { 'user-agent': 'b4m-cli/1.0.0' } })).toBe('apiKey');
  });

  it.each([
    ['desktop', { 'user-agent': 'b4m-desktop/1.0.0' }],
    ['desktop', { 'user-agent': browser, 'x-b4m-client': 'b4m-desktop/1.0.0' }],
    ['desktop', { 'user-agent': 'b4m-desktop/1.0.0 (darwin)', 'x-b4m-client': 'other' }],
    ['desktop', { 'user-agent': 'b4m-host/1.0.0', 'x-b4m-client': 'b4m-host/1.0.0' }],
    ['cli', { 'user-agent': 'B4M-CLI/2.0.0' }],
    ['cli', { 'user-agent': browser, 'x-b4m-client': 'b4m-cli/2.0.0' }],
    ['mcp', { 'user-agent': 'b4m-desktop/1.0.0', 'x-b4m-client': 'b4m-mcp/hosted' }],
    ['session', { 'user-agent': browser }],
    ['session', { 'user-agent': 'b4m-chat/1.0.0', 'x-b4m-client': 'chat' }],
    ['session', {}],
  ])('derives %s for a signed-in user sending %j', (actor, headers) => {
    expect(actorOf({ headers })).toBe(actor);
  });

  it('treats any API key request as apiKey, whoever owns it', () => {
    expect(campaignSenderOf({ apiKeyInfo: { scopes: ['admin:*'] }, user: { isAdmin: true } })).toEqual({
      actor: 'apiKey',
      mayBroadSend: true,
    });
  });

  it('gives a session the broad send only with email:send or settings:manage', () => {
    expect(campaignSenderOf({ user: { adminPermissions: ['email:manage'] } }).mayBroadSend).toBe(false);
    expect(campaignSenderOf({ user: { adminPermissions: ['settings:manage'] } }).mayBroadSend).toBe(true);
    expect(campaignSenderOf({ user: { isAdmin: true } })).toEqual({ actor: 'session', mayBroadSend: true });
  });
});

describe('maskEmailAddress', () => {
  it('keeps the first letter and the domain', () => {
    expect(maskEmailAddress('jane@example.com')).toBe('j***@example.com');
    expect(maskEmailAddress('not-an-address')).toBe('***');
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

  it('counts a test-mode job as internal when every test address is staff', async () => {
    await expect(
      assertScheduledCampaignSendAllowed({ ...testJob, testEmailAddresses: ['qa@staff.example'] })
    ).resolves.toEqual({ recipientCount: null, internalOnly: true });
  });

  it('refuses a test-mode job with no test addresses, which would otherwise reach the real audience', async () => {
    await expect(assertScheduledCampaignSendAllowed({ ...testJob, testEmailAddresses: [] })).rejects.toThrow(
      'Test mode requires at least one test recipient'
    );
  });
});

describe('assertTestAddressesAllowed', () => {
  it('lets any sender reach staff addresses only', () => {
    expect(assertTestAddressesAllowed({ actor: 'apiKey', mayBroadSend: true }, ['me@staff.example'])).toEqual({
      internalOnly: true,
    });
  });

  it('refuses a key, even one whose owner may send to anyone, an address outside the staff domains', () => {
    expect(() =>
      assertTestAddressesAllowed({ actor: 'apiKey', mayBroadSend: true }, ['me@staff.example', 'x@outside.example'])
    ).toThrow(expect.objectContaining({ statusCode: 403, additionalInfo: { errorCode: INTERNAL_ONLY_FOR_AGENTS } }));
  });

  it('lets a person test to any address', () => {
    expect(assertTestAddressesAllowed({ actor: 'session', mayBroadSend: false }, ['x@outside.example'])).toEqual({
      internalOnly: false,
    });
  });
});

describe('assertMayChangeLiveCampaignContent', () => {
  it('allows only a person who may send to anyone', () => {
    expect(() => assertMayChangeLiveCampaignContent({ actor: 'session', mayBroadSend: true })).not.toThrow();
    for (const sender of [
      { actor: 'session', mayBroadSend: false },
      { actor: 'apiKey', mayBroadSend: true },
      { actor: 'mcp', mayBroadSend: true },
      { actor: 'chat', mayBroadSend: true },
      { actor: 'desktop', mayBroadSend: true },
      { actor: 'cli', mayBroadSend: true },
    ] as const) {
      expect(() => assertMayChangeLiveCampaignContent(sender)).toThrow(
        expect.objectContaining({
          statusCode: 403,
          additionalInfo: expect.objectContaining({ errorCode: CAMPAIGN_CONTENT_LOCKED }),
        })
      );
    }
  });
});

describe('assertBonusTokensResolvable', () => {
  const job = { id: 'job-1', templateId: 'tpl-1' };
  const bonus = { key: 'voice', endsAt: new Date('2026-12-21T18:00:00Z'), claimGraceDays: 7 };

  beforeEach(() => {
    findTemplate.mockResolvedValue({ subject: 'Hi', htmlContent: '<p>Ends {{bonusEndsAt}}</p>' });
    listByCampaign.mockResolvedValue([bonus]);
  });

  it('passes when every bonus token names a bonus on the campaign', async () => {
    findTemplate.mockResolvedValue({
      subject: 'Ends {{bonusEndsAt}}',
      preheader: '{{bonusClaimBy}}',
      htmlContent: '<p>{{bonusEndsAt:voice}} {{bonusClaimBy:voice}}</p>',
    });
    await expect(assertBonusTokensResolvable(job)).resolves.toBeUndefined();
    expect(listByCampaign).toHaveBeenCalledWith({ channel: 'email', id: 'job-1' });
  });

  it('skips the bonus lookup when the content has no bonus token', async () => {
    findTemplate.mockResolvedValue({ subject: 'Hi', htmlContent: '<p>{{gearLink}}</p>' });
    await expect(assertBonusTokensResolvable(job)).resolves.toBeUndefined();
    expect(listByCampaign).not.toHaveBeenCalled();
  });

  it('refuses with 400 on field template when the campaign has no bonus', async () => {
    listByCampaign.mockResolvedValue([]);
    await expect(assertBonusTokensResolvable(job)).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining('{{bonusEndsAt}}'),
    });
  });

  it('refuses a key no bonus has, in the job subject override or the text part', async () => {
    findTemplate.mockResolvedValue({ subject: 'Hi', htmlContent: '<p></p>', textContent: '{{bonusClaimBy:gone}}' });
    await expect(assertBonusTokensResolvable(job)).rejects.toThrow('{{bonusClaimBy:gone}}');

    findTemplate.mockResolvedValue({ subject: 'Hi', htmlContent: '<p></p>' });
    await expect(assertBonusTokensResolvable({ ...job, subject: 'Ends {{bonusEndsAt:other}}' })).rejects.toThrow(
      '{{bonusEndsAt:other}}'
    );
  });

  it('scans the template subject when the job subject is only whitespace, as the renderer does', async () => {
    findTemplate.mockResolvedValue({ subject: 'Ends {{bonusEndsAt:gone}}', htmlContent: '<p></p>' });
    await expect(assertBonusTokensResolvable({ ...job, subject: '   ' })).rejects.toThrow('{{bonusEndsAt:gone}}');
  });

  it('resolves nested job variables before checking that real bonus deadlines exist', async () => {
    findTemplate.mockResolvedValue({ subject: 'Hi', htmlContent: '<p>{{offer}}</p>' });
    const variables = { offer: '{{details}}', details: 'Ends {{bonusEndsAt}}', bonusEndsAt: 'Legacy saved value' };

    listByCampaign.mockResolvedValueOnce([]);
    await expect(assertBonusTokensResolvable({ ...job, variables })).rejects.toThrow('{{bonusEndsAt}}');

    listByCampaign.mockResolvedValueOnce([bonus]);
    await expect(assertBonusTokensResolvable({ ...job, variables })).resolves.toBeUndefined();
  });

  it('refuses a token inside a job variable value the content uses, and ignores one it does not use', async () => {
    findTemplate.mockResolvedValue({ subject: 'Hi', htmlContent: '<p>{{offer}}</p>' });
    await expect(
      assertBonusTokensResolvable({ ...job, variables: new Map([['offer', 'Ends {{bonusEndsAt:nokey}}']]) })
    ).rejects.toThrow('{{bonusEndsAt:nokey}}');
    await expect(
      assertBonusTokensResolvable({
        ...job,
        variables: { offer: 'Ends {{bonusEndsAt}}', unused: '{{bonusClaimBy:x}}' },
      })
    ).resolves.toBeUndefined();
  });
});
