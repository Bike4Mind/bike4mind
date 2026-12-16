import { describe, it, expect, vi } from 'vitest';
import {
  PLATFORM_LAKES_SYSTEM_USER_ID,
  normalizeEntitlementKey,
  type AccessContext,
  type IDataLakeDocument,
} from '@bike4mind/common';
import { setPlatformLakeAccess } from './setPlatformLakeAccess';
import { setPlatformLakeRelease } from './setPlatformLakeRelease';
import { setPlatformLakeBudget } from './setPlatformLakeBudget';
import { classifyLakeAccess } from './classifyLakeAccess';
import type { LakeGrant } from './manageRule';

const lake = (over: Partial<IDataLakeDocument> = {}): IDataLakeDocument =>
  ({
    id: 'lake1',
    name: 'Lake',
    slug: 'lake',
    createdByUserId: PLATFORM_LAKES_SYSTEM_USER_ID,
    ownerKind: 'platform',
    status: 'active',
    isPublic: false,
    ...over,
  }) as IDataLakeDocument;

// Stateful fake: the conditional repo methods mutate the same row findById serves, so a service
// that re-reads sees what the write did.
const makeDb = (initial: IDataLakeDocument) => {
  const state = { row: { ...initial } };
  const events: Array<Record<string, unknown> & { action?: string; changes?: Array<Record<string, unknown>> }> = [];
  const db = {
    dataLakes: {
      findById: vi.fn(async () => ({ ...state.row })),
      update: vi.fn(async (d: Partial<IDataLakeDocument>) => {
        state.row = { ...state.row, ...d };
        return { ...state.row };
      }),
      activateIfDraft: vi.fn(async () => {
        if (state.row.status === 'draft' || state.row.status == null) {
          state.row.status = 'active';
          return true;
        }
        return false;
      }),
      setPlatformRelease: vi.fn(async (_id: string, released: boolean, at: Date) => {
        if (released) {
          if (state.row.releasedAt || state.row.status !== 'active') return false;
          state.row.releasedAt = at;
          return true;
        }
        if (!state.row.releasedAt) return false;
        delete state.row.releasedAt;
        return true;
      }),
      setPlatformResearchBudget: vi.fn(async (_id: string, usd: number | null) => {
        if (usd === null) delete state.row.researchBudgetMonthlyUsd;
        else state.row.researchBudgetMonthlyUsd = usd;
        return true;
      }),
    },
    dataLakeAccessGrants: { listByLake: vi.fn().mockResolvedValue([]) },
    lakeConfigChangeEvents: {
      record: vi.fn(async (e: Record<string, unknown>) => {
        events.push(e);
        return e;
      }),
    },
  };
  return { db, state, events };
};

const normalizedKey = (k: string) => normalizeEntitlementKey(k.trim());
const admin = { userId: 'admin', isAdmin: true };
const user = { userId: 'user', isAdmin: false };

describe('platform lake admin services - authorization', () => {
  it.each([
    ['access', (db: never) => setPlatformLakeAccess(user, 'lake1', { requiredUserTag: 't' }, { db })],
    ['release', (db: never) => setPlatformLakeRelease(user, 'lake1', true, { db })],
    ['budget', (db: never) => setPlatformLakeBudget(user, 'lake1', 5, { db })],
  ])('%s refuses a non-admin with a 403 error and writes nothing', async (_n, call) => {
    const { db, events } = makeDb(lake());
    await expect(call(db)).rejects.toMatchObject({ statusCode: 403 });
    expect(db.dataLakes.update).not.toHaveBeenCalled();
    expect(db.dataLakes.setPlatformRelease).not.toHaveBeenCalled();
    expect(db.dataLakes.setPlatformResearchBudget).not.toHaveBeenCalled();
    expect(events).toHaveLength(0);
  });

  it.each([
    ['access', (db: never) => setPlatformLakeAccess(admin, 'lake1', { requiredUserTag: 't' }, { db })],
    ['release', (db: never) => setPlatformLakeRelease(admin, 'lake1', true, { db })],
    ['budget', (db: never) => setPlatformLakeBudget(admin, 'lake1', 5, { db })],
  ])('%s refuses a non-platform lake with a 400 error', async (_n, call) => {
    const { db, events } = makeDb(lake({ ownerKind: undefined }));
    await expect(call(db)).rejects.toMatchObject({ statusCode: 400 });
    expect(events).toHaveLength(0);
  });
});

