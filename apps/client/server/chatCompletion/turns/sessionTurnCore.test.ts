import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiKeyScope, ForbiddenError, NotFoundError, TooManyRequestsError } from '@bike4mind/common';

const m = vi.hoisted(() => ({
  calls: [] as string[],
  assertAiAccessAllowed: vi.fn(),
  assertSpendNotFrozen: vi.fn(),
  assertKeyMonthlySpendWithinCap: vi.fn(),
  checkFreeTierDailySpendCap: vi.fn(),
  checkFreeTierFeatureDailyLimit: vi.fn(),
  admitCheapLaneTurn: vi.fn(),
  pickCheapLaneSwitchModel: vi.fn(),
  admitRequestCompletion: vi.fn(),
  getOrCreateSession: vi.fn(),
  sessionWillInjectAuthoredPrompt: vi.fn(),
  loadBaseIdentitySystemPromptMessages: vi.fn(),
  updateUser: vi.fn(),
  invoke: vi.fn(),
  invokeOptions: undefined as undefined | { invokeLambda: (params: unknown) => Promise<void> },
}));

vi.mock('@bike4mind/server-utils/auth/assertAiAccessAllowed', () => ({
  assertAiAccessAllowed: m.assertAiAccessAllowed,
}));
vi.mock('@bike4mind/services/creditService', () => ({ assertSpendNotFrozen: m.assertSpendNotFrozen }));
vi.mock('@bike4mind/services/billing/keyMonthlySpendCap', () => ({
  assertKeyMonthlySpendWithinCap: m.assertKeyMonthlySpendWithinCap,
}));
vi.mock('@bike4mind/server-utils/billing/keySpendMeter', () => ({ keySpendMeterDb: {} }));
vi.mock('@bike4mind/server-utils/billing/cheapLane', () => ({
  admitCheapLaneTurn: m.admitCheapLaneTurn,
  pickCheapLaneSwitchModel: m.pickCheapLaneSwitchModel,
}));
vi.mock('@bike4mind/server-utils/billing/freeTierDailyCapGate', () => ({
  checkFreeTierDailySpendCap: m.checkFreeTierDailySpendCap,
  isFreeTierDailyCapError: (error: unknown) => error instanceof TooManyRequestsError,
}));
vi.mock('@bike4mind/server-utils/billing/freeTierFeatureDailyLimit', () => ({
  checkFreeTierFeatureDailyLimit: m.checkFreeTierFeatureDailyLimit,
}));
vi.mock('@bike4mind/server-utils/utils/untrustedCompletionQuota', () => ({
  NO_COMPLETION_QUOTA: { release: () => Promise.resolve() },
  admitRequestCompletion: m.admitRequestCompletion,
}));
vi.mock('@bike4mind/database/models/auth/UserModel', () => ({ userRepository: { update: m.updateUser } }));
vi.mock('@bike4mind/database/models/billing/SpendFreezeModel', () => ({ spendFreezeRepository: {} }));
vi.mock('@bike4mind/database/models/billing/UsageEventModel', () => ({ usageEventRepository: {} }));
vi.mock('@bike4mind/server-utils/managers/sessionManager', () => ({ getOrCreateSession: m.getOrCreateSession }));
vi.mock('@bike4mind/server-utils/auth/ability', () => ({ default: () => ({}) }));
vi.mock('@bike4mind/server-utils/utils/sessionSystemPromptResolver', () => ({
  sessionWillInjectAuthoredPrompt: m.sessionWillInjectAuthoredPrompt,
}));
vi.mock('@bike4mind/server-utils/utils/systemPrompts/loader', () => ({
  loadBaseIdentitySystemPromptMessages: m.loadBaseIdentitySystemPromptMessages,
}));
vi.mock('@bike4mind/server-utils/utils/chatCompletionDefaults', () => ({
  getDefaultChatCompletionOptions: () => ({ db: { users: {} } }),
  getSharedTokenizer: () => ({}),
}));
vi.mock('@bike4mind/utils/queue', () => ({ SQSService: class {} }));
vi.mock('@bike4mind/services/llm/ChatCompletionInvoke', () => ({
  ChatCompletionInvoke: class {
    constructor(options: { invokeLambda: (params: unknown) => Promise<void> }) {
      m.invokeOptions = options;
    }
    invoke(args: unknown) {
      return m.invoke(args);
    }
  },
}));

