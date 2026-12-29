import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMocks } from 'node-mocks-http';
import {
  ApiKeyScope,
  SHADOW_DETECTION_BULK_VERDICT_LIMIT,
  SHADOW_DETECTION_LIST_LIMIT,
  shadowDetectionListSchema,
  type ShadowDetectionItem,
} from '@bike4mind/common';

const h = vi.hoisted(() => ({
  handlers: {} as Record<string, Record<string, (req: unknown, res: unknown) => Promise<void>>>,
  current: '',
  routeOptions: vi.fn(),
  list: vi.fn(),
  summarize: vi.fn(),
  addVerdict: vi.fn(),
  addVerdicts: vi.fn(),
  listContext: vi.fn(),
  record: vi.fn(),
  userWrite: vi.fn(),
  aiDecision: vi.fn(),
  releaseAfterVerdict: vi.fn(),
  loadCaseBriefs: vi.fn(),
  accountActivity: vi.fn(),
  accountPaid: vi.fn(),
  nonApiUsage: vi.fn(),
  chargedInWindows: vi.fn(),
}));
vi.mock('@server/middlewares/asyncHandler', () => ({ asyncHandler: (fn: unknown) => fn }));
// The permission gate itself is adminApi's (covered by its own tests); these assert each route declares it.
vi.mock('@server/middlewares/adminApi', () => ({
  adminApi: (options: unknown) => {
    h.routeOptions(options);
    const route = (h.handlers[h.current] = {} as Record<string, (req: unknown, res: unknown) => Promise<void>>);
    const chain = {
      use: () => chain,
      get: (fn: (req: unknown, res: unknown) => Promise<void>) => {
        route.get = fn;
        return chain;
      },
      post: (fn: (req: unknown, res: unknown) => Promise<void>) => {
        route.post = fn;
        return chain;
      },
    };
    return chain;
  },
}));
vi.mock('@bike4mind/database', () => ({
  shadowDetectionRepository: {
    list: h.list,
    summarize: h.summarize,
    addVerdict: h.addVerdict,
    addVerdicts: h.addVerdicts,
    listContext: h.listContext,
  },
  usageEventRepository: { nonApiUsageByUsers: h.nonApiUsage, creditsChargedInWindows: h.chargedInWindows },
  // Grading must never act on the accounts a detection names: any write here fails the test.
  userRepository: { update: h.userWrite, updateOne: h.userWrite, setRiskReviewState: h.userWrite },
  userApiKeyRepository: { update: h.userWrite },
}));
vi.mock('@bike4mind/server-utils/utils/adminAudit', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/server-utils/utils/adminAudit')>()),
  recordAdminActionFromRequest: h.record,
}));
vi.mock('@server/admin/ai/assessmentSuggestion', () => ({ recordDetectionAssessmentDecision: h.aiDecision }));
vi.mock('@bike4mind/server-utils/security/detectionCaseBrief/loadCaseBriefs', () => ({
  loadCaseBriefs: h.loadCaseBriefs,
}));
vi.mock('@bike4mind/database/auth', () => ({ userApiKeyRepository: { update: h.userWrite } }));
vi.mock('@server/admin/detectionAccountActivity', () => ({ findDetectionAccountActivity: h.accountActivity }));
vi.mock('@bike4mind/server-utils/security/detectionCaseBrief/detectionAccountPaid', () => ({
  findDetectionAccountPaid: h.accountPaid,
}));
vi.mock('@bike4mind/server-utils/models/Subscription', () => ({ subscriptionRepository: {} }));
vi.mock('@server/security/interventionRelease', () => ({ releaseHoldsAfterVerdict: h.releaseAfterVerdict }));
vi.mock('@server/admin/ai/audit', () => ({
  withAiSuggestionId: (details: Record<string, unknown>, aiSuggestionId: string) => ({ ...details, aiSuggestionId }),
}));

const loadRoutes = async () => {
  h.current = 'list';
  await import('@pages/api/admin/shadow-detections/index');
  h.current = 'verdict';
  await import('@pages/api/admin/shadow-detections/verdict');
  h.current = 'bulk';
  await import('@pages/api/admin/shadow-detections/bulk-verdict');
};

const ADMIN_ID = 'a'.repeat(24);
const DETECTION_ID = 'b'.repeat(24);
const REASON = 'Same cohort as last week';

