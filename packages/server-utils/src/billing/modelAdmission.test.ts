import type { IUserDocument, ModelInfo } from '@bike4mind/common';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { loadFreeTierAllowedModels } = vi.hoisted(() => ({ loadFreeTierAllowedModels: vi.fn() }));

vi.mock('@bike4mind/services/llm/modelAdmission', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/services/llm/modelAdmission')>()),
  loadFreeTierAllowedModels,
  loadModelConfigurations: vi.fn(async () => []),
}));
vi.mock('@bike4mind/database/models/infra/ops/AdminSettingsModel', () => ({ adminSettingsRepository: {} }));
vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', () => ({ organizationRepository: {} }));
vi.mock('@bike4mind/utils/settings', () => ({
  getSettingsMap: vi.fn(async () => ({})),
  getSettingsValue: () => false,
}));
vi.mock('../entitlements/index', () => ({ getUserEntitlements: vi.fn(async () => []) }));
vi.mock('./userLimitEvents', () => ({ recordPaidPlanRefusal: vi.fn() }));

import { createModelAdmission } from './modelAdmission';

const BLOCKED = 'claude-fable-5-2';
const models = [{ id: BLOCKED, type: 'text', name: 'Fable', backend: 'anthropic' } as unknown as ModelInfo];
const freeUser = { id: 'user-1', isAdmin: false, tags: [] } as unknown as IUserDocument;

describe('createModelAdmission', () => {
  beforeEach(() => {
    loadFreeTierAllowedModels.mockResolvedValue(
      Object.assign(new Set<string>(), { textModelsOpen: true, apiBlockedModels: [BLOCKED] })
    );
  });

  it('passes directApi through, so the API block list applies to a signed-in completions call', async () => {
    const direct = await createModelAdmission(freeUser, models, false, { directApi: true });
    const webChat = await createModelAdmission(freeUser, models, false, {});

    await expect(direct.admits(BLOCKED)).resolves.toBe(false);
    await expect(webChat.admits(BLOCKED)).resolves.toBe(true);
  });
});