import { createSessionTurn, runSessionTurnGates, type SessionTurnCaller } from './sessionTurnCore';

const SESSION_ID = 'a'.repeat(24);
const logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
} as unknown as SessionTurnCaller['logger'];
const jwtCaller = { user: { id: 'user-1' }, logger } as unknown as SessionTurnCaller;
const keyCaller = (scopes: string[]) =>
  ({ user: { id: 'user-1' }, apiKeyInfo: { keyId: 'key-1', scopes }, logger }) as unknown as SessionTurnCaller;
const IDENTITY = [{ role: 'system' as const, content: 'You are the assistant.' }];

const record = (name: string) => () => {
  m.calls.push(name);
};

beforeEach(() => {
  vi.clearAllMocks();
  m.calls = [];
  m.admitCheapLaneTurn.mockReset();
  m.admitCheapLaneTurn.mockResolvedValue({ turn: undefined, inLane: false, capped: false });
  m.assertAiAccessAllowed.mockImplementation(record('aiAccess'));
  m.assertSpendNotFrozen.mockImplementation(async () => record('spendFreeze')());
  m.assertKeyMonthlySpendWithinCap.mockImplementation(async () => record('keyMonthlyCap')());
  m.checkFreeTierDailySpendCap.mockImplementation(async () => {
    m.calls.push('dailyCap');
    return undefined;
  });
  m.checkFreeTierFeatureDailyLimit.mockReset();
  m.checkFreeTierFeatureDailyLimit.mockImplementation(async () => record('chatLimit')());
  m.admitRequestCompletion.mockImplementation(async () => {
    m.calls.push('admit');
    return { release: vi.fn() };
  });
  m.getOrCreateSession.mockResolvedValue({ session: { id: SESSION_ID }, sessionId: SESSION_ID, asyncPromises: [] });
  m.sessionWillInjectAuthoredPrompt.mockResolvedValue(false);
  m.loadBaseIdentitySystemPromptMessages.mockResolvedValue(IDENTITY);
  m.updateUser.mockResolvedValue(undefined);
  m.invoke.mockImplementation(async () => {
    await m.invokeOptions?.invokeLambda({ questId: 'q-1' });
    return { id: 'q-1' };
  });
});

const headers = () => ({ setHeader: vi.fn(record('headers')) });