const request = (method: 'GET' | 'POST', options: { body?: unknown; query?: Record<string, string> } = {}) => {
  const { req, res } = createMocks({ method, body: options.body, query: options.query });
  Object.assign(req, { user: { id: ADMIN_ID, isAdmin: true }, logger: { error: vi.fn(), warn: vi.fn() } });
  return { req, res };
};

const item = (overrides: Partial<ShadowDetectionItem> = {}): ShadowDetectionItem => ({
  id: DETECTION_ID,
  detector: 'signupNetworkBurst',
  policyVersion: 1,
  wouldAction: 'contain',
  summary: '3 self-serve signups from one IP in 180 minutes',
  userIds: ['u1'],
  network: { ip: '203.0.113.7', asn: 64500, asnOrg: null, country: 'US', hosting: true },
  signals: [{ key: 'ipSignups', label: 'Self-serve signups from this IP', observed: 3, threshold: 1 }],
  windowMinutes: 180,
  group: null,
  payment: null,
  detectedAt: new Date('2026-10-01T00:00:00Z'),
  verdict: null,
  verdicts: [],
  revision: 0,
  ...overrides,
});

const verdictBody = (overrides: Record<string, unknown> = {}) => ({
  id: DETECTION_ID,
  expectedRevision: 0,
  verdict: 'confirmed_abuse',
  reason: REASON,
  ...overrides,
});

beforeEach(async () => {
  h.list.mockReset().mockResolvedValue({ data: [], truncated: false });
  h.summarize.mockReset().mockResolvedValue([]);
  h.addVerdict.mockReset();
  h.aiDecision.mockReset();
  h.addVerdicts.mockReset();
  h.listContext.mockReset().mockResolvedValue({ accounts: [], burstPeers: [], reviewers: [] });
  h.record.mockReset().mockResolvedValue(null);
  h.userWrite.mockReset();
  h.releaseAfterVerdict.mockReset().mockResolvedValue(undefined);
  h.loadCaseBriefs.mockReset().mockResolvedValue({ caseAccounts: [], briefs: [] });
  h.accountActivity.mockReset().mockResolvedValue([]);
  h.accountPaid.mockReset().mockResolvedValue([]);
  h.nonApiUsage.mockReset().mockResolvedValue({});
  h.chargedInWindows.mockReset().mockResolvedValue({});
  if (!h.handlers.list) await loadRoutes();
});

