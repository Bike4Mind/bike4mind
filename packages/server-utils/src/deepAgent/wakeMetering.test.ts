import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Charter, DeepAgentStore } from '@bike4mind/agents';
import { ForbiddenError, spendFrozenError, type FreeTierFeatureAccess, type ModelInfo } from '@bike4mind/common';
import { AI_ACCESS_PENDING_REVIEW_MESSAGE } from '@bike4mind/services/userService/accountState';
import { Logger } from '@bike4mind/observability';

const state = vi.hoisted(() => ({
  disabled: false,
  ownerIsAdmin: false,
  restricted: false,
  failure: undefined as Error | undefined,
  featureRules: undefined as FreeTierFeatureAccess | undefined,
  apiBlockedModels: undefined as string[] | undefined,
}));
vi.mock('@bike4mind/database', () => ({
  organizationRepository: {},
  userRepository: { findById: async () => ({ id: 'owner', tags: [], isAdmin: state.ownerIsAdmin }) },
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
        opts?: { viaApiKey?: boolean; featureAdminRoleWithheld?: boolean }
      ) =>
      async (model: ModelInfo) => {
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

import { missionWakeMeter, MissionModelRefusedError } from './wakeMetering';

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