describe('setPlatformLakeAccess', () => {
  it('sets a normalized entitlement and a tag, and records a platform-access row', async () => {
    const { db, state, events } = makeDb(lake());
    await setPlatformLakeAccess(
      admin,
      'lake1',
      { requiredEntitlement: ' Partner:PRO ', requiredUserTag: 'clinician' },
      {
        db,
      } as never
    );
    expect(state.row.requiredEntitlement).toBe(normalizedKey(' Partner:PRO '));
    expect(state.row.requiredUserTag).toBe('clinician');
    expect(events).toHaveLength(1);
    expect(events[0].action).toBe('platform-access');
    expect(events[0].changes.map((c: { field: string }) => c.field).sort()).toEqual([
      'requiredEntitlement',
      'requiredUserTag',
    ]);
  });

  it('refuses a gate on a public lake', async () => {
    const { db, events } = makeDb(lake({ isPublic: true }));
    await expect(
      setPlatformLakeAccess(admin, 'lake1', { requiredUserTag: 'clinician' }, { db } as never)
    ).rejects.toThrow(/cannot be made public/);
    expect(db.dataLakes.update).not.toHaveBeenCalled();
    expect(events).toHaveLength(0);
  });

  it('refuses making a gated lake public, in the same call or against the stored gate', async () => {
    const gated = makeDb(lake({ requiredEntitlement: 'partner:pro' }));
    await expect(setPlatformLakeAccess(admin, 'lake1', { isPublic: true }, { db: gated.db } as never)).rejects.toThrow(
      /cannot be made public/
    );
    const fresh = makeDb(lake());
    await expect(
      setPlatformLakeAccess(admin, 'lake1', { isPublic: true, requiredUserTag: 'x' }, { db: fresh.db } as never)
    ).rejects.toThrow(/cannot be made public/);
  });

  it('lets a gate be cleared and the lake made public in one call', async () => {
    const { db, state } = makeDb(lake({ requiredUserTag: 'clinician' }));
    await setPlatformLakeAccess(admin, 'lake1', { isPublic: true, requiredUserTag: null }, { db } as never);
    expect(state.row.isPublic).toBe(true);
    expect(state.row.requiredUserTag).toBeNull();
  });

  it('works on an unreleased lake and is a no-op when nothing changes', async () => {
    const { db, events } = makeDb(lake({ requiredUserTag: 'clinician' }));
    await setPlatformLakeAccess(admin, 'lake1', { requiredUserTag: 'clinician' }, { db } as never);
    expect(db.dataLakes.update).not.toHaveBeenCalled();
    expect(events).toHaveLength(0);
  });
});

describe('setPlatformLakeRelease', () => {
  it('promotes a draft lake, then stamps releasedAt, and records promote and release', async () => {
    const { db, state, events } = makeDb(lake({ status: 'draft' }));
    const out = await setPlatformLakeRelease(admin, 'lake1', true, { db } as never);
    expect(db.dataLakes.activateIfDraft).toHaveBeenCalled();
    expect(state.row.status).toBe('active');
    expect(state.row.releasedAt).toBeInstanceOf(Date);
    expect(out.releasedAt).toBeInstanceOf(Date);
    expect(events.map(e => e.action)).toEqual(['promote', 'release']);
  });

  it('does not stamp releasedAt when promotion fails', async () => {
    const { db, state } = makeDb(lake({ status: 'draft' }));
    db.dataLakes.activateIfDraft.mockResolvedValue(false);
    await expect(setPlatformLakeRelease(admin, 'lake1', true, { db } as never)).rejects.toMatchObject({
      statusCode: 400,
    });
    expect(db.dataLakes.setPlatformRelease).not.toHaveBeenCalled();
    expect(state.row.releasedAt).toBeUndefined();
  });

  it.each(['archived', 'deleted', 'archiving', 'purging'])('refuses a lake in %s status', async status => {
    const { db, events } = makeDb(lake({ status: status as IDataLakeDocument['status'] }));
    await expect(setPlatformLakeRelease(admin, 'lake1', true, { db } as never)).rejects.toMatchObject({
      statusCode: 400,
    });
    expect(db.dataLakes.setPlatformRelease).not.toHaveBeenCalled();
    expect(events).toHaveLength(0);
  });

  it('releases an active lake once, and a repeat is idempotent and records nothing more', async () => {
    const { db, state, events } = makeDb(lake());
    await setPlatformLakeRelease(admin, 'lake1', true, { db } as never);
    const first = state.row.releasedAt;
    await setPlatformLakeRelease(admin, 'lake1', true, { db } as never);
    expect(state.row.releasedAt).toBe(first);
    expect(events.map(e => e.action)).toEqual(['release']);
  });

  it('promotes a released lake that was demoted to draft, leaving releasedAt in place', async () => {
    const releasedAt = new Date('2026-01-01');
    const { db, state, events } = makeDb(lake({ status: 'draft', releasedAt }));
    const out = await setPlatformLakeRelease(admin, 'lake1', true, { db } as never);
    expect(db.dataLakes.activateIfDraft).toHaveBeenCalled();
    expect(state.row.status).toBe('active');
    expect(out.releasedAt).toBe(releasedAt);
    expect(events.map(e => e.action)).toEqual(['promote']);
  });

  it('treats a lost race as success when another call already released it', async () => {
    const { db, state, events } = makeDb(lake());
    db.dataLakes.setPlatformRelease.mockImplementationOnce(async () => {
      state.row.releasedAt = new Date();
      return false;
    });
    const out = await setPlatformLakeRelease(admin, 'lake1', true, { db } as never);
    expect(out.releasedAt).toBeInstanceOf(Date);
    expect(events).toHaveLength(0);
  });

  it('pull back clears releasedAt, records pull-back, and a repeat records nothing', async () => {
    const { db, state, events } = makeDb(lake({ releasedAt: new Date('2026-01-01T00:00:00Z') }));
    await setPlatformLakeRelease(admin, 'lake1', false, { db } as never);
    expect(state.row.releasedAt).toBeUndefined();
    await setPlatformLakeRelease(admin, 'lake1', false, { db } as never);
    expect(events.map(e => e.action)).toEqual(['pull-back']);
    expect(events[0].changes[0]).toMatchObject({ field: 'releasedAt', before: '2026-01-01T00:00:00.000Z' });
  });

  it('can pull back an archived lake', async () => {
    const { db, state } = makeDb(lake({ status: 'archived', releasedAt: new Date() }));
    await setPlatformLakeRelease(admin, 'lake1', false, { db } as never);
    expect(state.row.releasedAt).toBeUndefined();
  });
});

