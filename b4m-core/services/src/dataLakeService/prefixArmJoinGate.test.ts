import { describe, expect, it, vi } from 'vitest';
import { gateNewFilePrefixArmJoins } from './prefixArmJoinGate';
import type { MembershipLake } from './lakeMembership';

const lake = (overrides: Partial<MembershipLake> = {}) =>
  ({
    id: 'lake1',
    fileTagPrefix: 'lk:',
    datalakeTag: 'datalake:lake',
    createdByUserId: 'owner',
    status: 'active',
    ...overrides,
  }) as MembershipLake;

const adapters = (lakes: MembershipLake[], grants: unknown[] = []) => ({
  db: {
    dataLakes: { find: vi.fn().mockResolvedValue(lakes) },
    dataLakeAccessGrants: { listActiveByLakes: vi.fn().mockResolvedValue(grants) },
  },
});

const owner = { userId: 'owner', isAdmin: false, administeredOrgIds: [] };
const movedAway = [{ dataLakeId: 'lake1', principalType: 'user', principalId: 'new-owner', role: 'owner' }];

describe('gateNewFilePrefixArmJoins', () => {
  it('skips the lake lookup when no tag could carry a prefix', async () => {
    const a = adapters([lake()]);
    expect(await gateNewFilePrefixArmJoins(owner, 'owner', ['plain'], a as never)).toEqual(new Set());
    expect(a.db.dataLakes.find).not.toHaveBeenCalled();
  });

  it('lets the current owner join through the prefix', async () => {
    expect(await gateNewFilePrefixArmJoins(owner, 'owner', ['lk:x'], adapters([lake()]) as never)).toEqual(new Set());
  });

  it('refuses a creator whose ownership moved away, naming the tag', async () => {
    await expect(
      gateNewFilePrefixArmJoins(owner, 'owner', ['lk:x'], adapters([lake()], movedAway) as never)
    ).rejects.toThrow('via tag "lk:x"');
  });

  it('returns the refused signal tags in drop mode', async () => {
    const refused = await gateNewFilePrefixArmJoins(owner, 'owner', ['lk:x', 'keep'], {
      ...adapters([lake()], movedAway),
      dropRefused: true,
    } as never);
    expect(refused).toEqual(new Set(['lk:x']));
  });

  it('refuses a join when no grants repository is wired', async () => {
    const a = { db: { dataLakes: { find: vi.fn().mockResolvedValue([lake()]) } } };
    await expect(gateNewFilePrefixArmJoins(owner, 'owner', ['lk:x'], a as never)).rejects.toThrow('via tag "lk:x"');
    expect(await gateNewFilePrefixArmJoins(owner, 'owner', ['lk:x'], { ...a, dropRefused: true } as never)).toEqual(
      new Set(['lk:x'])
    );
  });

  it('uses pre-resolved candidate lakes without querying', async () => {
    const a = adapters([]);
    await expect(
      gateNewFilePrefixArmJoins({ ...owner, userId: 'stranger' }, 'owner', ['lk:x'], {
        ...a,
        candidateLakes: [lake()],
      } as never)
    ).rejects.toThrow('via tag "lk:x"');
    expect(a.db.dataLakes.find).not.toHaveBeenCalled();
  });
});
