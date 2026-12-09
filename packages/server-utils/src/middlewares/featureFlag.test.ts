import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Request, Response } from 'express';

const { getSettingByNameMock } = vi.hoisted(() => ({ getSettingByNameMock: vi.fn() }));

vi.mock('@bike4mind/utils/settings', () => ({ getSettingByName: getSettingByNameMock }));
vi.mock('@bike4mind/database/models/infra/ops/AdminSettingsModel', () => ({ adminSettingsRepository: {} }));
// EnableMementos is a defaultValue:true boolean flag - the case where an admin-disabled
// value must NOT fall back to the (enabled) default.
// ContributedDefaultOn stands in for a registered extension setting: resolvable, but absent from settingsMap.
vi.mock('@bike4mind/common', () => {
  const settingsMap: Record<string, { defaultValue: unknown }> = { EnableMementos: { defaultValue: true } };
  const contributed: Record<string, { defaultValue: unknown }> = { ContributedDefaultOn: { defaultValue: true } };
  return { settingsMap, resolveSettingDefinition: (key: string) => settingsMap[key] ?? contributed[key] };
});

import { isFeatureEnabled, requireFeatureEnabled } from './featureFlag';

type SettingKeyArg = Parameters<typeof requireFeatureEnabled>[0];

const mkCtx = () => {
  const json = vi.fn();
  const res = { status: vi.fn(() => ({ json })), json } as unknown as Response;
  const req = { requestId: 'r1' } as unknown as Request;
  const next = vi.fn();
  return { req, res, next };
};

describe('requireFeatureEnabled - admin-disabled defaultValue:true flag stays disabled', () => {
  beforeEach(() => getSettingByNameMock.mockReset());

  it('denies (403) when the stored value is boolean false, not falling back to the default true', async () => {
    getSettingByNameMock.mockResolvedValue(false);
    const { req, res, next } = mkCtx();
    await requireFeatureEnabled('EnableMementos' as SettingKeyArg)(req, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
  });

  it('admits when the flag is enabled', async () => {
    getSettingByNameMock.mockResolvedValue(true);
    const { req, res, next } = mkCtx();
    await requireFeatureEnabled('EnableMementos' as SettingKeyArg)(req, res, next);
    expect(next).toHaveBeenCalled();
  });

  it('falls back to the default when the setting is absent (null)', async () => {
    getSettingByNameMock.mockResolvedValue(null);
    const { req, res, next } = mkCtx();
    await requireFeatureEnabled('EnableMementos' as SettingKeyArg)(req, res, next);
    expect(next).toHaveBeenCalled();
  });
});

describe('isFeatureEnabled', () => {
  beforeEach(() => getSettingByNameMock.mockReset());

  it('reads a stored false as off even when the default is true', async () => {
    getSettingByNameMock.mockResolvedValue(false);
    await expect(isFeatureEnabled('EnableMementos')).resolves.toBe(false);
  });

  it('falls back to the default when the setting is absent', async () => {
    getSettingByNameMock.mockResolvedValue(null);
    await expect(isFeatureEnabled('EnableMementos')).resolves.toBe(true);
  });

  it('falls back to a contributed setting default when the setting is absent', async () => {
    getSettingByNameMock.mockResolvedValue(null);
    await expect(isFeatureEnabled('ContributedDefaultOn' as SettingKeyArg)).resolves.toBe(true);
  });

  it('reads through the cache by default and bypasses it when skipCache is set', async () => {
    getSettingByNameMock.mockResolvedValue(true);
    await isFeatureEnabled('EnableMementos');
    expect(getSettingByNameMock).toHaveBeenLastCalledWith('EnableMementos', expect.anything(), undefined);
    await isFeatureEnabled('EnableMementos', { skipCache: true });
    expect(getSettingByNameMock).toHaveBeenLastCalledWith('EnableMementos', expect.anything(), { skipCache: true });
  });

  // `Once`: under vitest 4.1 a persistent rejected mock after a beforeEach reset is reported as a
  // test error even when the code under test catches it.
  it('propagates a read error so callers fail closed', async () => {
    const readError = new Error('db down');
    getSettingByNameMock.mockRejectedValueOnce(readError);
    await expect(isFeatureEnabled('EnableMementos')).rejects.toBe(readError);
  });
});
