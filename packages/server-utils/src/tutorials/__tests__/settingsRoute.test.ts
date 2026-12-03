// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { createMocks } from 'node-mocks-http';
import { makeChain } from './chain';

const { isFeatureEnabledMock } = vi.hoisted(() => ({ isFeatureEnabledMock: vi.fn() }));

vi.mock('../../middlewares/featureFlag', () => ({ isFeatureEnabled: isFeatureEnabledMock }));
vi.mock('@bike4mind/database/models/infra/ops/AdminSettingsModel', () => ({ AdminSettings: {} }));
vi.mock('@bike4mind/db-core', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/db-core')>()),
  withTransaction: vi.fn(),
}));
vi.mock('@bike4mind/utils/settings', () => ({ invalidateSettingsCache: vi.fn() }));
vi.mock('../../utils/adminSettingsAudit', () => ({ recordAdminSettingChange: vi.fn() }));

import { settingsRoute } from '../routes/settingsRoute';
import { CORE_TUTORIAL_SETTING } from '../settingName';

describe('settingsRoute GET', () => {
  it('reads the switch uncached, so a save made on another instance shows on the next load', async () => {
    isFeatureEnabledMock.mockResolvedValue(true);
    const route = settingsRoute({
      api: (() => makeChain()) as never,
      settingName: CORE_TUTORIAL_SETTING,
      isAdmin: () => true,
    });
    const { req, res } = createMocks({ method: 'GET' });
    await (route as unknown as (a: unknown, b: unknown) => Promise<void>)(req, res);

    expect(isFeatureEnabledMock).toHaveBeenCalledWith(CORE_TUTORIAL_SETTING, { skipCache: true });
    expect(res._getJSONData()).toEqual({ enabled: true });
  });
});
