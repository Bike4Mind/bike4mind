// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  artifacts: true,
  platform: false,
  overrides: {} as Record<string, boolean>,
  readError: null as Error | null,
  calls: [] as unknown[],
}));
vi.mock('../middlewares/featureFlag', () => ({
  isFeatureEnabled: async (key: string) => key === 'EnableArtifacts' && state.artifacts,
}));
vi.mock('@bike4mind/database/models/infra/ops/AdminSettingsModel', () => ({ adminSettingsRepository: {} }));
vi.mock('@bike4mind/database/models/infra/ops/ScopedSettingModel', () => ({ scopedSettingsRepository: {} }));
vi.mock('@bike4mind/services/settings', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  resolveScopedSetting: async (
    key: string,
    scope: { organizationId?: string },
    _db: unknown,
    options: { readFailureMode?: string }
  ) => {
    state.calls.push({ key, organizationId: scope.organizationId, options });
    if (state.readError && options.readFailureMode === 'throw') throw state.readError;
    return { value: state.overrides[scope.organizationId ?? ''] ?? state.platform };
  },
}));

const { isOrgArtifactSharingOn } = await import('./access');
const isOn = (organizationId = 'org-a') => isOrgArtifactSharingOn({ id: 'user-1' }, organizationId);

beforeEach(() => {
  Object.assign(state, { artifacts: true, platform: false, overrides: {}, readError: null, calls: [] });
});

describe('isOrgArtifactSharingOn', () => {
  it('is off until it is turned on, and follows the organization it is asked about', async () => {
    expect(await isOn()).toBe(false);
    state.overrides = { 'org-a': true };
    expect(await isOn()).toBe(true);
    expect(await isOn('org-b')).toBe(false);
    expect(state.calls.at(-1)).toMatchObject({ key: 'EnableOrgArtifacts', organizationId: 'org-b' });
  });

  it('lets an organization turn off what the platform has on', async () => {
    state.platform = true;
    state.overrides = { 'org-a': false };
    expect(await isOn()).toBe(false);
    expect(await isOn('org-b')).toBe(true);
  });

  it('is off while artifacts are off, without reading the setting', async () => {
    Object.assign(state, { artifacts: false, platform: true });
    expect(await isOn()).toBe(false);
    expect(state.calls).toEqual([]);
  });

  it('fails instead of guessing when the setting cannot be read', async () => {
    Object.assign(state, { platform: true, readError: new Error('unavailable') });
    await expect(isOn()).rejects.toThrow('unavailable');
  });
});
