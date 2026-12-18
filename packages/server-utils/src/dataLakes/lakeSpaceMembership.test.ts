import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockIsFeatureEnabled, mockFindIdsForUser } = vi.hoisted(() => ({
  mockIsFeatureEnabled: vi.fn(),
  mockFindIdsForUser: vi.fn(),
}));
vi.mock('../middlewares/featureFlag', () => ({ isFeatureEnabled: mockIsFeatureEnabled }));
vi.mock('@bike4mind/database/models/infra/admin/SpaceModel', () => ({
  spaceRepository: { findIdsForUser: mockFindIdsForUser },
}));

import { liveSpaceIdsForUser } from './lakeSpaceMembership';

describe('liveSpaceIdsForUser', () => {
  beforeEach(() => {
    mockIsFeatureEnabled.mockReset();
    mockFindIdsForUser.mockReset();
    mockFindIdsForUser.mockResolvedValue(['s1', 's2']);
  });

  it('returns the repository ids when EnableSpaces is on', async () => {
    mockIsFeatureEnabled.mockResolvedValue(true);

    expect(await liveSpaceIdsForUser('u1')).toEqual(['s1', 's2']);
    expect(mockIsFeatureEnabled).toHaveBeenCalledWith('EnableSpaces');
    expect(mockFindIdsForUser).toHaveBeenCalledWith('u1');
  });

  it('returns [] without reading the repository when EnableSpaces is off', async () => {
    mockIsFeatureEnabled.mockResolvedValue(false);

    expect(await liveSpaceIdsForUser('u1')).toEqual([]);
    expect(mockFindIdsForUser).not.toHaveBeenCalled();
  });
});
