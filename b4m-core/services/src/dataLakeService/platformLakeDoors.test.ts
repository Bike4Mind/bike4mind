import { describe, it, expect, vi } from 'vitest';
import type { IDataLakeAccessGrantDocument, IDataLakeDocument } from '@bike4mind/common';
import { archiveDataLake } from './archiveDataLake';
import { demoteDataLake } from './demoteDataLake';
import { deleteDataLake } from './deleteDataLake';
import { authorizeLakeTransfer } from './transferLakeOwnership';
import { offerLakeOwnership } from './lakeOwnershipOffer';

const lake = (over: Partial<IDataLakeDocument> = {}): IDataLakeDocument =>
  ({
    id: 'lake1',
    name: 'Lake',
    createdByUserId: 'creator',
    status: 'active',
    ...over,
  }) as IDataLakeDocument;

const curatorGrant = {
  principalType: 'user',
  principalId: 'curator',
  role: 'curator',
} as IDataLakeAccessGrantDocument;

const curator = { userId: 'curator', isAdmin: false, organizationIds: [] as string[] };
const admin = { userId: 'admin', isAdmin: true, organizationIds: [] as string[] };

/** Enough adapter for the gate; a call that gets past it dies on a missing adapter, which the allowed cases tolerate. */
const adapters = (doc: IDataLakeDocument) =>
  ({
    db: {
      dataLakes: { findById: vi.fn(async () => doc) },
      dataLakeAccessGrants: { listByLake: vi.fn(async () => [curatorGrant]) },
      users: { findById: vi.fn(async () => ({ id: 'newOwner' })) },
      organizations: { findById: vi.fn(async () => null) },
    },
  }) as never;

const PERMISSION = /do not have permission to/;

describe.each([
  ['archiveDataLake', archiveDataLake],
  ['demoteDataLake', demoteDataLake],
  ['deleteDataLake', deleteDataLake],
] as const)('%s on a platform lake', (_name, door) => {
  const platform = lake({ ownerKind: 'platform' });

  it('refuses a curator who manages it through a grant', async () => {
    await expect(door(curator, 'lake1', adapters(platform))).rejects.toThrow(PERMISSION);
  });

  it('passes the gate for a platform admin', async () => {
    await expect(door(admin, 'lake1', adapters(platform))).rejects.not.toThrow(PERMISSION);
  });

  it('still admits a curator on a personal lake', async () => {
    await expect(door(curator, 'lake1', adapters(lake()))).rejects.not.toThrow(PERMISSION);
  });
});

describe('transfer doors on a platform lake', () => {
  const platform = lake({ ownerKind: 'platform' });
  const grants = [{ principalType: 'user', principalId: 'creator', role: 'owner' }] as const;
  const owner = { userId: 'creator', isAdmin: false, organizationIds: [] as string[] };
  const REFUSAL = /platform data lake cannot be transferred/;

  it('authorizeLakeTransfer refuses a curator, the owner grant holder and an admin', async () => {
    for (const actor of [curator, owner, admin]) {
      await expect(authorizeLakeTransfer(actor, platform, [...grants], 'newOwner', adapters(platform))).rejects.toThrow(
        REFUSAL
      );
    }
  });

  it('offerLakeOwnership refuses before opening an offer', async () => {
    await expect(offerLakeOwnership(admin, platform, [...grants], 'newOwner', adapters(platform))).rejects.toThrow(
      REFUSAL
    );
  });

  it('authorizeLakeTransfer on an org lake is not refused as a platform lake', async () => {
    const org = lake({ organizationId: 'org1' });
    await expect(authorizeLakeTransfer(admin, org, [...grants], 'newOwner', adapters(org))).rejects.not.toThrow(
      REFUSAL
    );
  });
});