describe('GET /api/admin/shadow-detections', () => {
  it('is session-only and gated on the support read permission', () => {
    expect(h.routeOptions).toHaveBeenCalledWith({
      auth: 'jwtOnly',
      requiredScopes: [ApiKeyScope.ADMIN],
      adminPermissions: { GET: 'support:read' },
    });
  });

  it('passes the filters through and returns the list with its summary', async () => {
    const summary = [
      {
        detector: 'signupNetworkBurst',
        policyVersion: 1,
        recorded: 4,
        unreviewed: 2,
        noAction: 0,
        confirmedAbuse: 1,
        legitimateHuman: 1,
        legitimateAutomation: 0,
        insufficientEvidence: 0,
        automated: 0,
      },
    ];
    h.list.mockResolvedValue({ data: [item()], truncated: true });
    h.summarize.mockResolvedValue(summary);
    const { req, res } = request('GET', { query: { detector: 'signupNetworkBurst', verdict: 'unreviewed' } });

    await h.handlers.list.get(req, res);

    expect(h.list).toHaveBeenCalledWith({
      detector: 'signupNetworkBurst',
      verdict: 'unreviewed',
      limit: SHADOW_DETECTION_LIST_LIMIT,
    });
    expect(res._getStatusCode()).toBe(200);
    expect(res._getHeaders()['cache-control']).toBe('private, no-store');
    const body = res._getJSONData();
    expect(body).toMatchObject({ truncated: true, summary, data: [{ id: DETECTION_ID, revision: 0 }] });
  });

  it('returns the accounts, burst peers and reviewers of the listed detections', async () => {
    const accounts = [
      {
        userId: 'u1',
        status: 'suspended',
        signupMethod: 'google',
        currentCredits: 0,
        activeApiKeys: 2,
        sameMailboxAccounts: 0,
      },
    ];
    const burstPeers = [{ detectionId: DETECTION_ID, userIds: ['u2'], truncated: false }];
    const reviewers = [{ userId: 'u3', name: 'Test Admin' }];
    h.list.mockResolvedValue({ data: [item()], truncated: false });
    h.listContext.mockResolvedValue({ accounts, burstPeers, reviewers });
    const { req, res } = request('GET');

    await h.handlers.list.get(req, res);

    expect(h.listContext).toHaveBeenCalledWith([expect.objectContaining({ id: DETECTION_ID })]);
    expect(res._getJSONData()).toMatchObject({ accounts, burstPeers, reviewers });
  });

  it('builds the case briefs once for the whole page from the listed detections and their context', async () => {
    const accounts = [
      {
        userId: 'u1',
        status: 'active',
        signupMethod: 'otc',
        currentCredits: 0,
        activeApiKeys: 0,
        sameMailboxAccounts: 0,
      },
      {
        userId: 'u2',
        status: 'active',
        signupMethod: 'otc',
        currentCredits: 0,
        activeApiKeys: 0,
        sameMailboxAccounts: 0,
      },
    ];
    const burstPeers = [{ detectionId: DETECTION_ID, userIds: ['u2'], truncated: false }];
    const caseAccount = {
      userId: 'u1',
      status: 'active',
      maskedEmail: 'pe***@example.test',
      username: 'person',
      signedUpAt: new Date('2026-09-30T00:00:00Z'),
      spent30d: 2,
      grantCredits: 2000,
      balance: 0,
      activeApiKeys: 0,
      shape: {
        randomPlusTag: false,
        dottedGmail: false,
        disposableDomain: false,
        aliasDomain: false,
        generatedLocalPart: false,
        keyboardMashUsername: false,
      },
    };
    const brief = {
      conclusion: 'needs_review',
      headline: 'Network match only, no shared device',
      reasons: [{ key: 'ip_only_match', text: 'Linked by network only, with no shared device' }],
      members: [{ userId: 'u1', role: 'named', gapMinutes: 3, sharesDevice: false }],
      recommendedVerdict: null,
      recommendedAction: { kind: 'none' },
      usage: {
        credits: 2,
        accountsWithUsage: 1,
        accountsUsed24h: 1,
        atRisk: { credits: 60, activeAccounts: 1, workingKeys: 1 },
        firstUsageAt: new Date('2026-10-26T00:00:00.000Z'),
        lastUsageAt: new Date('2026-10-26T00:00:00.000Z'),
        models: [{ model: 'model-a', credits: 2, events: 1 }],
        otherCredits: 0,
        partial: false,
      },
    };
    h.list.mockResolvedValue({ data: [item()], truncated: false });
    h.listContext.mockResolvedValue({ accounts, burstPeers, reviewers: [] });
    h.loadCaseBriefs.mockResolvedValue({ caseAccounts: [caseAccount], briefs: [{ detectionId: DETECTION_ID, brief }] });
    const { req, res } = request('GET');

    await h.handlers.list.get(req, res);

    expect(h.loadCaseBriefs).toHaveBeenCalledTimes(1);
    expect(h.loadCaseBriefs).toHaveBeenCalledWith({
      items: [expect.objectContaining({ id: DETECTION_ID })],
      burstPeers,
      accounts,
      includeUsage: true,
      includeLargerCases: true,
      onEvidenceReadError: expect.any(Function),
    });
    const { onEvidenceReadError } = h.loadCaseBriefs.mock.calls[0][0] as {
      onEvidenceReadError: (read: string, e: unknown) => void;
    };
    onEvidenceReadError('deviceBaseline', new TypeError('baseline timed out'));
    expect((req as unknown as { logger: { warn: ReturnType<typeof vi.fn> } }).logger.warn).toHaveBeenCalledWith(
      expect.stringMatching(/case brief evidence/i),
      { read: 'deviceBaseline', errorName: 'TypeError' }
    );
    expect(res._getJSONData()).toMatchObject({
      caseAccounts: [{ userId: 'u1', maskedEmail: 'pe***@example.test', spent30d: 2 }],
      briefs: [
        {
          detectionId: DETECTION_ID,
          brief: {
            conclusion: 'needs_review',
            recommendedVerdict: null,
            usage: {
              credits: 2,
              lastUsageAt: '2026-10-26T00:00:00.000Z',
              models: [{ model: 'model-a', credits: 2, events: 1 }],
            },
          },
        },
      ],
    });
  });

  it('still lists the detections when the case briefs cannot be built', async () => {
    h.list.mockResolvedValue({ data: [item()], truncated: false });
    h.loadCaseBriefs.mockRejectedValue(new Error('aggregate timed out'));
    const { req, res } = request('GET');

    await h.handlers.list.get(req, res);

    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toMatchObject({ data: [{ id: DETECTION_ID }], caseAccounts: [], briefs: [] });
    expect((req as unknown as { logger: { warn: ReturnType<typeof vi.fn> } }).logger.warn).toHaveBeenCalledWith(
      expect.stringMatching(/case briefs/i),
      { errorName: 'Error' }
    );
  });

  it('returns the API key use and signup grant of every listed account', async () => {
    const accounts = [
      {
        userId: 'u1',
        status: 'active',
        signupMethod: 'google',
        currentCredits: 377,
        activeApiKeys: 1,
        sameMailboxAccounts: 0,
      },
      {
        userId: 'u2',
        status: 'active',
        signupMethod: 'otc',
        currentCredits: 0,
        activeApiKeys: 0,
        sameMailboxAccounts: 0,
      },
    ];
    const keyUse = new Date('2026-12-15T11:56:00Z');
    h.list.mockResolvedValue({ data: [item()], truncated: false });
    h.listContext.mockResolvedValue({ accounts, burstPeers: [], reviewers: [] });
    h.accountActivity.mockResolvedValue([
      { userId: 'u1', lastApiKeyUseAt: keyUse, receivedSignupGrant: true },
      { userId: 'u2', lastApiKeyUseAt: null, receivedSignupGrant: false },
    ]);
    const { req, res } = request('GET');

    await h.handlers.list.get(req, res);

    expect(h.accountActivity).toHaveBeenCalledWith(['u1', 'u2'], expect.any(Object));
    expect(res._getJSONData().accountActivity).toEqual([
      { userId: 'u1', lastApiKeyUseAt: keyUse.toISOString(), receivedSignupGrant: true },
      { userId: 'u2', lastApiKeyUseAt: null, receivedSignupGrant: false },
    ]);
  });

  it('returns the current non-API usage of accounts on fast-key detections only, with zero for none', async () => {
    const lastAt = new Date('2026-12-15T11:56:00Z');
    h.list.mockResolvedValue({
      data: [
        item({ userIds: ['burst'] }),
        item({ detector: 'fastKeyFarming', userIds: ['u1'] }),
        item({ detector: 'fastKeyFarming', userIds: ['u2'] }),
      ],
      truncated: false,
    });
    h.nonApiUsage.mockResolvedValue({ u1: { events: 3, lastAt } });
    const { req, res } = request('GET');

    await h.handlers.list.get(req, res);

    expect(h.nonApiUsage).toHaveBeenCalledExactlyOnceWith(['u1', 'u2']);
    expect(res._getJSONData().nonApiUsage).toEqual([
      { userId: 'u1', events: 3, lastAt: lastAt.toISOString() },
      { userId: 'u2', events: 0, lastAt: null },
    ]);
  });

  it('lists the detections with no usage entries, not zeros, when that read fails', async () => {
    h.list.mockResolvedValue({ data: [item({ detector: 'fastKeyFarming' })], truncated: false });
    h.nonApiUsage.mockRejectedValue(new Error('aggregate timed out'));
    const { req, res } = request('GET');

    await h.handlers.list.get(req, res);

    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toMatchObject({ data: [{ id: DETECTION_ID }], nonApiUsage: [] });
    expect((req as unknown as { logger: { warn: ReturnType<typeof vi.fn> } }).logger.warn).toHaveBeenCalledWith(
      expect.stringMatching(/non-API usage/i),
      { errorName: 'Error' }
    );
  });

  it('accepts older empty queue responses that predate the spend field', () => {
    expect(
      shadowDetectionListSchema.parse({
        data: [],
        summary: [],
        truncated: false,
        accounts: [],
        accountActivity: [],
        accountPaid: [],
        nonApiUsage: [],
        burstPeers: [],
        reviewers: [],
        caseAccounts: [],
        briefs: [],
      }).spendingNow
    ).toBeNull();
  });

  it('returns the credits charged since each unreviewed detection, for charged accounts only', async () => {
    const reviewed = item({ id: 'c'.repeat(24), userIds: ['u3'], verdict: 'confirmed_abuse' });
    h.list.mockResolvedValue({ data: [item({ userIds: ['u1', 'u2'] }), reviewed], truncated: false });
    h.chargedInWindows.mockResolvedValue({ [`${DETECTION_ID}:u1`]: { credits: 1623, organizationCredits: 800 } });
    const { req, res } = request('GET');

    await h.handlers.list.get(req, res);

    expect(h.chargedInWindows).toHaveBeenCalledExactlyOnceWith([
      { userId: 'u1', since: item().detectedAt, key: `${DETECTION_ID}:u1` },
      { userId: 'u2', since: item().detectedAt, key: `${DETECTION_ID}:u2` },
    ]);
    expect(res._getJSONData().spendingNow).toEqual([
      { detectionId: DETECTION_ID, userId: 'u1', credits: 1623, organizationCredits: 800 },
    ]);
  });

  it('marks spend since detection as unknown, not empty, when that read fails', async () => {
    h.list.mockResolvedValue({ data: [item()], truncated: false });
    h.chargedInWindows.mockRejectedValue(new Error('aggregate timed out'));
    const { req, res } = request('GET');

    await h.handlers.list.get(req, res);

    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toMatchObject({ data: [{ id: DETECTION_ID }], spendingNow: null });
  });

  it('still lists the detections without account activity when that read fails', async () => {
    h.list.mockResolvedValue({ data: [item()], truncated: false });
    h.accountActivity.mockRejectedValue(new Error('aggregate timed out'));
    const { req, res } = request('GET');

    await h.handlers.list.get(req, res);

    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toMatchObject({ data: [{ id: DETECTION_ID }], accountActivity: [] });
    expect((req as unknown as { logger: { warn: ReturnType<typeof vi.fn> } }).logger.warn).toHaveBeenCalledWith(
      expect.stringMatching(/account activity/i),
      { errorName: 'Error' }
    );
  });

  it('returns whether each listed account ever paid', async () => {
    h.list.mockResolvedValue({ data: [item()], truncated: false });
    h.listContext.mockResolvedValue({
      accounts: ['u1', 'u2'].map(userId => ({
        userId,
        status: 'active',
        signupMethod: null,
        currentCredits: 0,
        activeApiKeys: 0,
        sameMailboxAccounts: 0,
      })),
      burstPeers: [],
      reviewers: [],
    });
    h.accountPaid.mockResolvedValue([{ userId: 'u1', hasPaid: true, paymentFlagged: false }]);
    const { req, res } = request('GET');

    await h.handlers.list.get(req, res);

    expect(h.accountPaid).toHaveBeenCalledExactlyOnceWith(['u1', 'u2'], expect.any(Function));
    expect(res._getJSONData().accountPaid).toEqual([{ userId: 'u1', hasPaid: true, paymentFlagged: false }]);
  });

  it('lists the detections with no paid entries when that read fails', async () => {
    h.list.mockResolvedValue({ data: [item()], truncated: false });
    h.accountPaid.mockRejectedValue(new Error('aggregate timed out'));
    const { req, res } = request('GET');

    await h.handlers.list.get(req, res);

    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toMatchObject({ data: [{ id: DETECTION_ID }], accountPaid: [] });
  });

  it('rejects an unknown filter', async () => {
    const { req, res } = request('GET', { query: { verdict: 'maybe' } });
    await expect(h.handlers.list.get(req, res)).rejects.toThrow(/unknown detector or verdict/i);
    expect(h.list).not.toHaveBeenCalled();
  });
});

