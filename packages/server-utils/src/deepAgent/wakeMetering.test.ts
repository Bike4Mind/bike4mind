import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Charter, DeepAgentStore } from '@bike4mind/agents';
import { ForbiddenError, spendFrozenError, type FreeTierFeatureAccess, type ModelInfo } from '@bike4mind/common';
import { AI_ACCESS_PENDING_REVIEW_MESSAGE } from '@bike4mind/services/userService/accountState';
import { Logger } from '@bike4mind/observability';
import { DEFAULT_WAKE_MODEL_ID } from './resolveBackend';

const state = vi.hoisted(() => ({
  disabled: false,
  ownerIsAdmin: false,
  restricted: false,
  failure: undefined as Error | undefined,
  featureRules: undefined as FreeTierFeatureAccess | undefined,
  apiBlockedModels: undefined as string[] | undefined,
  meterOptions: vi.fn(),
  findMembershipOrgIds: vi.fn(),
  orgFindById: vi.fn(),
}));
vi.mock('@bike4mind/database', () => ({
  organizationRepository: { findById: state.orgFindById, findMembershipOrgIds: state.findMembershipOrgIds },
  userRepository: {
    findById: async () => ({ id: 'owner', tags: [], isAdmin: state.ownerIsAdmin, organizationId: 'home' }),
  },
}));
vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', () => ({
  organizationRepository: { findMembershipOrgIds: state.findMembershipOrgIds },
}));
vi.mock('../billing/meterPlatformCompletion', async () => {
  const { createModelAdmission } = await import('@bike4mind/services/llm/modelAdmission');
  return {
    assertOwnerCanAfford: vi.fn(),
    completionCeilingUsd: vi.fn(),
    isCreditsEnforced: vi.fn(),
    createCompletionMeter:
      (
        owner: { tags: string[]; isAdmin: boolean },
        _logger: unknown,
        _label: string,
        opts?: { viaApiKey?: boolean; featureAdminRoleWithheld?: boolean; organizationId?: string | null }
      ) =>
      async (model: ModelInfo) => {
        state.meterOptions(opts);
        if (state.failure) throw state.failure;
        const admission = createModelAdmission({
          user: owner,
          models: [{ ...model, disabled: state.disabled }],
          configs: state.restricted ? [{ ...model, enabled: true, allowedUserTags: ['vip'] }] : [],
          ...((state.featureRules || state.apiBlockedModels) && {
            freeTierAllowedModels: Object.assign(new Set([model.id]), {
              featureRules: state.featureRules,
              apiBlockedModels: state.apiBlockedModels,
            }),
          }),
          call: { feature: 'chat', viaApiKey: opts?.viaApiKey },
          featureAdminRoleWithheld: opts?.featureAdminRoleWithheld,
        });
        await admission.assert(model.id);
        return { refund: async () => {}, settle: async () => 0 };
      },
  };
});

import { assertOwnerCanAfford, completionCeilingUsd, isCreditsEnforced } from '../billing/meterPlatformCompletion';
import {
  assertOwnerCanFundWake,
  missionWakeMeter,
  MissionModelRefusedError,
  MissionPayerLostError,
  resolveMissionPayer,
} from './wakeMetering';

vi.mock('@bike4mind/llm-adapters', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/llm-adapters')>()),
  getAvailableModels: async () => [{ id: DEFAULT_WAKE_MODEL_ID }, { id: 'custom-model' }],
}));
vi.mock('./resolveBackend', async importOriginal => ({
  ...(await importOriginal<typeof import('./resolveBackend')>()),
  buildSystemApiKeyTable: async () => ({}),
}));

const store = {
  loadCharter: async () => ({ identity: { ownerUserId: 'owner' } }),
} as unknown as DeepAgentStore;
const model = { id: 'mission-model' } as unknown as ModelInfo;

beforeEach(() => {
  state.disabled = false;
  state.ownerIsAdmin = false;
  state.restricted = false;
  state.failure = undefined;
  state.featureRules = undefined;
  state.apiBlockedModels = undefined;
});