describe('setPlatformLakeBudget', () => {
  it('sets a budget and records platform-budget', async () => {
    const { db, state, events } = makeDb(lake());
    await setPlatformLakeBudget(admin, 'lake1', 25, { db } as never);
    expect(state.row.researchBudgetMonthlyUsd).toBe(25);
    expect(events[0].action).toBe('platform-budget');
    expect(events[0].changes[0]).toMatchObject({ field: 'researchBudgetMonthlyUsd', after: 25 });
  });

  it('accepts zero, and null unsets the field so the default applies', async () => {
    const { db, state, events } = makeDb(lake({ researchBudgetMonthlyUsd: 10 }));
    await setPlatformLakeBudget(admin, 'lake1', 0, { db } as never);
    expect(state.row.researchBudgetMonthlyUsd).toBe(0);
    await setPlatformLakeBudget(admin, 'lake1', null, { db } as never);
    expect(state.row.researchBudgetMonthlyUsd).toBeUndefined();
    expect(events).toHaveLength(2);
    expect(events[1].changes[0]).toMatchObject({ field: 'researchBudgetMonthlyUsd', before: 0 });
    expect(events[1].changes[0].after).toBeUndefined();
  });

  it('refuses a negative value and no-ops on an unchanged one', async () => {
    const { db, events } = makeDb(lake({ researchBudgetMonthlyUsd: 10 }));
    await expect(setPlatformLakeBudget(admin, 'lake1', -1, { db } as never)).rejects.toMatchObject({ statusCode: 400 });
    await setPlatformLakeBudget(admin, 'lake1', 10, { db } as never);
    expect(db.dataLakes.setPlatformResearchBudget).not.toHaveBeenCalled();
    expect(events).toHaveLength(0);
  });
});

describe('access settings and the release switch (read gate)', () => {
  const ctx = (over: Partial<AccessContext> = {}): AccessContext => ({
    userId: 'reader',
    isAdmin: false,
    userTags: ['clinician'],
    organizationIds: [],
    ...over,
  });
  const principalOwner: LakeGrant = {
    principalType: 'user',
    principalId: PLATFORM_LAKES_SYSTEM_USER_ID,
    role: 'owner',
  };

  it('grants a tag holder no read until the lake is released, and reads once it is', async () => {
    const { db, state } = makeDb(lake({ status: 'draft' }));
    await setPlatformLakeAccess(admin, 'lake1', { requiredUserTag: 'clinician' }, { db } as never);
    expect(classifyLakeAccess(state.row, ctx(), [principalOwner]).allowed).toBe(false);

    await setPlatformLakeRelease(admin, 'lake1', true, { db } as never);
    expect(classifyLakeAccess(state.row, ctx(), [principalOwner]).allowed).toBe(true);
    expect(classifyLakeAccess(state.row, ctx({ userTags: [] }), [principalOwner]).allowed).toBe(false);

    await setPlatformLakeRelease(admin, 'lake1', false, { db } as never);
    expect(classifyLakeAccess(state.row, ctx(), [principalOwner]).allowed).toBe(false);
  });
});