describe('runSessionTurnGates', () => {
  it('runs the gates in order, then sets the daily headers, then admits the quota', async () => {
    await runSessionTurnGates({
      caller: keyCaller([]),
      billingOrganizationId: null,
      enforceKeyMonthlySpendCap: true,
      responseHeaders: headers(),
      admit: { holdSlot: true },
    });
    expect(m.calls[0]).toBe('aiAccess');
    expect(m.calls.slice(1, 4)).toEqual(['spendFreeze', 'keyMonthlyCap', 'dailyCap']);
    expect(m.calls.indexOf('chatLimit')).toBeGreaterThan(m.calls.indexOf('dailyCap'));
    expect(m.calls.at(-1)).toBe('admit');
    expect(m.assertKeyMonthlySpendWithinCap).toHaveBeenCalledWith('key-1', {});
  });

  it.each([
    ['session', jwtCaller, true],
    ['API key', keyCaller([]), false],
  ] as const)('uses the authenticated %s context for lane admission', async (_auth, caller, webSession) => {
    const model = 'fixture-cheap';
    const turn = webSession ? { model, webSession, laneModels: [model] } : undefined;
    const admission = { turn, inLane: webSession, capped: webSession };
    const onCheapLane = vi.fn();
    m.admitCheapLaneTurn.mockResolvedValue(admission);

    await runSessionTurnGates({ caller, model, billingOrganizationId: null, responseHeaders: headers(), onCheapLane });

    expect(m.admitCheapLaneTurn).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ user: caller.user, billingOrganizationId: null, request: { model, webSession } })
    );
    expect(onCheapLane).toHaveBeenCalledExactlyOnceWith(admission);
    expect(m.checkFreeTierDailySpendCap.mock.lastCall?.[0].cheapLane).toBe(turn);
    expect(m.checkFreeTierFeatureDailyLimit.mock.lastCall?.[0].cheapLane).toBe(turn);
  });

  describe('model switch at the daily cap', () => {
    const FRONTIER = 'fixture-frontier';
    const CHEAP = 'fixture-cheap';
    const capError = new TooManyRequestsError('cap');
    const refused = {
      turn: { model: FRONTIER, webSession: true, laneModels: [CHEAP] },
      inLane: false,
      capped: false,
    };
    const switched = { turn: { model: CHEAP, webSession: true, laneModels: [CHEAP] }, inLane: true, capped: true };
    const onCheapLane = vi.fn();
    const onModelSwitch = vi.fn();
    const run = (caller = jwtCaller, optIn = true) =>
      runSessionTurnGates({
        caller,
        model: FRONTIER,
        billingOrganizationId: null,
        responseHeaders: headers(),
        onCheapLane,
        ...(optIn ? { onModelSwitch } : {}),
      });

    beforeEach(() => {
      m.admitCheapLaneTurn.mockResolvedValueOnce(refused).mockResolvedValueOnce(switched);
      m.checkFreeTierDailySpendCap.mockReset();
      m.checkFreeTierDailySpendCap.mockRejectedValueOnce(capError).mockResolvedValue(undefined);
      m.pickCheapLaneSwitchModel.mockReset();
      m.pickCheapLaneSwitchModel.mockResolvedValue(CHEAP);
    });

    it('moves a web turn to the lane model and checks the lane ceiling', async () => {
      await run();
      expect(m.admitCheapLaneTurn.mock.lastCall?.[0].request).toEqual({ model: CHEAP, webSession: true });
      expect(m.checkFreeTierDailySpendCap.mock.lastCall?.[0].cheapLane).toBe(switched.turn);
      expect(onCheapLane).toHaveBeenLastCalledWith(switched);
      expect(onModelSwitch).toHaveBeenCalledExactlyOnceWith({ from: FRONTIER, to: CHEAP, reason: 'daily_limit' });
    });

    it('moves an out-of-credits turn before the daily cap is asked about the original model', async () => {
      m.admitCheapLaneTurn.mockReset();
      m.admitCheapLaneTurn
        .mockResolvedValueOnce({ ...refused, outOfCredits: true })
        .mockResolvedValueOnce({ ...switched, outOfCredits: true });
      m.checkFreeTierDailySpendCap.mockReset();
      m.checkFreeTierDailySpendCap.mockResolvedValue(undefined);
      await run();
      expect(m.checkFreeTierDailySpendCap).toHaveBeenCalledTimes(1);
      expect(m.checkFreeTierDailySpendCap.mock.lastCall?.[0].cheapLane).toBe(switched.turn);
      expect(onModelSwitch).toHaveBeenCalledExactlyOnceWith({ from: FRONTIER, to: CHEAP, reason: 'out_of_credits' });
    });

    it('does not move an out-of-credits turn for a caller that did not opt in', async () => {
      m.admitCheapLaneTurn.mockReset();
      m.admitCheapLaneTurn.mockResolvedValueOnce({ ...refused, outOfCredits: true });
      m.checkFreeTierDailySpendCap.mockReset();
      m.checkFreeTierDailySpendCap.mockResolvedValue(undefined);
      await run(jwtCaller, false);
      expect(m.pickCheapLaneSwitchModel).not.toHaveBeenCalled();
      expect(m.admitCheapLaneTurn).toHaveBeenCalledTimes(1);
    });

    it('never moves a request made with an API key', async () => {
      await expect(run(keyCaller([]))).rejects.toBe(capError);
      expect(m.pickCheapLaneSwitchModel).not.toHaveBeenCalled();
      expect(onModelSwitch).not.toHaveBeenCalled();
    });

    it('keeps the refusal for a caller that did not opt in', async () => {
      await expect(run(jwtCaller, false)).rejects.toBe(capError);
      expect(m.pickCheapLaneSwitchModel).not.toHaveBeenCalled();
    });

    it('keeps the refusal when no lane model is open to the account', async () => {
      m.pickCheapLaneSwitchModel.mockResolvedValue(undefined);
      await expect(run()).rejects.toBe(capError);
      expect(onModelSwitch).not.toHaveBeenCalled();
    });

    it('answers with the lane refusal once the lane ceiling is reached too', async () => {
      const laneError = new TooManyRequestsError('lane cap');
      m.checkFreeTierDailySpendCap.mockReset();
      m.checkFreeTierDailySpendCap.mockRejectedValueOnce(capError).mockRejectedValueOnce(laneError);
      await expect(run()).rejects.toBe(laneError);
      expect(onModelSwitch).not.toHaveBeenCalled();
    });

    describe('when the chat limit refuses instead', () => {
      const chatError = new TooManyRequestsError('chat limit');

      beforeEach(() => {
        m.checkFreeTierDailySpendCap.mockReset();
        m.checkFreeTierDailySpendCap.mockResolvedValue(undefined);
        m.checkFreeTierFeatureDailyLimit.mockReset();
        m.checkFreeTierFeatureDailyLimit.mockRejectedValueOnce(chatError).mockResolvedValue(undefined);
      });

      it('moves a web turn to the lane model and checks both limits again for it', async () => {
        await run();
        expect(m.checkFreeTierDailySpendCap.mock.lastCall?.[0].cheapLane).toBe(switched.turn);
        expect(m.checkFreeTierFeatureDailyLimit.mock.lastCall?.[0]).toMatchObject({
          feature: 'chat',
          cheapLane: switched.turn,
        });
        expect(onModelSwitch).toHaveBeenCalledExactlyOnceWith({ from: FRONTIER, to: CHEAP, reason: 'daily_limit' });
      });

      it('answers with the lane refusal once the lane ceiling is reached too', async () => {
        const laneError = new TooManyRequestsError('lane cap');
        m.checkFreeTierDailySpendCap.mockResolvedValueOnce(undefined).mockRejectedValueOnce(laneError);
        await expect(run()).rejects.toBe(laneError);
        expect(onModelSwitch).not.toHaveBeenCalled();
      });

      it('keeps the refusal while the lane is off', async () => {
        m.pickCheapLaneSwitchModel.mockResolvedValue(undefined);
        await expect(run()).rejects.toBe(chatError);
        expect(onModelSwitch).not.toHaveBeenCalled();
      });

      it('never moves a request made with an API key', async () => {
        await expect(run(keyCaller([]))).rejects.toBe(chatError);
        expect(m.pickCheapLaneSwitchModel).not.toHaveBeenCalled();
      });
    });

    it('does not switch on any other error', async () => {
      const other = new ForbiddenError('no');
      m.checkFreeTierDailySpendCap.mockReset();
      m.checkFreeTierDailySpendCap.mockRejectedValueOnce(other);
      await expect(run()).rejects.toBe(other);
      expect(m.pickCheapLaneSwitchModel).not.toHaveBeenCalled();
    });
  });

  it('skips the key monthly cap unless asked', async () => {
    await runSessionTurnGates({ caller: jwtCaller, billingOrganizationId: null, responseHeaders: headers() });
    expect(m.assertKeyMonthlySpendWithinCap).not.toHaveBeenCalled();
  });

  it('stops at the first refusal', async () => {
    m.assertSpendNotFrozen.mockRejectedValue(new ForbiddenError('frozen'));
    await expect(
      runSessionTurnGates({
        caller: jwtCaller,
        billingOrganizationId: null,
        enforceKeyMonthlySpendCap: true,
        responseHeaders: headers(),
        admit: { holdSlot: true },
      })
    ).rejects.toThrow('frozen');
    expect(m.assertKeyMonthlySpendWithinCap).not.toHaveBeenCalled();
    expect(m.checkFreeTierDailySpendCap).not.toHaveBeenCalled();
    expect(m.admitRequestCompletion).not.toHaveBeenCalled();
  });

  it.each([true, false])('passes holdSlot %s through to the quota', async holdSlot => {
    const caller = keyCaller([]);
    await runSessionTurnGates({ caller, billingOrganizationId: null, responseHeaders: headers(), admit: { holdSlot } });
    expect(m.admitRequestCompletion).toHaveBeenCalledWith(caller, { holdSlot });
  });

  it('admits nothing without admit', async () => {
    await runSessionTurnGates({ caller: keyCaller([]), billingOrganizationId: null, responseHeaders: headers() });
    expect(m.admitRequestCompletion).not.toHaveBeenCalled();
  });

  it('gives the daily cap the billing org and the subscriptions memo', async () => {
    const memo = { memo: true };
    await runSessionTurnGates({
      caller: jwtCaller,
      billingOrganizationId: 'org-1',
      subscriptionsMemo: memo as never,
      responseHeaders: headers(),
    });
    expect(m.checkFreeTierDailySpendCap).toHaveBeenCalledWith(
      expect.objectContaining({ billingOrganizationId: 'org-1', req: memo, user: jwtCaller.user })
    );
  });
});