describe('mission payer', () => {
  const wake = async (billingOrganizationId?: string | null) => {
    const missionStore = {
      loadCharter: async () => ({ identity: { ownerUserId: 'owner' }, billingOrganizationId }),
    } as unknown as DeepAgentStore;
    return (await missionWakeMeter(missionStore, 'mission', new Logger()))(model, [], 100);
  };

  beforeEach(() => {
    vi.clearAllMocks();
    state.findMembershipOrgIds.mockReset().mockResolvedValue(['org-1']);
  });

  it.each(['org-1', null, undefined])('bills a wake to the stored payer %s', async payer => {
    await wake(payer);
    expect(state.meterOptions).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ organizationId: payer }));
  });

  it('checks the owner still belongs to the stored organization, and only then', async () => {
    await wake('org-1');
    expect(state.findMembershipOrgIds).toHaveBeenCalledExactlyOnceWith('owner');
    await wake(null);
    await wake();
    expect(state.findMembershipOrgIds).toHaveBeenCalledOnce();
  });

  it.each([true, false])('requires current membership before allowing an org wake (admin %s)', async isAdmin => {
    state.ownerIsAdmin = isAdmin;
    state.findMembershipOrgIds.mockResolvedValue(['home']);
    await expect(wake('org-1')).rejects.toBeInstanceOf(MissionPayerLostError);
    expect(state.meterOptions).not.toHaveBeenCalled();
  });

  it('leaves a failed membership lookup retryable', async () => {
    const error = new Error('database unavailable');
    state.findMembershipOrgIds.mockRejectedValue(error);
    await expect(wake('org-1')).rejects.toBe(error);
  });

  it.each([
    ['org-1', 'org-1'],
    [null, null],
  ])('checks that payer %s can fund the first wake', async (payer, lookedUp) => {
    state.findMembershipOrgIds.mockResolvedValue(['org-1', 'home']);
    vi.mocked(isCreditsEnforced).mockResolvedValue(true);
    vi.mocked(completionCeilingUsd).mockReturnValue(0.01);
    state.orgFindById.mockResolvedValue({ id: 'org', currentCredits: 1_000_000 });
    const owner = { id: 'owner', organizationId: 'home', currentCredits: 0 } as never;
    const check = assertOwnerCanFundWake(owner, new Logger(), payer);
    if (lookedUp) {
      await expect(check).resolves.toBeUndefined();
      expect(state.orgFindById).toHaveBeenCalledExactlyOnceWith(lookedUp);
    } else {
      await expect(check).rejects.toMatchObject({ statusCode: 422 });
      expect(state.orgFindById).not.toHaveBeenCalled();
    }
    expect(assertOwnerCanAfford).toHaveBeenCalledExactlyOnceWith(owner, payer);
  });

  it.each([
    { named: undefined, memberOf: ['home'], payer: 'home' },
    { named: undefined, memberOf: [], payer: null },
    { named: 'org-1', memberOf: ['home', 'org-1'], payer: 'org-1' },
    { named: null, memberOf: ['home'], payer: null },
  ])('records $payer for a mission naming $named when the owner belongs to $memberOf', async c => {
    state.findMembershipOrgIds.mockResolvedValue(c.memberOf);
    const owner = { id: 'owner', organizationId: 'home' } as never;
    expect(await resolveMissionPayer(owner, c.named)).toBe(c.payer);
  });

  it('refuses to record an organization the owner does not belong to', async () => {
    state.findMembershipOrgIds.mockResolvedValue(['home']);
    const owner = { id: 'owner', isAdmin: true, organizationId: 'home' } as never;
    await expect(resolveMissionPayer(owner, 'org-1')).rejects.toBeInstanceOf(MissionPayerLostError);
  });

  it('refuses enrollment before checking credits if the owner is outside the selected organization', async () => {
    state.findMembershipOrgIds.mockResolvedValue(['home']);
    const owner = { id: 'owner', isAdmin: true, organizationId: 'home' } as never;
    await expect(assertOwnerCanFundWake(owner, new Logger(), 'org-1')).rejects.toBeInstanceOf(MissionPayerLostError);
    expect(assertOwnerCanAfford).not.toHaveBeenCalled();
  });

  it('refuses enrollment if the selected organization disappears after the membership check', async () => {
    vi.mocked(isCreditsEnforced).mockResolvedValue(true);
    vi.mocked(completionCeilingUsd).mockReturnValue(0.01);
    state.orgFindById.mockResolvedValue(null);
    const fundedOwner = { id: 'owner', organizationId: 'home', currentCredits: 1_000_000 } as never;
    await expect(assertOwnerCanFundWake(fundedOwner, new Logger(), 'org-1')).rejects.toBeInstanceOf(
      MissionPayerLostError
    );
    expect(state.orgFindById).toHaveBeenCalledExactlyOnceWith('org-1');
  });

  it('prices the requested model against the same payer used at admission', async () => {
    vi.mocked(isCreditsEnforced).mockResolvedValue(true);
    vi.mocked(completionCeilingUsd).mockReturnValue(0.01);
    state.orgFindById.mockResolvedValue({ id: 'org-1', currentCredits: 1_000_000 });
    const owner = { id: 'owner', organizationId: 'home' } as never;
    await assertOwnerCanFundWake(owner, new Logger(), 'org-1', 'custom-model');
    expect(completionCeilingUsd).toHaveBeenCalledExactlyOnceWith({ id: 'custom-model' }, [], 8000);
    expect(state.orgFindById).toHaveBeenCalledExactlyOnceWith('org-1');
  });
});

