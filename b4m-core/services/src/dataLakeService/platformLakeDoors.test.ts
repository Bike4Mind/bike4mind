import { describe, it, expect, vi } from 'vitest';
import type { IDataLakeAccessGrantDocument, IDataLakeDocument } from '@bike4mind/common';
import { archiveDataLake } from './archiveDataLake';
import { demoteDataLake } from './demoteDataLake';
import { deleteDataLake } from './deleteDataLake';
import { authorizeLakeTransfer } from './transferLakeOwnership';
import { offerLakeOwnership } from './lakeOwnershipOffer';
import { setLakeVisibility } from './setLakeVisibility';
import { acceptDataLakePurge } from './acceptDataLakePurge';
import { unarchiveDataLake } from './unarchiveDataLake';
import { restoreDeletedDataLake } from './restoreDeletedDataLake';
import { promoteDataLake } from './promoteDataLake';
import { updateDataLake } from './updateDataLake';
import { grantLakeAccess, revokeLakeAccess } from './manageLakeGrant';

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

const caught = async (run: () => Promise<unknown>) =>
  run().then(
    () => null,
    (e: Error) => e
  );

describe.each([
  ['setLakeVisibility', (a: typeof curator, db: never) => setLakeVisibility(a, 'lake1', 'private', db)],
  ['acceptDataLakePurge', (a: typeof curator, db: never) => acceptDataLakePurge(a, 'lake1', 'claim1', db)],
  ['unarchiveDataLake', (a: typeof curator, db: never) => unarchiveDataLake(a, 'lake1', db)],
  ['restoreDeletedDataLake', (a: typeof curator, db: never) => restoreDeletedDataLake(a, 'lake1', db)],
  ['promoteDataLake', (a: typeof curator, db: never) => promoteDataLake(a, 'lake1', db)],
  [
    'updateDataLake gate edit',
    (a: typeof curator, db: never) => updateDataLake(a, 'lake1', { requiredUserTag: 'vip' }, db),
  ],
] as const)('%s on a platform lake', (_name, door) => {
  const platform = lake({ ownerKind: 'platform' });

  it('refuses a curator who manages it through a grant', async () => {
    expect((await caught(() => door(curator, adapters(platform))))?.message).toMatch(PERMISSION);
  });

  it('passes the gate for a platform admin', async () => {
    expect((await caught(() => door(admin, adapters(platform))))?.message ?? '').not.toMatch(PERMISSION);
  });

  it('still admits a curator on a personal lake', async () => {
    expect((await caught(() => door(curator, adapters(lake()))))?.message ?? '').not.toMatch(PERMISSION);
  });
});

describe('grant doors on a platform lake', () => {
  const platform = lake({ ownerKind: 'platform' });
  const held = [curatorGrant] as never;
  const input = { principalType: 'user', principalId: 'someone', role: 'reader' } as const;

  it('grantLakeAccess refuses a curator and passes the gate for an admin', async () => {
    expect((await caught(() => grantLakeAccess(curator, platform, held, input, adapters(platform))))?.message).toMatch(
      PERMISSION
    );
    expect(
      (await caught(() => grantLakeAccess(admin, platform, held, input, adapters(platform))))?.message ?? ''
    ).not.toMatch(PERMISSION);
  });

  it('revokeLakeAccess refuses a curator and passes the gate for an admin', async () => {
    const revoke = { principalType: 'user', principalId: 'someone' } as const;
    expect(
      (await caught(() => revokeLakeAccess(curator, platform, held, revoke, adapters(platform))))?.message
    ).toMatch(PERMISSION);
    expect(
      (await caught(() => revokeLakeAccess(admin, platform, held, revoke, adapters(platform))))?.message ?? ''
    ).not.toMatch(PERMISSION);
  });
});
