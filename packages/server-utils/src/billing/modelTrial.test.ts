import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MODEL_TRIAL_UNAVAILABLE_ERROR_CODE, PENDING_FREE_CREDITS_TAG, type IUserDocument } from '@bike4mind/common';

const mocks = vi.hoisted(() => ({
  settings: {} as Record<string, unknown>,
  catalog: [] as unknown[],
  isFreeTierCapUser: vi.fn(),
  /** Which ids each kind of admission lets through. */
  ordinary: new Set<string>(),
  granted: new Set<string>(),
  admissionOpts: [] as unknown[],
  uses: { used: vi.fn(), claim: vi.fn(), giveBack: vi.fn() },
  hasRoom: vi.fn(),
  budget: { reserve: vi.fn() },
  findQuest: vi.fn(),
}));

vi.mock('@bike4mind/utils/settings', () => ({
  getSettingsMap: vi.fn(async () => {
    if (mocks.settings.fail) throw new Error('settings down');
    return {};
  }),
  getSettingsValue: (key: string) => mocks.settings[key],
}));
vi.mock('@bike4mind/database/models/infra/ops/AdminSettingsModel', () => ({ adminSettingsRepository: {} }));
vi.mock('@bike4mind/database/models/billing/ModelTrialUseModel', () => ({ modelTrialUseRepository: mocks.uses }));
vi.mock('@bike4mind/database/models/content/QuestModel', () => ({ questRepository: { findById: mocks.findQuest } }));
vi.mock('./freeTierDailyCapGate', () => ({ isFreeTierCapUser: mocks.isFreeTierCapUser }));
vi.mock('./cheapLane', () => ({
  loadPlatformCatalog: async () => mocks.catalog,
  refusePlatformPaidToolSpend: (message: string) => async (credits: number) => {
    if (credits > 0) throw new Error(message);
  },
}));
vi.mock('./cheapLaneBudget', () => ({
  createModelTrialBudget: () => mocks.budget,
  modelTrialBudgetHasRoom: mocks.hasRoom,
}));
vi.mock('./modelAdmission', () => ({
  createModelAdmission: async (_u: unknown, _m: unknown, _s: unknown, opts: { grantedModelId?: string }) => {
    mocks.admissionOpts.push(opts);
    const open = opts.grantedModelId ? mocks.granted : mocks.ordinary;
    return { admits: async (id: string) => open.has(id) };
  },
}));

import { admitModelTrial, getModelTrialOffer } from './modelTrial';

const MODEL = 'better';
const PRICED = { max_tokens: 64_000, pricing: { 200_000: { input: 5 / 1e6, output: 25 / 1e6 } } };
const user = (overrides: Partial<IUserDocument> = {}) =>
  ({ id: 'u1', isAdmin: false, emailVerified: true, tags: [], ...overrides }) as IUserDocument;
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as Parameters<
  typeof admitModelTrial
>[0]['logger'];

const offer = (overrides: Partial<Parameters<typeof getModelTrialOffer>[0]> = {}) =>
  getModelTrialOffer({ user: user(), viaApiKey: false, logger, ...overrides });
const admit = (overrides: Partial<Parameters<typeof admitModelTrial>[0]> = {}) =>
  admitModelTrial({
    user: user(),
    viaApiKey: false,
    requestedModel: MODEL,
    billingOrganizationId: null,
    logger,
    ...overrides,
  });
const refused = { statusCode: 403, additionalInfo: { errorCode: MODEL_TRIAL_UNAVAILABLE_ERROR_CODE } };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.settings = {
    enforceCredits: true,
    modelTrialTriesPerAccount: 3,
    modelTrialModelId: MODEL,
    modelTrialDailyBudgetUsd: 5,
  };
  mocks.catalog = [{ id: MODEL, name: 'Better', type: 'text', ...PRICED }];
  mocks.ordinary = new Set();
  mocks.granted = new Set([MODEL]);
  mocks.admissionOpts = [];
  mocks.isFreeTierCapUser.mockResolvedValue(true);
  mocks.uses.used.mockResolvedValue(1);
  mocks.uses.claim.mockResolvedValue(true);
  mocks.uses.giveBack.mockResolvedValue(undefined);
  mocks.hasRoom.mockResolvedValue(true);
});