describe('missionWakeMeter API key signal', () => {
  const wake = async (apiKeyModelAdmission?: Charter['apiKeyModelAdmission']) => {
    const missionStore = {
      loadCharter: async () => ({ identity: { ownerUserId: 'owner' }, apiKeyModelAdmission }),
    } as unknown as DeepAgentStore;
    const meter = await missionWakeMeter(missionStore, 'mission', new Logger());
    return meter(model, [], 100);
  };

  it('admits the wakes of a mission created with an API key as API key calls', async () => {
    state.featureRules = { chat: { allowApiKey: false } };
    await expect(wake({ adminRoleWithheld: true })).rejects.toBeInstanceOf(MissionModelRefusedError);
  });

  it('admits a mission stored before the field existed as before', async () => {
    state.featureRules = { chat: { allowApiKey: false } };
    await expect(wake()).resolves.toBeDefined();
  });

  it('applies a scoped key feature rule using the original scope when the owner is now an admin', async () => {
    state.featureRules = { chat: { allowApiKey: false } };
    state.ownerIsAdmin = true;
    await expect(wake({ adminRoleWithheld: true })).rejects.toBeInstanceOf(MissionModelRefusedError);
    await expect(wake({ adminRoleWithheld: false })).resolves.toBeDefined();
  });

  it('refuses a model blocked for free API use only to a mission created with an API key', async () => {
    state.apiBlockedModels = [model.id];
    await expect(wake({ adminRoleWithheld: true })).rejects.toBeInstanceOf(MissionModelRefusedError);
    await expect(wake()).resolves.toBeDefined();
  });

  it('changes nothing for a mission created with an API key while there are no rules', async () => {
    state.featureRules = {};
    await expect(wake({ adminRoleWithheld: true })).resolves.toBeDefined();
  });
});

describe('missionWakeMeter admission refusals', () => {
  it.each(['disabled', 'restricted'] as const)(
    'classifies a %s model as a permanent mission refusal',
    async refusal => {
      state[refusal] = true;
      const meter = await missionWakeMeter(store, 'mission', new Logger());

      await expect(meter(model, [], 100)).rejects.toBeInstanceOf(MissionModelRefusedError);
    }
  );

  it('keeps a spend freeze as spend_frozen rather than a model refusal', async () => {
    const error = spendFrozenError({ scopeType: 'User', frozenAt: new Date('2026-11-01T00:00:00Z') });
    state.failure = error;
    const meter = await missionWakeMeter(store, 'mission', new Logger());

    await expect(meter(model, [], 100)).rejects.toBe(error);
  });

  it('leaves an infrastructure failure retryable', async () => {
    const error = new Error('database unavailable');
    state.failure = error;
    const meter = await missionWakeMeter(store, 'mission', new Logger());

    await expect(meter(model, [], 100)).rejects.toBe(error);
  });

  it('passes an account-standing refusal through unwrapped so the wake defers', async () => {
    const error = new ForbiddenError(AI_ACCESS_PENDING_REVIEW_MESSAGE);
    state.failure = error;
    const meter = await missionWakeMeter(store, 'mission', new Logger());

    await expect(meter(model, [], 100)).rejects.toBe(error);
  });
});