const BODY = { message: 'hi', historyCount: 5, fabFileIds: [], params: { model: 'm' } };
const LOOKUP = {
  fabFileIds: ['f1'],
  messageFileIds: ['m1'],
  messageOnlyFileIds: ['m1'],
  origin: { channel: 'api' },
} as never;
const invokedBody = () => (m.invoke.mock.calls[0][0] as { body: Record<string, unknown> }).body;

describe('createSessionTurn', () => {
  it('answers a malformed session id with 404 before any lookup or invoke', async () => {
    await expect(
      createSessionTurn({
        caller: jwtCaller,
        billingOrganizationId: null,
        body: BODY,
        sessionId: 'not-an-id',
        lookupSession: LOOKUP,
      })
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(m.getOrCreateSession).not.toHaveBeenCalled();
    expect(m.invoke).not.toHaveBeenCalled();
  });

  it('answers an unknown or unwritable session with 404 and creates nothing', async () => {
    m.getOrCreateSession.mockRejectedValue(new NotFoundError('Session not found'));
    await expect(
      createSessionTurn({
        caller: jwtCaller,
        billingOrganizationId: null,
        body: BODY,
        sessionId: SESSION_ID,
        lookupSession: LOOKUP,
      })
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(m.getOrCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: SESSION_ID, ability: expect.anything() })
    );
    expect(m.invoke).not.toHaveBeenCalled();
  });

  it('keeps an API-key turn files per-run and drops fab files without files:read', async () => {
    await createSessionTurn({
      caller: keyCaller([ApiKeyScope.AI_CHAT]),
      billingOrganizationId: null,
      body: BODY,
      sessionId: SESSION_ID,
      lookupSession: LOOKUP,
    });
    const args = m.getOrCreateSession.mock.calls[0][0];
    expect(args.fabFileIds).toEqual([]);
    expect(args).not.toHaveProperty('messageFileIds');
    expect(args).not.toHaveProperty('messageOnlyFileIds');
  });

  it('passes the message-only file ids to the session lookup for a signed-in caller', async () => {
    await createSessionTurn({
      caller: jwtCaller,
      billingOrganizationId: null,
      body: BODY,
      sessionId: SESSION_ID,
      lookupSession: LOOKUP,
    });
    expect(m.getOrCreateSession.mock.calls[0][0]).toMatchObject({
      messageFileIds: ['m1'],
      messageOnlyFileIds: ['m1'],
    });
  });

  it('leaves the access check to invoke without lookupSession', async () => {
    await createSessionTurn({ caller: jwtCaller, billingOrganizationId: 'org-1', body: BODY, sessionId: 'any' });
    expect(m.getOrCreateSession).not.toHaveBeenCalled();
    expect(invokedBody()).toMatchObject({ sessionId: 'any', organizationId: 'org-1' });
  });

  describe('identity prompt', () => {
    const run = (injectBaseIdentity: boolean, body: Record<string, unknown> = BODY) =>
      createSessionTurn({
        caller: jwtCaller,
        billingOrganizationId: null,
        body: body as typeof BODY,
        sessionId: SESSION_ID,
        lookupSession: LOOKUP,
        injectBaseIdentity,
      });

    it('injects the base identity for a session without an authored prompt', async () => {
      await run(true);
      expect(invokedBody().extraContextMessages).toEqual(IDENTITY);
    });

    it("puts the base identity ahead of the caller's own context messages instead of replacing them", async () => {
      const viewContext = { role: 'system' as const, content: 'viewing /notebooks', perTurn: true };
      await run(true, { ...BODY, extraContextMessages: [viewContext] });
      expect(invokedBody().extraContextMessages).toEqual([...IDENTITY, viewContext]);
    });

    it("keeps the caller's context messages when the session authors its own prompt", async () => {
      m.sessionWillInjectAuthoredPrompt.mockResolvedValue(true);
      const viewContext = { role: 'system' as const, content: 'viewing /notebooks', perTurn: true };
      await run(true, { ...BODY, extraContextMessages: [viewContext] });
      expect(invokedBody().extraContextMessages).toEqual([viewContext]);
    });

    it('keeps an authored prompt session free of the base identity', async () => {
      m.sessionWillInjectAuthoredPrompt.mockResolvedValue(true);
      await run(true);
      expect(invokedBody()).not.toHaveProperty('extraContextMessages');
      expect(m.loadBaseIdentitySystemPromptMessages).not.toHaveBeenCalled();
    });

    it('injects nothing with the flag off and leaves the prompt fields as sent', async () => {
      await run(false, { ...BODY, includeSystemPrompt: false, promptMode: 'raw' });
      expect(invokedBody()).not.toHaveProperty('extraContextMessages');
      expect(invokedBody()).toMatchObject({ includeSystemPrompt: false, promptMode: 'raw' });
      expect(m.sessionWillInjectAuthoredPrompt).not.toHaveBeenCalled();
    });

    it('refuses the flag without a session lookup', async () => {
      await expect(
        createSessionTurn({
          caller: jwtCaller,
          billingOrganizationId: null,
          body: BODY,
          sessionId: SESSION_ID,
          injectBaseIdentity: true,
        })
      ).rejects.toThrow('injectBaseIdentity needs lookupSession');
    });
  });

  describe('deniedTools', () => {
    it('denies what the key scope withholds by default', async () => {
      await createSessionTurn({
        caller: keyCaller([ApiKeyScope.AI_CHAT]),
        billingOrganizationId: null,
        body: BODY,
        sessionId: SESSION_ID,
      });
      expect((invokedBody().deniedTools as string[]).length).toBeGreaterThan(0);
      expect(invokedBody()).toHaveProperty('enabledPlatformMcpConnections', undefined);
    });

    it('passes an override through as given', async () => {
      await createSessionTurn({
        caller: keyCaller([ApiKeyScope.AI_CHAT]),
        billingOrganizationId: null,
        body: BODY,
        sessionId: SESSION_ID,
        deniedTools: ['web_search'],
      });
      expect(invokedBody().deniedTools).toEqual(['web_search']);
    });

    it('omits the field when nothing is denied', async () => {
      await createSessionTurn({ caller: jwtCaller, billingOrganizationId: null, body: BODY, sessionId: SESSION_ID });
      expect(invokedBody()).not.toHaveProperty('deniedTools');
      expect(invokedBody()).not.toHaveProperty('enabledPlatformMcpConnections');
    });
  });

  describe('lastNotebookId', () => {
    it('is updated only when asked', async () => {
      const turn = await createSessionTurn({
        caller: jwtCaller,
        billingOrganizationId: null,
        body: BODY,
        sessionId: SESSION_ID,
        updateLastNotebook: true,
      });
      await Promise.all(turn.asyncPromises);
      expect(m.updateUser).toHaveBeenCalledWith({ id: 'user-1', lastNotebookId: SESSION_ID });
    });

    it('is left alone by default', async () => {
      await createSessionTurn({ caller: jwtCaller, billingOrganizationId: null, body: BODY, sessionId: SESSION_ID });
      expect(m.updateUser).not.toHaveBeenCalled();
    });
  });

  it('captures the start params and hands them to dispatch', async () => {
    const dispatch = vi.fn().mockResolvedValue(undefined);
    const turn = await createSessionTurn({
      caller: jwtCaller,
      billingOrganizationId: null,
      body: BODY,
      sessionId: SESSION_ID,
      dispatch,
    });
    expect(dispatch).toHaveBeenCalledWith({ questId: 'q-1' });
    expect(turn.questStartParams).toEqual({ questId: 'q-1' });
    expect(turn.quest).toEqual({ id: 'q-1' });
  });

  it('stamps the key turn auth and the public lake scope on the invoke', async () => {
    await createSessionTurn({
      caller: keyCaller([ApiKeyScope.AI_CHAT]),
      billingOrganizationId: null,
      body: BODY,
      sessionId: SESSION_ID,
      publicLakes: 'followed',
      visitId: 'v-1',
      requestOrigin: { client: 'api' },
    });
    expect(m.invoke).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-1',
        authOrigin: 'apiKey',
        apiKeyId: 'key-1',
        publicLakeScope: 'followed',
        visitId: 'v-1',
        client: 'api',
        fileInputsAllowed: false,
      })
    );
  });
});