describe('POST /api/admin/shadow-detections/verdict', () => {
  it('is session-only and gated on the moderation permission', () => {
    expect(h.routeOptions).toHaveBeenCalledWith({
      auth: 'jwtOnly',
      requiredScopes: [ApiKeyScope.ADMIN],
      adminPermissions: { POST: 'users:moderate' },
    });
  });

  it('records the verdict as the signed-in admin, audits it and returns the updated record', async () => {
    const graded = item({
      verdict: 'confirmed_abuse',
      revision: 1,
      verdicts: [{ verdict: 'confirmed_abuse', reason: REASON, reviewerId: ADMIN_ID, reviewedAt: new Date() }],
    });
    h.addVerdict.mockResolvedValue({ status: 'updated', item: graded });
    const { req, res } = request('POST', { body: verdictBody() });

    await h.handlers.verdict.post(req, res);

    expect(h.addVerdict).toHaveBeenCalledWith({
      id: DETECTION_ID,
      expectedRevision: 0,
      verdict: 'confirmed_abuse',
      reason: REASON,
      reviewerId: ADMIN_ID,
    });
    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toMatchObject({ id: DETECTION_ID, verdict: 'confirmed_abuse', revision: 1 });
    expect(h.record).toHaveBeenCalledWith(
      req,
      expect.objectContaining({
        action: 'security.detection.reviewed',
        target: expect.objectContaining({ kind: 'system', id: DETECTION_ID }),
        reason: REASON,
        details: expect.objectContaining({ detectionId: DETECTION_ID, verdict: 'confirmed_abuse', userIds: ['u1'] }),
      })
    );
    expect(h.userWrite).not.toHaveBeenCalled();
  });

  it('hands the committed verdict to the automated-hold release hook', async () => {
    h.addVerdict.mockResolvedValue({ status: 'updated', item: item({ verdict: 'legitimate_human', revision: 1 }) });
    const { req, res } = request('POST', { body: verdictBody({ verdict: 'legitimate_human' }) });

    await h.handlers.verdict.post(req, res);

    expect(h.releaseAfterVerdict).toHaveBeenCalledWith(req, DETECTION_ID, 'legitimate_human', REASON);
  });

  it('records a grade taken from the assessment against its suggestion and links it in the audit entry', async () => {
    h.addVerdict.mockResolvedValue({ status: 'updated', item: item({ verdict: 'confirmed_abuse', revision: 1 }) });
    h.aiDecision.mockResolvedValue('c'.repeat(24));
    const aiDecision = { assessmentId: 'a'.repeat(24), overrideReason: 'Missing context' };
    const { req, res } = request('POST', { body: verdictBody({ aiDecision }) });

    await h.handlers.verdict.post(req, res);

    expect(h.aiDecision).toHaveBeenCalledWith({
      detectionId: DETECTION_ID,
      verdict: 'confirmed_abuse',
      aiDecision,
      fallbackReason: REASON,
      decidedBy: { userId: ADMIN_ID, name: expect.any(String) },
    });
    expect(h.record).toHaveBeenCalledWith(
      req,
      expect.objectContaining({ details: expect.objectContaining({ aiSuggestionId: 'c'.repeat(24) }) })
    );
    expect(res._getStatusCode()).toBe(200);
  });

  it('records no suggestion decision for a grade made without the assessment', async () => {
    h.addVerdict.mockResolvedValue({ status: 'updated', item: item({ verdict: 'confirmed_abuse', revision: 1 }) });
    const { req, res } = request('POST', { body: verdictBody() });

    await h.handlers.verdict.post(req, res);

    expect(h.aiDecision).not.toHaveBeenCalled();
    expect(h.record).toHaveBeenCalledWith(
      req,
      expect.objectContaining({ details: expect.not.objectContaining({ aiSuggestionId: expect.anything() }) })
    );
  });

  it('keeps the saved verdict when the suggestion write throws, and logs it', async () => {
    h.addVerdict.mockResolvedValue({ status: 'updated', item: item({ verdict: 'confirmed_abuse', revision: 1 }) });
    h.aiDecision.mockRejectedValue(new Error('Assessment is for another detection'));
    const { req, res } = request('POST', { body: verdictBody({ aiDecision: { assessmentId: 'a'.repeat(24) } }) });

    await h.handlers.verdict.post(req, res);

    expect(res._getStatusCode()).toBe(200);
    expect(h.record).toHaveBeenCalledOnce();
  });

  it('still answers 200 with the saved verdict when the audit write throws, and logs it', async () => {
    h.addVerdict.mockResolvedValue({ status: 'updated', item: item({ verdict: 'confirmed_abuse', revision: 1 }) });
    h.record.mockRejectedValue(new Error('actor lookup failed'));
    const { req, res } = request('POST', { body: verdictBody() });

    await h.handlers.verdict.post(req, res);

    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toMatchObject({ id: DETECTION_ID, verdict: 'confirmed_abuse', revision: 1 });
    expect((req as unknown as { logger: { error: ReturnType<typeof vi.fn> } }).logger.error).toHaveBeenCalledWith(
      expect.stringContaining(DETECTION_ID),
      expect.any(Error)
    );
  });

  it('answers a stale revision with 409 and the current record, without auditing', async () => {
    h.addVerdict.mockResolvedValue({ status: 'conflict', item: item({ verdict: 'legitimate_human', revision: 1 }) });
    const { req, res } = request('POST', { body: verdictBody() });

    await h.handlers.verdict.post(req, res);

    expect(res._getStatusCode()).toBe(409);
    const body = res._getJSONData();
    expect(body.error).toEqual(expect.any(String));
    expect(body.item).toMatchObject({ id: DETECTION_ID, verdict: 'legitimate_human', revision: 1 });
    expect(h.record).not.toHaveBeenCalled();
  });

  it('answers a missing detection with 404', async () => {
    h.addVerdict.mockResolvedValue({ status: 'not_found' });
    const { req, res } = request('POST', { body: verdictBody() });
    await expect(h.handlers.verdict.post(req, res)).rejects.toMatchObject({ statusCode: 404 });
    expect(h.record).not.toHaveBeenCalled();
  });

  it.each([
    ['a missing reason', { reason: undefined }],
    ['a too-short reason', { reason: 'x' }],
  ])('rejects %s before grading', async (_label, overrides) => {
    const { req, res } = request('POST', { body: verdictBody(overrides) });
    await expect(h.handlers.verdict.post(req, res)).rejects.toMatchObject({ statusCode: 400 });
    expect(h.addVerdict).not.toHaveBeenCalled();
  });

  it('rejects an invalid verdict or id', async () => {
    for (const overrides of [{ verdict: 'guilty' }, { id: 'not-an-id' }, { expectedRevision: -1 }]) {
      const { req, res } = request('POST', { body: verdictBody(overrides) });
      await expect(h.handlers.verdict.post(req, res)).rejects.toMatchObject({ statusCode: 400 });
    }
    expect(h.addVerdict).not.toHaveBeenCalled();
  });
});

