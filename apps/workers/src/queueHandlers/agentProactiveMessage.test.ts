/**
 * Regression for a gap found in review of #3084's fix: config.ts's PUT re-stamps a
 * session-agent-config's userId to whoever last edited it, so a queued proactive-message job
 * can race with the owner revoking that editor's session-write or agent-share grant. Without
 * revalidating access immediately before resolving keys/executing, a revoked collaborator's
 * credentials and tool access could keep executing on schedule. `canAccessSession` runs for
 * real here (not mocked) - only its inputs (the session doc) are controlled per test.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  ForbiddenError,
  insufficientCreditsError,
  ORG_MODEL_NOT_ALLOWED_ERROR_CODE,
  TooManyRequestsError,
} from '@bike4mind/common';
import { ACCOUNT_BANNED_MESSAGE } from '@bike4mind/services/userService/accountState';

vi.mock('@bike4mind/server-utils/entitlements/index', () => ({ getUserEntitlements: h.getUserEntitlements }));

vi.mock('@bike4mind/server-utils/queueHandlers/utils', () => ({
  dispatchWithLogger: (fn: (...a: unknown[]) => unknown) => fn,
}));

const h = vi.hoisted(() => ({
  configFindById: vi.fn(),
  sessionFindById: vi.fn(),
  getAttachedAgents: vi.fn(),
  userFindById: vi.fn(),
  agentFindAccessibleById: vi.fn(),
  getMostRecentChatHistory: vi.fn(),
  getEffectiveLLMApiKeys: vi.fn(),
  generateAndSendProactiveMessage: vi.fn(),
  sendToClient: vi.fn(),
  createCompletionMeter: vi.fn(),
  getUserEntitlements: vi.fn(async (_user: unknown) => ['plan:paid']),
  publishPushNotification: vi.fn(async () => undefined),
  orgFindById: vi.fn(),
  findMembershipOrgIds: vi.fn(),
  pauseProactiveMessaging: vi.fn(),
}));

vi.mock('@bike4mind/database', () => ({
  sessionAgentConfigRepository: { pauseProactiveMessaging: h.pauseProactiveMessaging, findById: h.configFindById },
  sessionRepository: { findById: h.sessionFindById, getAttachedAgents: h.getAttachedAgents },
  agentRepository: { shareable: { findAccessibleById: h.agentFindAccessibleById } },
  questRepository: { getMostRecentChatHistory: h.getMostRecentChatHistory },
  userRepository: { findById: h.userFindById },
  apiKeyRepository: {},
  adminSettingsRepository: {},
  imageModerationIncidentRepository: {},
  usageEventRepository: {},
  organizationRepository: { findById: h.orgFindById, findMembershipOrgIds: h.findMembershipOrgIds },
  scopedSettingsRepository: {},
  Connection: { find: vi.fn(), deleteOne: vi.fn() },
}));

vi.mock('@bike4mind/services', () => ({
  apiKeyService: { getEffectiveLLMApiKeys: h.getEffectiveLLMApiKeys },
}));

vi.mock('@bike4mind/services/agentProactiveMessagingService', () => ({
  generateAndSendProactiveMessage: h.generateAndSendProactiveMessage,
}));

vi.mock('@bike4mind/utils', async () => ({
  // modelAdmission's org-refusal check narrows on this class.
  ForbiddenError: (await import('@bike4mind/common')).ForbiddenError,
  getSettingsByNames: vi.fn(),
  ClientMessageSender: class MockClientMessageSender {
    sendToClient = h.sendToClient;
  },
}));

vi.mock('@bike4mind/server-utils/utils/pushNotifications', () => ({
  publishPushNotification: h.publishPushNotification,
  sessionDeepLink: (sessionId: string) => `https://app.example.test/notebooks/${sessionId}`,
  truncateForPush: (text: string) => text,
}));

vi.mock('@bike4mind/server-utils/billing/meterPlatformCompletion', () => ({
  createCompletionMeter: h.createCompletionMeter,
}));

vi.mock('@bike4mind/server-utils/utils/storage/index', () => ({
  getFilesStorage: vi.fn(() => ({ __mock: 'filesStorage' })),
  getGeneratedImageStorage: vi.fn(() => ({ __mock: 'generatedImageStorage' })),
}));

vi.mock('sst', () => ({
  Resource: new Proxy(
    {},
    {
      get: () => new Proxy({}, { get: () => 'mock' }),
    }
  ),
}));

import { dispatch as wrappedDispatch } from './agentProactiveMessage';

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
const makeEvent = (body: unknown) => ({ Records: [{ body: JSON.stringify(body) }] });
// The mocked wrapper exposes the inner event/context/logger callback.
const dispatch = wrappedDispatch as unknown as (
  event: ReturnType<typeof makeEvent>,
  context: unknown,
  eventLogger: typeof logger
) => Promise<void>;
const payload = { sessionAgentConfigId: 'config-1' };

const CONFIG = {
  id: 'config-1',
  sessionId: 'session-1',
  agentId: 'agent-1',
  userId: 'editor',
  proactiveMessaging: { enabled: true },
};
const SESSION_EDITOR_HAS_WRITE = {
  id: 'session-1',
  userId: 'owner',
  users: [{ userId: 'editor', permissions: ['read', 'update'] }],
  groups: [],
};
const SESSION_EDITOR_REVOKED = { id: 'session-1', userId: 'owner', users: [], groups: [] };

describe('agentProactiveMessage consumer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.configFindById.mockResolvedValue(CONFIG);
    h.sessionFindById.mockResolvedValue(SESSION_EDITOR_HAS_WRITE);
    h.getAttachedAgents.mockResolvedValue(['agent-1']);
    h.userFindById.mockResolvedValue({ id: 'editor', groups: [] });
    h.findMembershipOrgIds.mockResolvedValue(['org-1', 'org-gone']);
    h.agentFindAccessibleById.mockResolvedValue({ id: 'agent-1' });
    h.getMostRecentChatHistory.mockResolvedValue([]);
    h.getEffectiveLLMApiKeys.mockResolvedValue({});
    h.generateAndSendProactiveMessage.mockResolvedValue(undefined);
    h.sendToClient.mockResolvedValue(undefined);
  });

  it('passes a lazy entitlement resolver for the executing owner', async () => {
    await dispatch(makeEvent(payload), {}, logger);
    const adapters = h.generateAndSendProactiveMessage.mock.calls[0][0] as {
      getEntitlements: () => Promise<string[]>;
    };
    expect(h.getUserEntitlements).not.toHaveBeenCalled();
    await expect(adapters.getEntitlements()).resolves.toEqual(['plan:paid']);
    expect(h.getUserEntitlements).toHaveBeenCalledExactlyOnceWith({ id: 'editor', groups: [] });
  });

  it('executes when config.userId still has write access to the session and can still reach the agent', async () => {
    await dispatch(makeEvent(payload), {}, logger);

    expect(h.generateAndSendProactiveMessage).toHaveBeenCalledTimes(1);
    expect(h.sendToClient).toHaveBeenCalledTimes(2);
  });

  it('publishes an agent_message push to config.userId after the message is sent', async () => {
    h.agentFindAccessibleById.mockResolvedValue({ id: 'agent-1', name: 'Scout' });
    h.sessionFindById.mockResolvedValue({ ...SESSION_EDITOR_HAS_WRITE, name: 'Roadmap' });

    await dispatch(makeEvent(payload), {}, logger);

    expect(h.publishPushNotification).toHaveBeenCalledExactlyOnceWith(
      {
        userId: 'editor',
        category: 'agent_message',
        title: 'Scout',
        body: 'New message in "Roadmap".',
        deepLink: 'https://app.example.test/notebooks/session-1',
        collapseId: 'agent-message:session-1:agent-1',
        sessionId: 'session-1',
      },
      logger
    );
  });

  it('skips without executing when config.userId no longer has write access to the session (revoked session grant)', async () => {
    h.sessionFindById.mockResolvedValue(SESSION_EDITOR_REVOKED);

    await dispatch(makeEvent(payload), {}, logger);

    expect(h.agentFindAccessibleById).not.toHaveBeenCalled();
    expect(h.getEffectiveLLMApiKeys).not.toHaveBeenCalled();
    expect(h.generateAndSendProactiveMessage).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('no longer has write access'));
  });

  it('skips without executing when config.userId no longer has access to the agent (revoked agent grant)', async () => {
    h.agentFindAccessibleById.mockResolvedValue(null);

    await dispatch(makeEvent(payload), {}, logger);

    expect(h.getEffectiveLLMApiKeys).not.toHaveBeenCalled();
    expect(h.generateAndSendProactiveMessage).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('no longer has access to agent'));
  });

  it('bills the message to config.userId through a completion meter', async () => {
    const meter = vi.fn();
    h.createCompletionMeter.mockReturnValue(meter);
    await dispatch(makeEvent(payload), {}, logger);

    expect(h.createCompletionMeter).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'editor' }),
      logger,
      'proactive agent messages',
      expect.objectContaining({ sessionId: expect.any(String) })
    );
    expect(h.generateAndSendProactiveMessage).toHaveBeenCalledWith(expect.objectContaining({ meter }));
  });

  it.each([
    ['a legacy config', {}, {}, false, false],
    ['a browser save', { savedViaApiKey: false, adminRoleWithheld: false }, {}, false, false],
    ['a key save without recorded scope', { savedViaApiKey: true }, {}, true, true],
    ['an admin-scoped key save', { savedViaApiKey: true, adminRoleWithheld: false }, {}, true, false],
    ['a regular key trigger', {}, { viaApiKey: true, adminRoleWithheld: true }, true, true],
    [
      'an admin-scoped key trigger of a regular key save',
      { savedViaApiKey: true, adminRoleWithheld: true },
      { viaApiKey: true, adminRoleWithheld: false },
      true,
      true,
    ],
  ])(
    'keeps the authentication scope of %s when metering the message',
    async (_label, config, message, viaApiKey, featureAdminRoleWithheld) => {
      h.configFindById.mockResolvedValue({ ...CONFIG, ...config });
      await dispatch(makeEvent({ ...payload, ...message }), {}, logger);
      expect(h.createCompletionMeter.mock.calls[0][3]).toMatchObject({ viaApiKey, featureAdminRoleWithheld });
    }
  );

  it('skips a message whose model is blocked for free API use', async () => {
    h.generateAndSendProactiveMessage.mockRejectedValue(
      new ForbiddenError('blocked', {
        errorCode: 'model_requires_subscription',
        reason: 'api_key_model_requires_subscription',
      })
    );
    await expect(dispatch(makeEvent(payload), {}, logger)).resolves.toBeUndefined();
    expect(h.sendToClient).not.toHaveBeenCalled();
  });

  it('skips a message refused only as an API key call, and still retries other plan refusals', async () => {
    const refusal = (additionalInfo: object) =>
      new ForbiddenError('paid plan required', { errorCode: 'model_requires_subscription', ...additionalInfo });
    h.generateAndSendProactiveMessage.mockRejectedValue(refusal({ reason: 'api_key_requires_subscription' }));
    await expect(dispatch(makeEvent(payload), {}, logger)).resolves.toBeUndefined();
    expect(h.sendToClient).not.toHaveBeenCalled();

    h.generateAndSendProactiveMessage.mockRejectedValue(refusal({}));
    await expect(dispatch(makeEvent(payload), {}, logger)).rejects.toThrow('paid plan required');
  });

  it('skips without retrying or notifying when the owner has insufficient credits', async () => {
    h.generateAndSendProactiveMessage.mockRejectedValue(insufficientCreditsError('Insufficient credits'));

    await expect(dispatch(makeEvent(payload), {}, logger)).resolves.toBeUndefined();
    expect(h.sendToClient).not.toHaveBeenCalled();
    expect(h.publishPushNotification).not.toHaveBeenCalled();
  });

  it('skips without retrying or notifying when the owner hit the free-tier daily cap', async () => {
    h.generateAndSendProactiveMessage.mockRejectedValue(
      new TooManyRequestsError('Daily free-tier credit limit reached. Try again tomorrow.', {
        errorCode: 'daily_free_limit_reached',
        retryAfter: 3600,
      })
    );

    await expect(dispatch(makeEvent(payload), {}, logger)).resolves.toBeUndefined();
    expect(h.sendToClient).not.toHaveBeenCalled();
  });

  it('skips without retrying or notifying when the owner account is suspended', async () => {
    h.generateAndSendProactiveMessage.mockRejectedValue(new ForbiddenError(ACCOUNT_BANNED_MESSAGE));

    await expect(dispatch(makeEvent(payload), {}, logger)).resolves.toBeUndefined();
    expect(h.sendToClient).not.toHaveBeenCalled();
  });

  describe('org model policy', () => {
    const modelPolicy = { allowedProviders: null, allowedModels: ['claude'], allowedTools: ['web_search'] };

    it('hands the meter the policy of the org seat it bills, loading the org once', async () => {
      h.userFindById.mockResolvedValue({ id: 'editor', groups: [], organizationId: 'org-1' });
      h.orgFindById.mockResolvedValue({ id: 'org-1', modelPolicy });
      await dispatch(makeEvent(payload), {}, logger);

      expect(h.orgFindById).toHaveBeenCalledExactlyOnceWith('org-1');
      const meterOpts = h.createCompletionMeter.mock.calls[0][3];
      expect(meterOpts.orgModelPolicy).toMatchObject({ allowedModels: ['claude'], allowedTools: ['web_search'] });
      // One snapshot: the tools the service offers are filtered by the policy the meter admits against.
      expect(h.generateAndSendProactiveMessage.mock.calls[0][0].orgModelPolicy).toBe(meterOpts.orgModelPolicy);
    });

    it.each([
      ['personal credits', null, undefined],
      ['a selected organization', 'org-2', 'org-2'],
    ])('uses %s recorded at trigger time over the org seat', async (_label, billingOrganizationId, policyOrg) => {
      h.userFindById.mockResolvedValue({ id: 'editor', groups: [], organizationId: 'org-1' });
      h.orgFindById.mockResolvedValue({ id: 'org-2', modelPolicy });
      await dispatch(makeEvent({ ...payload, billingOrganizationId }), {}, logger);

      expect(h.createCompletionMeter.mock.calls[0][3]).toMatchObject({ organizationId: billingOrganizationId });
      expect(h.orgFindById.mock.calls).toEqual(policyOrg ? [[policyOrg]] : []);
    });

    it('passes an unrestricted (null) policy without a lookup when the user has no org seat', async () => {
      await dispatch(makeEvent(payload), {}, logger);

      expect(h.orgFindById).not.toHaveBeenCalled();
      expect(h.createCompletionMeter.mock.calls[0][3]).toMatchObject({ orgModelPolicy: null });
      expect(h.generateAndSendProactiveMessage).toHaveBeenCalledWith(expect.objectContaining({ orgModelPolicy: null }));
    });

    it.each([
      ['the payer stored on the config', { payerOrganizationId: 'org-1' }, 'org-1'],
      ['personal credits stored on the config over the saved payer', { payerOrganizationId: null }, null],
    ])('bills %s', async (_label, accounts, expected) => {
      h.configFindById.mockResolvedValue({ ...CONFIG, ...accounts });
      h.userFindById.mockResolvedValue({ id: 'editor', groups: [], organizationId: 'org-gone' });
      h.orgFindById.mockResolvedValue({ id: 'org-1' });
      await dispatch(makeEvent(payload), {}, logger);
      expect(h.createCompletionMeter.mock.calls[0][3]).toMatchObject({ organizationId: expected });
    });

    it.each([
      ['payer', { payerOrganizationId: 'org-1' }],
      ['working organization', { payerOrganizationId: null, workingOrganizationId: 'org-1' }],
    ])('pauses the schedule and bills nobody once its owner left the %s', async (_label, accounts) => {
      h.configFindById.mockResolvedValue({ ...CONFIG, ...accounts });
      h.findMembershipOrgIds.mockResolvedValue([]);
      await dispatch(makeEvent(payload), {}, logger);
      expect(h.pauseProactiveMessaging).toHaveBeenCalledExactlyOnceWith('config-1');
      expect(h.createCompletionMeter).not.toHaveBeenCalled();
      expect(h.generateAndSendProactiveMessage).not.toHaveBeenCalled();
    });

    it('treats a missing org document as unrestricted', async () => {
      h.userFindById.mockResolvedValue({ id: 'editor', groups: [], organizationId: 'org-gone' });
      h.orgFindById.mockResolvedValue(null);
      await dispatch(makeEvent(payload), {}, logger);

      expect(h.createCompletionMeter.mock.calls[0][3]).toMatchObject({ orgModelPolicy: null });
    });

    it('skips without retrying or notifying when the org does not allow the model', async () => {
      h.generateAndSendProactiveMessage.mockRejectedValue(
        new ForbiddenError('Model not allowed', { errorCode: ORG_MODEL_NOT_ALLOWED_ERROR_CODE })
      );

      await expect(dispatch(makeEvent(payload), {}, logger)).resolves.toBeUndefined();
      expect(h.sendToClient).not.toHaveBeenCalled();
      expect(h.publishPushNotification).not.toHaveBeenCalled();
    });
  });

  it('still rethrows an unrelated forbidden error', async () => {
    h.generateAndSendProactiveMessage.mockRejectedValue(new ForbiddenError('Unauthorized. Admin access required.'));

    await expect(dispatch(makeEvent(payload), {}, logger)).rejects.toThrow('Unauthorized');
  });

  it('still rethrows an unrelated generation failure', async () => {
    h.generateAndSendProactiveMessage.mockRejectedValue(new Error('provider exploded'));

    await expect(dispatch(makeEvent(payload), {}, logger)).rejects.toThrow('provider exploded');
  });
});
