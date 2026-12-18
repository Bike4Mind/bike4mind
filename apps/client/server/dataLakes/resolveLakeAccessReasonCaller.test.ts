import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { AccessContext } from '@bike4mind/common';
import type { Logger } from '@bike4mind/observability';

const mocks = vi.hoisted(() => ({
  grantedLakeReachFor: vi.fn(),
  resolveEnforceReadGrantsResult: vi.fn(),
  listSpaceReaderLakes: vi.fn(),
  listForUser: vi.fn(),
  resolveCallerFollowedLakeIds: vi.fn(),
}));

vi.mock('@bike4mind/database/models/infra/ops/AdminSettingsModel', () => ({ adminSettingsRepository: {} }));
vi.mock('@bike4mind/database/models/ai/DataLakeAccessGrantModel', () => ({
  dataLakeAccessGrantRepository: { listSpaceReaderLakes: mocks.listSpaceReaderLakes },
}));
vi.mock('@bike4mind/database/models/infra/admin/SpaceModel', () => ({
  spaceRepository: { listForUser: mocks.listForUser },
}));
vi.mock('@bike4mind/services/dataLakeService/resolveLakeReadAccess', () => ({
  grantedLakeReachFor: mocks.grantedLakeReachFor,
  resolveEnforceReadGrantsResult: mocks.resolveEnforceReadGrantsResult,
}));
vi.mock('./resolveCallerFollowedLakeIds', () => ({
  resolveCallerFollowedLakeIds: mocks.resolveCallerFollowedLakeIds,
}));

import { resolveLakeAccessReasonCaller } from './resolveLakeAccessReasonCaller';

const logger = {} as Logger;
const ctx = (over: Partial<AccessContext> = {}) =>
  ({
    userId: 'u1',
    organizationIds: ['org1'],
    userTags: [],
    entitlementKeys: [],
    spaceIds: ['sp1', 'sp2'],
    ...over,
  }) as AccessContext;
const reach = (grantedLakeIds: string[], orgGrantedLakes: Record<string, string[]> = {}) => ({
  grantedLakeIds,
  orgGrantedLakes,
});

beforeEach(() => {
  vi.resetAllMocks();
  mocks.resolveEnforceReadGrantsResult.mockResolvedValue({ enforced: true });
  mocks.resolveCallerFollowedLakeIds.mockResolvedValue(undefined);
  mocks.listForUser.mockResolvedValue([
    { id: 'sp1', name: 'Research' },
    { id: 'sp2', name: 'Ops' },
  ]);
});

describe('resolveLakeAccessReasonCaller spaceSharedLakes', () => {
  it('maps lakes reached only through a Space to one of the caller Spaces', async () => {
    mocks.grantedLakeReachFor.mockImplementation(async (...args: unknown[]) =>
      (args[4] as string[]).length > 0 ? reach(['direct', 'viaSpace'], { org1: ['orgViaSpace'] }) : reach(['direct'])
    );
    mocks.listSpaceReaderLakes.mockResolvedValue([
      { dataLakeId: 'viaSpace', lakeOrganizationId: null, spaceIds: ['spX', 'sp2'] },
      { dataLakeId: 'orgViaSpace', lakeOrganizationId: 'org1', spaceIds: ['sp1'] },
      { dataLakeId: 'direct', lakeOrganizationId: null, spaceIds: ['sp1'] },
    ]);

    const { caller } = await resolveLakeAccessReasonCaller(ctx(), logger);

    expect(caller.spaceSharedLakes).toEqual({
      viaSpace: { id: 'sp2', name: 'Ops' },
      orgViaSpace: { id: 'sp1', name: 'Research' },
    });
    expect(mocks.listSpaceReaderLakes).toHaveBeenCalledWith(['sp1', 'sp2'], { activeAsOf: expect.any(Date) });
    expect(mocks.listForUser).toHaveBeenCalledWith('u1');
  });

  it('leaves out a lake that a direct user grant also reaches', async () => {
    mocks.grantedLakeReachFor.mockResolvedValue(reach(['both']));
    mocks.listSpaceReaderLakes.mockResolvedValue([{ dataLakeId: 'both', lakeOrganizationId: null, spaceIds: ['sp1'] }]);

    const { caller } = await resolveLakeAccessReasonCaller(ctx(), logger);

    expect(caller.spaceSharedLakes).toEqual({});
  });

  it('is empty and skips the Space lookups when readers are not enforced', async () => {
    mocks.resolveEnforceReadGrantsResult.mockResolvedValue({ enforced: false });
    mocks.grantedLakeReachFor.mockResolvedValue(reach(['a']));

    const { caller } = await resolveLakeAccessReasonCaller(ctx(), logger);

    expect(caller.spaceSharedLakes).toEqual({});
    expect(mocks.listSpaceReaderLakes).not.toHaveBeenCalled();
    expect(mocks.listForUser).not.toHaveBeenCalled();
  });

  it('is empty and skips the Space lookups when the caller has no Spaces', async () => {
    mocks.grantedLakeReachFor.mockResolvedValue(reach(['a']));

    const { caller } = await resolveLakeAccessReasonCaller(ctx({ spaceIds: [] }), logger);

    expect(caller.spaceSharedLakes).toEqual({});
    expect(mocks.listSpaceReaderLakes).not.toHaveBeenCalled();
    expect(mocks.listForUser).not.toHaveBeenCalled();
  });
});