describe('POST /api/admin/shadow-detections/bulk-verdict', () => {
  const OTHER_ID = 'c'.repeat(24);
  const GONE_ID = 'd'.repeat(24);
  const bulkBody = (overrides: Record<string, unknown> = {}) => ({
    items: [
      { id: DETECTION_ID, expectedRevision: 0 },
      { id: OTHER_ID, expectedRevision: 2 },
    ],
    verdict: 'insufficient_evidence',
    reason: REASON,
    ...overrides,
  });

  it('is session-only and gated on the moderation permission', () => {
    expect(h.routeOptions).toHaveBeenCalledTimes(3);
    expect(h.routeOptions).toHaveBeenLastCalledWith({
      auth: 'jwtOnly',
      requiredScopes: [ApiKeyScope.ADMIN],
      adminPermissions: { POST: 'users:moderate' },
    });
  });

  it('hands each graded record, and only those, to the automated-hold release hook', async () => {
    h.addVerdicts.mockResolvedValue({
      graded: [item({ verdict: 'legitimate_automation', revision: 1 })],
      conflicts: [item({ id: OTHER_ID, revision: 3 })],
      missing: [],
      failed: [],
    });
    const { req, res } = request('POST', { body: bulkBody({ verdict: 'legitimate_automation' }) });

    await h.handlers.bulk.post(req, res);

    expect(h.releaseAfterVerdict).toHaveBeenCalledTimes(1);
    expect(h.releaseAfterVerdict).toHaveBeenCalledWith(req, DETECTION_ID, 'legitimate_automation', REASON);
  });

  it('grades every item as the signed-in admin, audits each graded record, and reports conflicts and missing ids', async () => {
    const graded = item({ verdict: 'insufficient_evidence', revision: 1 });
    const conflict = item({ id: OTHER_ID, verdict: 'confirmed_abuse', revision: 3 });
    h.addVerdicts.mockResolvedValue({ graded: [graded], conflicts: [conflict], missing: [GONE_ID], failed: [] });
    const { req, res } = request('POST', { body: bulkBody() });

    await h.handlers.bulk.post(req, res);

    expect(h.addVerdicts).toHaveBeenCalledWith({
      items: [
        { id: DETECTION_ID, expectedRevision: 0 },
        { id: OTHER_ID, expectedRevision: 2 },
      ],
      verdict: 'insufficient_evidence',
      reason: REASON,
      reviewerId: ADMIN_ID,
      onError: expect.any(Function),
    });
    expect(res._getStatusCode()).toBe(200);
    const body = res._getJSONData();
    expect(body.graded).toEqual([expect.objectContaining({ id: DETECTION_ID, revision: 1 })]);
    expect(body.conflicts).toEqual([expect.objectContaining({ id: OTHER_ID, verdict: 'confirmed_abuse' })]);
    expect(body.missing).toEqual([GONE_ID]);
    expect(h.record).toHaveBeenCalledTimes(1);
    expect(h.record).toHaveBeenCalledWith(
      req,
      expect.objectContaining({
        action: 'security.detection.reviewed',
        target: expect.objectContaining({ kind: 'system', id: DETECTION_ID }),
        reason: REASON,
        details: expect.objectContaining({ detectionId: DETECTION_ID, verdict: 'insufficient_evidence', bulkSize: 2 }),
      })
    );
    expect(h.userWrite).not.toHaveBeenCalled();
  });

  it('audits the graded records, logs and reports the ids that failed', async () => {
    const writeError = new Error('cast failed');
    h.addVerdicts.mockImplementation(async (input: { onError: (id: string, error: unknown) => void }) => {
      input.onError(OTHER_ID, writeError);
      return {
        graded: [item({ verdict: 'insufficient_evidence', revision: 1 })],
        conflicts: [],
        missing: [],
        failed: [OTHER_ID],
      };
    });
    const { req, res } = request('POST', { body: bulkBody() });

    await h.handlers.bulk.post(req, res);

    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData().failed).toEqual([OTHER_ID]);
    expect(h.record).toHaveBeenCalledTimes(1);
    expect((req as unknown as { logger: { error: ReturnType<typeof vi.fn> } }).logger.error).toHaveBeenCalledWith(
      expect.stringContaining(OTHER_ID),
      writeError
    );
  });

  it('keeps the response when one audit write throws, and audits the rest', async () => {
    h.addVerdicts.mockResolvedValue({
      graded: [
        item({ verdict: 'insufficient_evidence', revision: 1 }),
        item({ id: OTHER_ID, verdict: 'insufficient_evidence', revision: 3 }),
      ],
      conflicts: [],
      missing: [],
      failed: [],
    });
    h.record.mockRejectedValueOnce(new Error('actor lookup failed'));
    const { req, res } = request('POST', { body: bulkBody() });

    await h.handlers.bulk.post(req, res);

    expect(res._getStatusCode()).toBe(200);
    expect(h.record).toHaveBeenCalledTimes(2);
    expect((req as unknown as { logger: { error: ReturnType<typeof vi.fn> } }).logger.error).toHaveBeenCalledWith(
      expect.stringContaining(DETECTION_ID),
      expect.any(Error)
    );
  });

  it.each([
    ['no items', { items: [] }],
    [
      'more items than the cap',
      {
        items: Array.from({ length: SHADOW_DETECTION_BULK_VERDICT_LIMIT + 1 }, (_, index) => ({
          id: index.toString(16).padStart(24, '0'),
          expectedRevision: 0,
        })),
      },
    ],
    [
      'a duplicate id',
      {
        items: [
          { id: DETECTION_ID, expectedRevision: 0 },
          { id: DETECTION_ID.toUpperCase(), expectedRevision: 0 },
        ],
      },
    ],
    ['an invalid id', { items: [{ id: 'not-an-id', expectedRevision: 0 }] }],
    ['an invalid verdict', { verdict: 'guilty' }],
    ['a missing reason', { reason: undefined }],
  ])('rejects %s before grading', async (_label, overrides) => {
    const { req, res } = request('POST', { body: bulkBody(overrides) });
    await expect(h.handlers.bulk.post(req, res)).rejects.toMatchObject({ statusCode: 400 });
    expect(h.addVerdicts).not.toHaveBeenCalled();
  });
});
