// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createMocks } from 'node-mocks-http';
import { BadRequestError, ConflictError, ForbiddenError } from '@bike4mind/common';

type RouteFn = (req: unknown, res: unknown) => unknown;

const h = vi.hoisted(() => ({
  assertBonusTokens: vi.fn(),
  findById: vi.fn(),
  update: vi.fn(),
  updateIfCurrent: vi.fn(),
  claimForSending: vi.fn(),
  findSendable: vi.fn(),
  claimForStart: vi.fn(),
  claimForSchedule: vi.fn(),
  sendToQueue: vi.fn(),
  assertCampaignSendAllowed: vi.fn(),
}));

vi.mock('@server/middlewares/adminApi', () => ({
  adminApi: () => {
    const routes: Record<string, RouteFn> = {};
    const chain = Object.assign(
      (req: unknown, res: unknown) => routes[(req as { method?: string }).method ?? 'GET']?.(req, res),
      {
        get: (fn: RouteFn) => ((routes.GET = fn), chain),
        post: (fn: RouteFn) => ((routes.POST = fn), chain),
        put: (fn: RouteFn) => ((routes.PUT = fn), chain),
      }
    );
    return chain;
  },
}));
vi.mock('@bike4mind/database', () => ({
  emailJobRepository: {
    findById: h.findById,
    update: h.update,
    updateIfCurrent: h.updateIfCurrent,
    claimForSending: h.claimForSending,
    findSendable: h.findSendable,
    claimForStart: h.claimForStart,
    claimForSchedule: h.claimForSchedule,
  },
  withTransaction: (fn: () => Promise<unknown>) => fn(),
}));
vi.mock('@bike4mind/server-utils/utils/sqs', () => ({ sendToQueue: h.sendToQueue }));
vi.mock('@bike4mind/server-utils/utils/dlqRegistry', () => ({
  getSourceQueueUrl: (name: string) => `queue://${name}`,
}));
vi.mock('@bike4mind/server-utils/utils/adminAudit', () => ({
  recordAdminActionFromRequest: vi.fn(),
  definedKeys: (value: Record<string, unknown>) => Object.keys(value).filter(key => value[key] !== undefined),
}));
vi.mock('@bike4mind/server-utils/email/campaignSendSafeguards', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/server-utils/email/campaignSendSafeguards')>()),
  assertBonusTokensResolvable: h.assertBonusTokens,
  assertCampaignSendAllowed: h.assertCampaignSendAllowed,
}));

import { recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
import sendHandler from '../send';
import startHandler from '../start';
import scheduleHandler from '../schedule';
import jobHandler from '../index';

type Handler = (req: unknown, res: unknown) => Promise<void>;

const call = async (
  handler: unknown,
  body: Record<string, unknown> = {},
  method: 'POST' | 'PUT' = 'POST',
  extra: Record<string, unknown> = {}
) => {
  const { req, res } = createMocks({ method, query: { id: 'job-1' }, body });
  (req as Record<string, unknown>).user = { id: 'admin-1', isAdmin: true, name: 'Admin', email: 'a@example.com' };
  Object.assign(req, extra);
  await (handler as Handler)(req, res);
  return res;
};

const storedFilter = { allUsers: true };
const draftJob = {
  id: 'job-1',
  name: 'Launch',
  templateId: 'tpl-1',
  category: 'newsletter',
  recipientFilter: storedFilter,
  testEmailAddresses: [],
  status: 'draft',
  updatedAt: new Date('2026-01-01T00:00:00Z'),
};
const future = () => new Date(Date.now() + 3_600_000).toISOString();

beforeEach(() => {
  vi.clearAllMocks();
  h.findById.mockResolvedValue(draftJob);
  h.update.mockImplementation(async (input: Record<string, unknown>) => ({ ...draftJob, ...input }));
  h.updateIfCurrent.mockImplementation(async (existing: typeof draftJob, input: Record<string, unknown>) => ({
    ...existing,
    ...input,
  }));
  h.claimForSending.mockResolvedValue(draftJob);
  h.findSendable.mockResolvedValue(draftJob);
  h.claimForStart.mockResolvedValue(draftJob);
  h.claimForSchedule.mockImplementation(async (_id: string, _at: Date, input: Record<string, unknown>) => ({
    ...draftJob,
    status: 'scheduled',
    ...input,
  }));
  h.sendToQueue.mockResolvedValue(undefined);
  h.assertCampaignSendAllowed.mockResolvedValue({ recipientCount: 3, internalOnly: false });
});

describe('send safeguards on the enqueue routes', () => {
  it('send checks the form filter, user ids, test mode and typed count before claiming', async () => {
    const filter = { segment: 'internal_staff' };
    await call(sendHandler, { recipientFilter: filter, userIds: ['u1'], confirmRecipientCount: 3 });

    expect(h.assertCampaignSendAllowed).toHaveBeenCalledWith({
      jobId: 'job-1',
      category: 'newsletter',
      filter,
      userIds: ['u1'],
      testMode: false,
      testRecipients: undefined,
      confirmRecipientCount: 3,
      sender: { actor: 'session', mayBroadSend: true },
    });
    expect(h.assertCampaignSendAllowed.mock.invocationCallOrder[0]).toBeLessThan(
      h.claimForSending.mock.invocationCallOrder[0]
    );
    expect(h.sendToQueue).toHaveBeenCalledTimes(1);
  });

  it('send falls back to the stored filter, as the orchestrator does', async () => {
    await call(sendHandler, { testMode: true, testRecipients: ['t@other.example'] });

    expect(h.assertCampaignSendAllowed).toHaveBeenCalledWith(
      expect.objectContaining({ filter: storedFilter, testMode: true, confirmRecipientCount: undefined })
    );
  });

  it.each([
    ['send', sendHandler, {}],
    ['start', startHandler, {}],
    ['schedule', scheduleHandler, { scheduledAt: future() }],
  ])('%s enqueues and claims nothing when the check refuses', async (_name, handler, body) => {
    h.assertCampaignSendAllowed.mockRejectedValue(new BadRequestError('This audience has 3 recipients.'));

    await expect(call(handler, body)).rejects.toThrow('This audience has 3 recipients.');
    expect(h.claimForSending).not.toHaveBeenCalled();
    expect(h.claimForStart).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
    expect(h.claimForSchedule).not.toHaveBeenCalled();
    expect(h.sendToQueue).not.toHaveBeenCalled();
  });

  it.each([
    ['send', sendHandler, { confirmRecipientCount: 3 }, h.claimForSending],
    ['start', startHandler, { confirmRecipientCount: 3 }, h.claimForStart],
    ['schedule', scheduleHandler, { scheduledAt: future(), confirmRecipientCount: 3 }, h.claimForSchedule],
  ])('%s refuses a bonus token no bonus fills before claiming', async (_name, handler, body, claim) => {
    h.findById.mockResolvedValue({ ...draftJob, subject: 'Ends {{bonusEndsAt}}' });
    h.assertBonusTokens.mockRejectedValueOnce(new BadRequestError('no bonus fills it'));

    await expect(call(handler, body)).rejects.toMatchObject({ statusCode: 400 });
    expect(h.assertBonusTokens).toHaveBeenCalledWith({
      id: 'job-1',
      templateId: 'tpl-1',
      subject: 'Ends {{bonusEndsAt}}',
    });
    expect(claim).not.toHaveBeenCalled();
    expect(h.sendToQueue).not.toHaveBeenCalled();
  });

  it('send refuses a campaign that already delivered', async () => {
    h.assertCampaignSendAllowed.mockRejectedValue(new ConflictError('already been sent'));

    await expect(call(sendHandler, { confirmRecipientCount: 3 })).rejects.toMatchObject({ statusCode: 409 });
    expect(h.sendToQueue).not.toHaveBeenCalled();
  });

  it.each([
    ['start', startHandler, {}],
    ['schedule', scheduleHandler, { scheduledAt: future() }],
  ])('%s checks the stored filter as a real send with the typed count', async (_name, handler, body) => {
    await call(handler, { ...body, confirmRecipientCount: 3 });

    expect(h.assertCampaignSendAllowed).toHaveBeenCalledWith({
      jobId: 'job-1',
      category: 'newsletter',
      filter: storedFilter,
      testMode: false,
      confirmRecipientCount: 3,
      sender: { actor: 'session', mayBroadSend: true },
    });
  });

  it('send checks the merged test addresses in test mode', async () => {
    h.findById.mockResolvedValue({ ...draftJob, testEmailAddresses: ['stored@staff.example'] });
    await call(sendHandler, { testMode: true, testRecipients: ['t@staff.example'] });

    expect(h.assertCampaignSendAllowed).toHaveBeenCalledWith(
      expect.objectContaining({ testMode: true, testRecipients: ['t@staff.example', 'stored@staff.example'] })
    );
  });

  it.each([
    ['send', sendHandler, {}],
    ['start', startHandler, {}],
    ['schedule', scheduleHandler, { scheduledAt: future() }],
  ])('%s checks a request authenticated by an API key as an apiKey sender', async (_name, handler, body) => {
    await call(handler, body, 'POST', { apiKeyInfo: { scopes: ['email-campaigns:write'] } });

    expect(h.assertCampaignSendAllowed).toHaveBeenCalledWith(
      expect.objectContaining({ sender: { actor: 'apiKey', mayBroadSend: true } })
    );
  });

  it('send refuses with the check 403 for a key reaching a non-internal audience', async () => {
    h.assertCampaignSendAllowed.mockRejectedValue(
      new ForbiddenError('internal staff only', { errorCode: 'internal_only_for_agents' })
    );

    await expect(
      call(sendHandler, { confirmRecipientCount: 3 }, 'POST', { apiKeyInfo: { scopes: ['email-campaigns:write'] } })
    ).rejects.toMatchObject({ statusCode: 403, additionalInfo: { errorCode: 'internal_only_for_agents' } });
    expect(h.claimForSending).not.toHaveBeenCalled();
    expect(h.sendToQueue).not.toHaveBeenCalled();
  });

  it('send lets a session user holding email:send send', async () => {
    await call(sendHandler, { confirmRecipientCount: 3 }, 'POST', {
      user: { id: 'u2', isAdmin: false, adminPermissions: ['email:send'], name: 'Sender', email: 's@example.com' },
    });

    expect(h.assertCampaignSendAllowed).toHaveBeenCalledWith(
      expect.objectContaining({ sender: { actor: 'session', mayBroadSend: true } })
    );
    expect(h.sendToQueue).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['send', sendHandler, {}],
    ['start', startHandler, {}],
    ['schedule', scheduleHandler, { scheduledAt: future() }],
  ])('%s rejects a typed count that is not a whole number', async (_name, handler, body) => {
    await expect(call(handler, { ...body, confirmRecipientCount: '3' })).rejects.toThrow(
      'confirmRecipientCount must be a whole number'
    );
    expect(h.assertCampaignSendAllowed).not.toHaveBeenCalled();
  });

  it('send rejects a segment combined with everyone', async () => {
    await expect(call(sendHandler, { recipientFilter: { segment: 'internal_staff', allUsers: true } })).rejects.toThrow(
      'Invalid recipientFilter'
    );
    expect(h.assertCampaignSendAllowed).not.toHaveBeenCalled();
  });
});

describe('schedule claim', () => {
  it('returns 409 and records nothing when the job changed after the checks', async () => {
    h.claimForSchedule.mockResolvedValue(null);

    await expect(call(scheduleHandler, { scheduledAt: future(), confirmRecipientCount: 3 })).rejects.toMatchObject({
      statusCode: 409,
    });
    expect(h.update).not.toHaveBeenCalled();
    expect(recordAdminActionFromRequest).not.toHaveBeenCalled();
  });
});

describe('audience lock between schedule and send', () => {
  it.each([
    [3, false, 3],
    [2, true, null],
  ] as const)(
    'schedule stores the confirmed count (%s recipients, internalOnly %s)',
    async (recipientCount, internalOnly, stored) => {
      h.assertCampaignSendAllowed.mockResolvedValue({ recipientCount, internalOnly });

      await call(scheduleHandler, { scheduledAt: future(), confirmRecipientCount: 3 });

      expect(h.claimForSchedule).toHaveBeenCalledWith(
        'job-1',
        draftJob.updatedAt,
        expect.objectContaining({ confirmedRecipientCount: stored })
      );
    }
  );

  it.each(
    ['scheduled', 'queued', 'processing'].flatMap(status => [
      [status, { recipientFilter: { allUsers: true } }],
      [status, { isTestMode: false }],
      [status, { testEmailAddresses: ['someone@other.example'] }],
    ])
  )('PUT refuses an audience or test-mode change on a %s job (%o)', async (status, body) => {
    h.findById.mockResolvedValue({ ...draftJob, status });

    await expect(call(jobHandler, body, 'PUT')).rejects.toMatchObject({ statusCode: 400 });
    expect(h.update).not.toHaveBeenCalled();
  });

  it('schedule checks a test-mode job as a test send and stores no confirmed count', async () => {
    h.findById.mockResolvedValue({ ...draftJob, isTestMode: true, testEmailAddresses: ['qa@other.example'] });
    h.assertCampaignSendAllowed.mockResolvedValue({ recipientCount: null, internalOnly: false });

    await call(scheduleHandler, { scheduledAt: future() });

    expect(h.assertCampaignSendAllowed).toHaveBeenCalledWith(
      expect.objectContaining({ testMode: true, testRecipients: ['qa@other.example'] })
    );
    expect(h.claimForSchedule).toHaveBeenCalledWith(
      'job-1',
      draftJob.updatedAt,
      expect.objectContaining({ confirmedRecipientCount: null })
    );
  });

  it('schedule refuses a test-mode job with no test addresses', async () => {
    h.findById.mockResolvedValue({ ...draftJob, isTestMode: true, testEmailAddresses: [] });

    await expect(call(scheduleHandler, { scheduledAt: future() })).rejects.toThrow(
      'Test mode requires at least one test recipient'
    );
    expect(h.assertCampaignSendAllowed).not.toHaveBeenCalled();
    expect(h.claimForSchedule).not.toHaveBeenCalled();
  });

  it('PUT still saves the rest of a scheduled job', async () => {
    h.findById.mockResolvedValue({ ...draftJob, status: 'scheduled' });

    await call(jobHandler, { name: 'Renamed' }, 'PUT');

    expect(h.update).toHaveBeenCalledWith({ id: 'job-1', name: 'Renamed' });
  });

  it('PUT changes the audience of a draft job', async () => {
    await call(jobHandler, { recipientFilter: { segment: 'internal_staff' } }, 'PUT');

    expect(h.updateIfCurrent).toHaveBeenCalledWith(draftJob, { recipientFilter: { segment: 'internal_staff' } }, []);
  });
});

const asKey = { apiKeyInfo: { scopes: ['email-campaigns:write'] } };
const agents = [
  ['key', asKey],
  ['Desktop', { headers: { 'user-agent': 'b4m-desktop/1.0.0' } }],
] as const;

describe('claim-time recheck', () => {
  it.each([
    ['send', sendHandler, h.claimForSending],
    ['start', startHandler, h.claimForStart],
  ])('%s claims only the job revision the send check read', async (_name, handler, claim) => {
    await call(handler, {});

    expect(claim).toHaveBeenCalledWith('job-1', expect.any(Object), draftJob.updatedAt);
  });

  it.each([
    ['send', sendHandler, h.claimForSending],
    ['start', startHandler, h.claimForStart],
  ])('%s answers 409 and enqueues nothing when the job changed after the check', async (_name, handler, claim) => {
    claim.mockResolvedValue(null);

    await expect(call(handler, {})).rejects.toMatchObject({ statusCode: 409 });
    expect(h.sendToQueue).not.toHaveBeenCalled();
  });

  it.each([
    ['send', sendHandler],
    ['start', startHandler],
  ])('%s hands the authorized staff-only restriction to the orchestrator', async (_name, handler) => {
    h.assertCampaignSendAllowed.mockResolvedValue({ recipientCount: 2, internalOnly: true });
    await call(handler, {}, 'POST', asKey);
    expect(h.sendToQueue).toHaveBeenCalledWith('queue://emailJobQueue', expect.objectContaining({ staffOnly: true }));

    h.sendToQueue.mockClear();
    h.assertCampaignSendAllowed.mockResolvedValue({ recipientCount: 3, internalOnly: false });
    await call(handler, { confirmRecipientCount: 3 });
    expect(h.sendToQueue).toHaveBeenCalledWith('queue://emailJobQueue', expect.objectContaining({ staffOnly: false }));
  });
});

describe('content lock on a scheduled campaign', () => {
  const scheduledJob = { ...draftJob, status: 'scheduled' };

  it.each(agents)('refuses a %s changing the variables of a scheduled campaign', async (_caller, extra) => {
    h.findById.mockResolvedValue(scheduledJob);

    await expect(call(jobHandler, { variables: { headline: 'Changed' } }, 'PUT', extra)).rejects.toMatchObject({
      statusCode: 403,
      additionalInfo: expect.objectContaining({ errorCode: 'campaign_content_locked' }),
    });
    expect(h.update).not.toHaveBeenCalled();
  });

  it.each([
    ['subject', { subject: 'Changed subject' }],
    ['computed variables', { computedVariables: [{ key: 'offerEnds', kind: 'offerEndsAt', offsetHours: 24 }] }],
  ])('refuses a key changing the %s of a scheduled campaign', async (_field, body) => {
    h.findById.mockResolvedValue(scheduledJob);

    await expect(call(jobHandler, body, 'PUT', asKey)).rejects.toMatchObject({
      statusCode: 403,
      additionalInfo: expect.objectContaining({ errorCode: 'campaign_content_locked' }),
    });
    expect(h.update).not.toHaveBeenCalled();
  });

  it('refuses a person with only email:manage changing the variables of a scheduled campaign', async () => {
    h.findById.mockResolvedValue(scheduledJob);

    await expect(
      call(jobHandler, { variables: { headline: 'Changed' } }, 'PUT', {
        user: { id: 'u-1', isAdmin: false, adminPermissions: ['email:manage'], email: 'm@example.com' },
      })
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  it('lets a person with only email:manage rename a scheduled campaign when the content is unchanged', async () => {
    h.findById.mockResolvedValue({
      ...scheduledJob,
      subject: 'Ends {{bonusEndsAt}}',
      variables: new Map([
        ['headline', 'Hello'],
        ['cta', 'Go'],
      ]),
      computedVariables: [
        { key: 'offerEnds', kind: 'offerEndsAt', offsetHours: 24 },
        { key: 'lastCall', kind: 'offerEndsAt', offsetHours: 48 },
      ],
    });

    const res = await call(
      jobHandler,
      {
        name: 'Renamed',
        subject: 'Ends {{bonusEndsAt}}',
        variables: { cta: 'Go', headline: 'Hello' },
        computedVariables: [
          { key: 'lastCall', kind: 'offerEndsAt', offsetHours: 48 },
          { key: 'offerEnds', kind: 'offerEndsAt', offsetHours: 24 },
        ],
      },
      'PUT',
      { user: { id: 'u-1', isAdmin: false, adminPermissions: ['email:manage'], email: 'm@example.com' } }
    );

    expect(res._getStatusCode()).toBe(200);
    expect(h.update).toHaveBeenCalledWith(expect.objectContaining({ name: 'Renamed' }));
  });

  it('lets email managers rename a scheduled job with unchanged legacy reserved fields', async () => {
    const variables = { bonusEndsAt: 'Saved text', webVersionUrl: 'Old landing page' };
    const computedVariables = [{ key: 'bonusClaimBy', kind: 'offerEndsAt', offsetHours: 48 }];
    h.findById.mockResolvedValue({ ...scheduledJob, subject: '   ', variables, computedVariables });

    const res = await call(jobHandler, { name: 'Renamed', subject: '', variables, computedVariables }, 'PUT', {
      user: { id: 'u-1', isAdmin: false, adminPermissions: ['email:manage'], email: 'm@example.com' },
    });

    expect(res._getStatusCode()).toBe(200);
    expect(h.update).toHaveBeenCalledExactlyOnceWith({ id: 'job-1', name: 'Renamed' });
    expect(h.updateIfCurrent).not.toHaveBeenCalled();
  });

  it.each([
    { variables: { bonusEndsAt: 'Different value' } },
    { variables: { webVersionUrl: 'New reserved key' } },
    { computedVariables: [{ key: 'bonusClaimBy', kind: 'offerEndsAt', offsetHours: 72 }] },
  ])('refuses to change or add reserved variables in %j', async body => {
    h.findById.mockResolvedValue({
      ...draftJob,
      variables: { bonusEndsAt: 'Saved text' },
      computedVariables: [{ key: 'bonusClaimBy', kind: 'offerEndsAt', offsetHours: 48 }],
    });

    await expect(call(jobHandler, body, 'PUT')).rejects.toMatchObject({ statusCode: 400 });
    expect(h.update).not.toHaveBeenCalled();
    expect(h.updateIfCurrent).not.toHaveBeenCalled();
  });

  it.each([
    ['subject', { subject: 'Ends soon' }],
    ['a variable value', { variables: { headline: 'Changed', cta: 'Go' } }],
    ['the variable set', { variables: { headline: 'Hello' } }],
    ['a computed offset', { computedVariables: [{ key: 'offerEnds', kind: 'offerEndsAt', offsetHours: 12 }] }],
  ])('still refuses a key changing only the %s from the stored value', async (_what, body) => {
    h.findById.mockResolvedValue({
      ...scheduledJob,
      subject: 'Ends {{bonusEndsAt}}',
      variables: { headline: 'Hello', cta: 'Go' },
      computedVariables: [{ key: 'offerEnds', kind: 'offerEndsAt', offsetHours: 24 }],
    });

    await expect(call(jobHandler, body, 'PUT', asKey)).rejects.toMatchObject({ statusCode: 403 });
    expect(h.update).not.toHaveBeenCalled();
    expect(h.updateIfCurrent).not.toHaveBeenCalled();
  });

  it('lets a person who may send to anyone change them, and a key change them on a draft', async () => {
    h.findById.mockResolvedValue(scheduledJob);
    expect((await call(jobHandler, { variables: { headline: 'Changed' } }, 'PUT'))._getStatusCode()).toBe(200);

    h.findById.mockResolvedValue(draftJob);
    expect((await call(jobHandler, { variables: { headline: 'Changed' } }, 'PUT', asKey))._getStatusCode()).toBe(200);
  });
});

describe('address masking for a key', () => {
  const jobWithAddresses = {
    ...draftJob,
    testEmailAddresses: ['me@staff.example', 'jane@outside.example'],
    recipientFilter: { specificEmails: ['bob@outside.example', 'ann@staff.example'] },
  };

  beforeEach(() => {
    vi.stubEnv('NEXT_PUBLIC_INTERNAL_STAFF_DOMAINS', 'staff.example');
    h.findById.mockResolvedValue(jobWithAddresses);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const get = async (extra: Record<string, unknown> = {}) => {
    const { req, res } = createMocks({ method: 'GET', query: { id: 'job-1' } });
    (req as Record<string, unknown>).user = { id: 'admin-1', isAdmin: true, email: 'a@example.com' };
    Object.assign(req, extra);
    await (jobHandler as unknown as Handler)(req, res);
    return res._getJSONData();
  };

  it('masks addresses outside the staff domains in the campaign detail', async () => {
    const body = await get(asKey);

    expect(body.testEmailAddresses).toEqual(['me@staff.example', 'j***@outside.example']);
    expect(body.recipientFilter.specificEmails).toEqual(['b***@outside.example', 'ann@staff.example']);
  });

  it('shows a person every address', async () => {
    const body = await get();

    expect(body.testEmailAddresses).toEqual(jobWithAddresses.testEmailAddresses);
    expect(body.recipientFilter.specificEmails).toEqual(jobWithAddresses.recipientFilter.specificEmails);
  });
});