describe('eligibility', () => {
  it('offers what is left and grants the try', async () => {
    await expect(offer()).resolves.toEqual({ modelId: MODEL, modelName: 'Better', remaining: 2 });
    expect(mocks.uses.claim).not.toHaveBeenCalled();

    const grant = await admit();
    expect(mocks.uses.claim).toHaveBeenCalledExactlyOnceWith('u1', 3);
    expect(grant.processOptions).toMatchObject({
      grantedModelId: MODEL,
      cheapLane: {
        turn: { model: MODEL, webSession: true, laneModels: [MODEL] },
        capped: true,
        maxPromptTokens: 32_000,
        budget: mocks.budget,
      },
    });
    await expect(grant.processOptions.cheapLane.checkToolSpend?.(1)).rejects.toThrow('paid tools');
    await expect(grant.processOptions.cheapLane.checkToolSpend?.(0)).resolves.toBeUndefined();
  });

  const hold = { tier: 'verify', releasedAt: null, expiresAt: new Date(Date.now() + 3_600_000) };
  it.each<[string, () => { user?: IUserDocument; viaApiKey?: boolean } | void]>([
    ['tries are unset', () => void (mocks.settings.modelTrialTriesPerAccount = 0)],
    ['the model is unset', () => void (mocks.settings.modelTrialModelId = '')],
    ['the budget is unset', () => void (mocks.settings.modelTrialDailyBudgetUsd = 0)],
    ['credits are not enforced', () => void (mocks.settings.enforceCredits = false)],
    ['the settings cannot be read', () => void (mocks.settings.fail = true)],
    ['an API key made the request', () => ({ viaApiKey: true })],
    ['the user is an admin', () => ({ user: user({ isAdmin: true }) })],
    ['the email is unverified', () => ({ user: user({ emailVerified: false }) })],
    ['the email state is unknown', () => ({ user: user({ emailVerified: undefined }) })],
    ['the signup credits are pending', () => ({ user: user({ tags: [PENDING_FREE_CREDITS_TAG] }) })],
    ['a hold is active', () => ({ user: user({ interventionHolds: [hold] as never }) })],
    ['the account is not free tier', () => void mocks.isFreeTierCapUser.mockResolvedValue(false)],
    ['the tier cannot be read', () => void mocks.isFreeTierCapUser.mockRejectedValue(new Error('down'))],
    ['the model is not in the catalog', () => void (mocks.catalog = [])],
    ['the model is not a text model', () => void (mocks.catalog = [{ id: MODEL, type: 'image' }])],
    ['the plan already includes the model', () => void mocks.ordinary.add(MODEL)],
    ['another rule refuses the model', () => void mocks.granted.clear()],
    ['the budget is used up', () => void mocks.hasRoom.mockResolvedValue(false)],
    ['the budget cannot be read', () => void mocks.hasRoom.mockRejectedValue(new Error('down'))],
  ])('neither offers nor grants when %s', async (_label, arrange) => {
    const input = arrange() ?? {};
    await expect(offer(input)).resolves.toBeNull();
    await expect(admit(input)).rejects.toMatchObject(refused);
    expect(mocks.uses.claim).not.toHaveBeenCalled();
  });

  it.each([
    ['the capped output', 64_000, 0.2],
    ["the model's own smaller output limit", 4_000, 0.1],
  ])('asks whether the budget covers %s', async (_label, max_tokens, minimumUsd) => {
    mocks.catalog = [{ id: MODEL, name: 'Better', type: 'text', ...PRICED, max_tokens }];
    await offer();
    await admit();
    expect(mocks.hasRoom.mock.calls).toEqual([
      [5, expect.any(Date), expect.closeTo(minimumUsd)],
      [5, expect.any(Date), expect.closeTo(minimumUsd)],
    ]);
  });

  it('asks for the tier strictly, so an unreadable plan is not taken as free', async () => {
    await offer();
    expect(mocks.isFreeTierCapUser).toHaveBeenCalledWith(expect.anything(), undefined, { strict: true });
    expect(mocks.admissionOpts).toEqual([
      { feature: 'chat', viaApiKey: false },
      { feature: 'chat', viaApiKey: false, grantedModelId: MODEL },
    ]);
  });

  it('offers nothing once every try is used, or when the count cannot be read', async () => {
    mocks.uses.used.mockResolvedValue(3);
    await expect(offer()).resolves.toBeNull();
    mocks.uses.used.mockRejectedValue(new Error('down'));
    await expect(offer()).resolves.toBeNull();
  });
});

describe('admitModelTrial', () => {
  it('refuses another model or an organization account before counting', async () => {
    await expect(admit({ requestedModel: 'other' })).rejects.toMatchObject(refused);
    await expect(admit({ billingOrganizationId: 'org-1' })).rejects.toMatchObject(refused);
    expect(mocks.uses.claim).not.toHaveBeenCalled();
  });

  it('refuses when no try is left or the claim fails', async () => {
    mocks.uses.claim.mockResolvedValue(false);
    await expect(admit()).rejects.toMatchObject(refused);
    mocks.uses.claim.mockRejectedValue(new Error('down'));
    await expect(admit()).rejects.toMatchObject(refused);
    expect(mocks.uses.giveBack).not.toHaveBeenCalled();
  });

  it('gives an undispatched try back once', async () => {
    const grant = await admit();
    await grant.cancel();
    await grant.cancel();
    expect(mocks.uses.giveBack).toHaveBeenCalledExactlyOnceWith('u1');
  });

  it.each([
    ['an error', { type: 'error', reply: 'Something went wrong' }, true],
    ['no answer', { type: 'message', replies: [] }, true],
    ['a reply', { type: 'message', replies: ['Hi'] }, false],
    ['a stop by the user', { type: 'message', replies: [], turnStop: { cause: 'user_stop' } }, false],
    ['an unreadable quest', null, false],
  ])('after %s, gives the try back: %s', async (_label, quest, givesBack) => {
    mocks.findQuest.mockResolvedValue(quest);
    const grant = await admit();
    await grant.settle('q1');
    await grant.settle('q1');
    expect(mocks.uses.giveBack).toHaveBeenCalledTimes(givesBack ? 1 : 0);
  });

  it('does not fail the turn when the give-back fails', async () => {
    mocks.uses.giveBack.mockRejectedValue(new Error('down'));
    const grant = await admit();
    await expect(grant.cancel()).resolves.toBeUndefined();
  });
});
