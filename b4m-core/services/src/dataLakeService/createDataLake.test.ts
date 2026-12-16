import { describe, it, expect, vi } from 'vitest';
import type { AccessContext, IDataLakeDocument } from '@bike4mind/common';
import {
  DATA_LAKES,
  PLATFORM_LAKES_SYSTEM_USER_ID,
  MAX_DATA_LAKE_SLUG_LENGTH,
  MIN_DATA_LAKE_SLUG_LENGTH,
  DATA_LAKE_SLUG_REGEX,
} from '@bike4mind/common';
import { ForbiddenError } from '@bike4mind/utils';
import { buildDatalakeTag, createDataLake, isDatalakeTagWellFormed, previewDataLakeSlug } from './createDataLake';
import { classifyLakeAccess } from './classifyLakeAccess';
import { canManageLake } from './manageRule';
import { assertLakeCountWithinCap } from './assertLakeCountWithinCap';

// The cap has its own unit tests (assertLakeCountWithinCap.test.ts); these mocks keep it out of
// the way, and one test below pins that createDataLake calls it before inserting.
vi.mock('./assertLakeCountWithinCap', () => ({ assertLakeCountWithinCap: vi.fn(async () => undefined) }));

describe('isDatalakeTagWellFormed (trap 4: org-qualified vs plain datalake tag)', () => {
  it('accepts the org-qualified form for an org lake', () => {
    expect(isDatalakeTagWellFormed({ datalakeTag: 'datalake:org1:sales', slug: 'sales', organizationId: 'org1' })).toBe(
      true
    );
  });

  it('accepts the PLAIN form for an org lake (promoted org-less -> org keeps its original tag)', () => {
    // setLakeVisibility deliberately does not re-mint the tag on promotion, so an org lake can still
    // carry datalake:<slug>. Without tolerance it would silently drop off the owner-exemption path.
    expect(isDatalakeTagWellFormed({ datalakeTag: 'datalake:sales', slug: 'sales', organizationId: 'org1' })).toBe(
      true
    );
  });

  it('accepts the plain form for an org-less lake', () => {
    expect(isDatalakeTagWellFormed({ datalakeTag: 'datalake:sales', slug: 'sales', organizationId: undefined })).toBe(
      true
    );
  });

  it('rejects a tag that is neither the org-qualified nor the plain form of its slug', () => {
    expect(isDatalakeTagWellFormed({ datalakeTag: 'datalake:other', slug: 'sales', organizationId: 'org1' })).toBe(
      false
    );
    // A different org qualifier is not well-formed either (globally-unique tag, so this is a mismatch).
    expect(isDatalakeTagWellFormed({ datalakeTag: 'datalake:org2:sales', slug: 'sales', organizationId: 'org1' })).toBe(
      false
    );
  });

  it('agrees with buildDatalakeTag for both scopes', () => {
    expect(buildDatalakeTag('sales', 'org1')).toBe('datalake:org1:sales');
    expect(buildDatalakeTag('sales')).toBe('datalake:sales');
  });
});

describe('createDataLake seeds an owner access grant', () => {
  const makeDb = () => {
    const created = { id: 'newLakeId', createdByUserId: 'creator' } as IDataLakeDocument;
    const upsertGrant = vi.fn(async () => ({}) as never);
    return {
      upsertGrant,
      db: {
        dataLakes: {
          find: vi.fn(async () => []), // no slug / prefix collisions
          create: vi.fn(async () => created),
        },
        dataLakeAccessGrants: { upsertGrant },
      },
    };
  };

  const params = { name: 'Sales', slug: 'sales', fileTagPrefix: 'sl:' } as Parameters<typeof createDataLake>[1];

  it('seeds an owner grant for the creator on the new lake', async () => {
    const { db, upsertGrant } = makeDb();
    await createDataLake('creator', params, { db } as never);
    expect(upsertGrant).toHaveBeenCalledWith(
      expect.objectContaining({
        dataLakeId: 'newLakeId',
        principalType: 'user',
        principalId: 'creator',
        role: 'owner',
        grantedByUserId: 'creator',
      })
    );
  });

  it('still returns the created lake when the grant seed fails (best-effort, logged)', async () => {
    const { db } = makeDb();
    db.dataLakeAccessGrants.upsertGrant = vi.fn(async () => {
      throw new Error('grant write failed');
    });
    const logger = { warn: vi.fn() };
    const lake = await createDataLake('creator', params, { db, logger } as never);
    expect(lake).toEqual(expect.objectContaining({ id: 'newLakeId' }));
    expect(logger.warn).toHaveBeenCalled();
  });
});

describe('createDataLake persists origin', () => {
  const makeDb = () => {
    const create = vi.fn(async (doc: Record<string, unknown>) => ({ id: 'newLakeId', ...doc }) as IDataLakeDocument);
    return {
      create,
      db: {
        dataLakes: { find: vi.fn(async () => []), create },
        dataLakeAccessGrants: { upsertGrant: vi.fn(async () => ({}) as never) },
      },
    };
  };

  it('passes an explicit connector-fed origin through to the created document', async () => {
    const { db, create } = makeDb();
    await createDataLake(
      'creator',
      { name: 'Sales', slug: 'sales', fileTagPrefix: 'sl:', origin: 'connector-fed' } as Parameters<
        typeof createDataLake
      >[1],
      { db } as never
    );
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ origin: 'connector-fed' }));
  });

  it('omits origin when not supplied, leaving the schema default (curated) to apply', async () => {
    const { db, create } = makeDb();
    await createDataLake(
      'creator',
      { name: 'Sales', slug: 'sales', fileTagPrefix: 'sl:' } as Parameters<typeof createDataLake>[1],
      { db } as never
    );
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ origin: undefined }));
  });
});

describe('createDataLake slug disambiguation stays inside MAX_DATA_LAKE_SLUG_LENGTH (#2032)', () => {
  /**
   * `find` reports a collision for every slug in `taken`, so disambiguation is forced to keep
   * incrementing. The created document is echoed back so the test can read the slug that was
   * actually persisted - which is the thing the bug was about, not the value validated on the way in.
   */
  const makeDb = (taken: string[]) => {
    const create = vi.fn(async (doc: Record<string, unknown>) => ({ id: 'newLakeId', ...doc }) as never);
    return {
      create,
      db: {
        dataLakes: {
          find: vi.fn(async (filter: { slug?: string }) => (taken.includes(filter.slug ?? '') ? [{ id: 'x' }] : [])),
          create,
        },
        dataLakeAccessGrants: { upsertGrant: vi.fn(async () => ({}) as never) },
      },
    };
  };

  const paramsFor = (slug: string) =>
    ({ name: slug, slug, fileTagPrefix: 'sl:' }) as Parameters<typeof createDataLake>[1];

  it('truncates the base so a maximum-length slug plus its suffix still fits', async () => {
    // A 60-char slug is legal on the way in; appending "-1" used to persist 62 - a slug every other
    // surface judges illegal, including the datalake:<slug> entitlement key.
    const base = 'a'.repeat(MAX_DATA_LAKE_SLUG_LENGTH);
    const { db, create } = makeDb([base]);

    await createDataLake('creator', paramsFor(base), { db } as never);

    const slug = create.mock.calls[0][0].slug as string;
    // These two assertions are not independent sanity checks - together they ARE the predicate
    // registry.ts applies to a `datalake:<slug>` entitlement key (`slug.length <= MAX && REGEX`).
    // Dropping either one stops testing the bug this PR exists for.
    expect(slug.length).toBeLessThanOrEqual(MAX_DATA_LAKE_SLUG_LENGTH);
    expect(slug).toMatch(DATA_LAKE_SLUG_REGEX);
    expect(slug).toBe(`${'a'.repeat(MAX_DATA_LAKE_SLUG_LENGTH - 2)}-1`);
  });

  it('keeps fitting once the suffix reaches two digits', async () => {
    // The suffix grows, so the room for the base has to shrink with it.
    const base = 'a'.repeat(MAX_DATA_LAKE_SLUG_LENGTH);
    // Suffixes start at 1: attempt 0 returns the base unsuffixed, so `-0` is never a candidate.
    const taken = [
      base,
      ...Array.from({ length: 9 }, (_, i) => `${'a'.repeat(MAX_DATA_LAKE_SLUG_LENGTH - 2)}-${i + 1}`),
    ];
    const { db, create } = makeDb(taken);

    await createDataLake('creator', paramsFor(base), { db } as never);

    const slug = create.mock.calls[0][0].slug as string;
    expect(slug).toBe(`${'a'.repeat(MAX_DATA_LAKE_SLUG_LENGTH - 3)}-10`);
    expect(slug.length).toBe(MAX_DATA_LAKE_SLUG_LENGTH);
    expect(slug).toMatch(DATA_LAKE_SLUG_REGEX);
  });

  it('does not leave a doubled hyphen when the cut lands mid-hyphen', async () => {
    // `...a--1` matches the regex (interior runs are allowed) but reads as a typo, so the trim
    // strips it. The base is regex-guaranteed to start alphanumeric, so this can never empty it.
    const base = `a${'-'.repeat(MAX_DATA_LAKE_SLUG_LENGTH - 2)}b`;
    const { db, create } = makeDb([base]);

    await createDataLake('creator', paramsFor(base), { db } as never);

    const slug = create.mock.calls[0][0].slug as string;
    expect(slug).not.toContain('--');
    expect(slug).toBe('a-1');
    // The only case where the trim eats the base down to one character, so it is where the
    // "cannot fall under the minimum" argument actually bites. Pin the floor, not just the literal.
    expect(slug.length).toBeGreaterThanOrEqual(MIN_DATA_LAKE_SLUG_LENGTH);
    expect(slug).toMatch(DATA_LAKE_SLUG_REGEX);
  });

  it('leaves a short slug untouched, so the bound only bites where it has to', async () => {
    const { db, create } = makeDb(['sales']);

    await createDataLake('creator', paramsFor('sales'), { db } as never);

    expect(create.mock.calls[0][0].slug).toBe('sales-1');
  });

  it('uses the base itself when nothing collides', async () => {
    const base = 'a'.repeat(MAX_DATA_LAKE_SLUG_LENGTH);
    const { db, create } = makeDb([]);

    await createDataLake('creator', paramsFor(base), { db } as never);

    expect(create.mock.calls[0][0].slug).toBe(base);
  });
});

describe('createDataLake records a create row in the config history', () => {
  const makeDb = () => {
    const create = vi.fn(async (doc: Record<string, unknown>) => ({ id: 'newLakeId', ...doc }) as IDataLakeDocument);
    const record = vi.fn(async () => ({}) as never);
    return {
      record,
      db: {
        dataLakes: { find: vi.fn(async () => []), create },
        dataLakeAccessGrants: { upsertGrant: vi.fn(async () => ({}) as never) },
        lakeConfigChangeEvents: { record },
      },
    };
  };

  it('records the initial configuration under the creator rung, minus internal ids', async () => {
    const { db, record } = makeDb();
    await createDataLake('creator', { name: 'Sales', slug: 'sales', fileTagPrefix: 'sl:' }, { db } as never, 'org-1');

    expect(record).toHaveBeenCalledTimes(1);
    const event = (record.mock.calls[0] as unknown[])[0] as {
      action: string;
      manageRung: string;
      principalId: string;
      changes: { field: string; after?: unknown; before?: unknown }[];
    };
    expect(event).toMatchObject({ action: 'create', manageRung: 'creator', principalId: 'creator' });
    const fields = event.changes.map(c => c.field);
    expect(fields).toEqual(expect.arrayContaining(['name', 'slug', 'fileTagPrefix', 'status']));
    expect(fields).not.toContain('createdByUserId');
    expect(fields).not.toContain('organizationId');
    expect(fields).not.toContain('datalakeTag');
    expect(event.changes.every(c => c.before === undefined)).toBe(true);
    expect(event.changes.find(c => c.field === 'status')?.after).toBe('draft');
  });

  it('attributes a key-driven create to the key', async () => {
    const { db, record } = makeDb();
    await createDataLake(
      'creator',
      { name: 'Sales', slug: 'sales', fileTagPrefix: 'sl:' },
      { db } as never,
      undefined,
      {
        principalKind: 'apiKey',
        principalId: 'key-1',
        onBehalfOfUserId: 'creator',
      }
    );
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ principalKind: 'apiKey', principalId: 'key-1', onBehalfOfUserId: 'creator' })
    );
  });
});

describe('createDataLake for a platform lake', () => {
  const makeDb = () => {
    const create = vi.fn(async (doc: Record<string, unknown>) => ({ id: 'newLakeId', ...doc }) as IDataLakeDocument);
    const upsertGrant = vi.fn(async () => ({}) as never);
    const record = vi.fn(async () => ({}) as never);
    const findById = vi.fn(async () => ({ id: PLATFORM_LAKES_SYSTEM_USER_ID }) as never);
    return {
      create,
      upsertGrant,
      record,
      findById,
      db: {
        dataLakes: { find: vi.fn(async () => []), findOne: vi.fn(async () => null), create },
        dataLakeAccessGrants: { upsertGrant },
        lakeConfigChangeEvents: { record },
        users: { findById, findByEmail: vi.fn(), findOrCreateByEmail: vi.fn() },
      },
    };
  };
  const params = { name: 'Sales', slug: 'sales', fileTagPrefix: 'sl:' };
  const platform = { ownerKind: 'platform' as const, isAdmin: true };

  it('persists ownerKind, keeps the admin as creator and seeds only the principal owner grant', async () => {
    const { db, create, upsertGrant } = makeDb();
    await createDataLake('admin-1', params, { db } as never, undefined, undefined, platform);

    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ ownerKind: 'platform', createdByUserId: 'admin-1', status: 'draft' })
    );
    expect(create.mock.calls[0][0]).not.toHaveProperty('releasedAt');
    expect(upsertGrant).toHaveBeenCalledTimes(1);
    expect(upsertGrant).toHaveBeenCalledWith({
      dataLakeId: 'newLakeId',
      principalType: 'user',
      principalId: PLATFORM_LAKES_SYSTEM_USER_ID,
      role: 'owner',
      grantedByUserId: 'admin-1',
    });
  });

  it('materialises the principal user before the insert, for platform creates only', async () => {
    const { db, create, findById } = makeDb();
    findById.mockImplementation((async () => {
      expect(create).not.toHaveBeenCalled();
      return { id: PLATFORM_LAKES_SYSTEM_USER_ID };
    }) as never);
    await createDataLake('admin-1', params, { db } as never, undefined, undefined, platform);
    expect(findById).toHaveBeenCalledWith(PLATFORM_LAKES_SYSTEM_USER_ID);

    findById.mockClear();
    await createDataLake('user-1', params, { db } as never);
    expect(findById).not.toHaveBeenCalled();
  });

  it('stores no organizationId and the org-less tag even when an org is passed, so org admins cannot manage it', async () => {
    const { db, create } = makeDb();
    await createDataLake('admin-1', params, { db } as never, 'org-1', undefined, platform);

    const doc = create.mock.calls[0][0] as unknown as IDataLakeDocument;
    expect(doc.organizationId).toBeUndefined();
    expect(doc.datalakeTag).toBe('datalake:sales');
    const orgAdmin = { userId: 'org-admin', isAdmin: false, administeredOrgIds: ['org-1'] };
    expect(canManageLake({ ...doc, ownerKind: 'platform' }, orgAdmin, [])).toBe(false);
  });

  it('fails the create when the principal grant cannot be written', async () => {
    const { db, upsertGrant } = makeDb();
    upsertGrant.mockRejectedValueOnce(new Error('grant write failed'));
    await expect(createDataLake('admin-1', params, { db } as never, undefined, undefined, platform)).rejects.toThrow(
      'grant write failed'
    );
  });

  it('refuses a caller who is not an admin', async () => {
    const { db, create } = makeDb();
    await expect(
      createDataLake('user-1', params, { db } as never, undefined, undefined, { ownerKind: 'platform' })
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect(create).not.toHaveBeenCalled();
  });

  it('records the real isAdmin on the create row', async () => {
    const { db, record } = makeDb();
    await createDataLake('admin-1', params, { db } as never, undefined, undefined, platform);
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ action: 'create', manageRung: 'platform-admin' }));
  });

  it('records isAdmin false for an ordinary create and ignores a body ownerKind', async () => {
    const { db, create, record, upsertGrant } = makeDb();
    await createDataLake('user-1', { ...params, ownerKind: 'platform' }, { db } as never);
    expect(create.mock.calls[0][0]).not.toHaveProperty('ownerKind');
    expect(upsertGrant).toHaveBeenCalledWith(expect.objectContaining({ principalId: 'user-1' }));
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ manageRung: 'creator' }));
  });

  it('leaves the new lake unreadable to a non-admin gate holder until it is released', async () => {
    const { db, create } = makeDb();
    await createDataLake(
      'admin-1',
      { ...params, requiredUserTag: 'clinician' },
      { db } as never,
      undefined,
      undefined,
      platform
    );
    const lake = create.mock.results[0] ? await create.mock.results[0].value : null;
    const reader: AccessContext = { userId: 'reader', isAdmin: false, userTags: ['clinician'], organizationIds: [] };

    expect(classifyLakeAccess(lake, reader)).toEqual({ allowed: false, arm: 'platform-private' });
    expect(classifyLakeAccess(lake, { ...reader, userId: 'admin-1' })).toMatchObject({ allowed: false });
    expect(classifyLakeAccess(lake, { ...reader, isAdmin: true })).toMatchObject({ allowed: true });
    expect(classifyLakeAccess({ ...lake, releasedAt: new Date('2026-01-01') }, reader)).toMatchObject({
      allowed: true,
    });
  });
});

describe('previewDataLakeSlug', () => {
  // `find` is status-blind, like the real one: a deleted lake holding a slug counts as taken.
  const dbWith = (taken: string[]) => ({
    dataLakes: {
      find: vi.fn(async (filter: { slug?: string }) => (taken.includes(filter.slug ?? '') ? [{ id: 'x' }] : [])),
    },
  });

  it('returns the slugified name when nothing in scope holds it', async () => {
    await expect(previewDataLakeSlug(dbWith([]) as never, 'Vendor Contracts')).resolves.toBe('vendor-contracts');
  });

  it('suffixes past a slug a (possibly deleted) lake still reserves, in the given org scope', async () => {
    const db = dbWith(['vendor-contracts']);
    await expect(previewDataLakeSlug(db as never, 'Vendor Contracts', 'org-1')).resolves.toBe('vendor-contracts-1');
    expect(db.dataLakes.find).toHaveBeenCalledWith({ organizationId: 'org-1', slug: 'vendor-contracts' });
  });

  it('suffixes past a tag a lake in another scope still carries', async () => {
    // An org lake moved out to personal keeps its org-qualified tag, so the org scope no longer
    // holds the slug but the tag a new org lake would mint is taken.
    const db = {
      dataLakes: {
        find: vi.fn(async (filter: { datalakeTag?: string }) =>
          filter.datalakeTag === 'datalake:org-1:vendor-contracts' ? [{ id: 'moved' }] : []
        ),
      },
    };
    await expect(previewDataLakeSlug(db as never, 'Vendor Contracts', 'org-1')).resolves.toBe('vendor-contracts-1');
    // Unscoped on purpose: the org scope does not hold the slug, only the moved lake's tag does.
    expect(db.dataLakes.find).toHaveBeenCalledWith({ datalakeTag: 'datalake:org-1:vendor-contracts' });
  });

  it('lowercases a mixed-case name, as create does', async () => {
    await expect(previewDataLakeSlug(dbWith([]) as never, 'MiXeD Case')).resolves.toBe('mixed-case');
  });

  it.each([
    ['an org', 'org-1'],
    ['no org', undefined],
  ])('suffixes past a registry lake id in %s scope', async (_label, organizationId) => {
    const registryId = DATA_LAKES[0].id;
    await expect(previewDataLakeSlug(dbWith([]) as never, registryId, organizationId)).resolves.toBe(`${registryId}-1`);
  });
});

describe('createDataLake maps a unique-index rejection of the insert (#5701)', () => {
  const duplicateKey = (keyPattern: Record<string, unknown>) =>
    Object.assign(new Error('E11000 duplicate key error collection: db.datalakes'), { code: 11000, keyPattern });

  const makeDb = (createError: unknown) => ({
    dataLakes: {
      find: vi.fn(async () => []), // every pre-check passes
      create: vi.fn(async () => {
        throw createError;
      }),
    },
    dataLakeAccessGrants: { upsertGrant: vi.fn() },
  });

  const params = { name: 'Test', slug: 'test', fileTagPrefix: 'ts:' } as Parameters<typeof createDataLake>[1];

  it.each([
    ['the legacy global slug_1 index', { slug: 1 }],
    ['the per-scope { organizationId, slug } index', { organizationId: 1, slug: 1 }],
    ['the datalakeTag index', { datalakeTag: 1 }],
  ])('answers 409 rather than 500 when %s rejects the slug', async (_label, keyPattern) => {
    const logger = { warn: vi.fn() };
    const create = createDataLake('creator', params, { db: makeDb(duplicateKey(keyPattern)), logger } as never, 'org1');
    await expect(create).rejects.toMatchObject({
      name: 'ConflictError',
      statusCode: 409,
      additionalInfo: { code: 'DATA_LAKE_SLUG_UNAVAILABLE' },
    });
    await expect(create).rejects.toThrow(/"test" is already taken/);
    expect(logger.warn).toHaveBeenCalledWith(expect.any(String), { slug: 'test', keyPattern });
  });

  it('keeps answering a same-creator prefix race with the prefix error', async () => {
    const db = makeDb(duplicateKey({ createdByUserId: 1, fileTagPrefix: 1 }));
    await expect(createDataLake('creator', params, { db } as never)).rejects.toMatchObject({
      name: 'BadRequestError',
      additionalInfo: { code: 'TAG_PREFIX_UNAVAILABLE' },
    });
  });

  it('rethrows a duplicate-key error on an index it does not recognise, and any other error, unchanged', async () => {
    const unknownIndex = duplicateKey({ somethingElse: 1 });
    await expect(createDataLake('creator', params, { db: makeDb(unknownIndex) } as never)).rejects.toBe(unknownIndex);
    const other = new Error('connection reset');
    await expect(createDataLake('creator', params, { db: makeDb(other) } as never)).rejects.toBe(other);
  });
});

describe('createDataLake enforces the per-user lake cap', () => {
  const params = { name: 'Sales', slug: 'sales', fileTagPrefix: 'sl:' } as Parameters<typeof createDataLake>[1];

  it('checks the creator against the cap and inserts nothing when it refuses', async () => {
    const refusal = new ForbiddenError('limit reached', { code: 'DATA_LAKE_LIMIT_REACHED' });
    vi.mocked(assertLakeCountWithinCap).mockRejectedValueOnce(refusal);
    const create = vi.fn();
    const db = { dataLakes: { find: vi.fn(async () => []), create }, dataLakeAccessGrants: { upsertGrant: vi.fn() } };

    await expect(createDataLake('creator', params, { db } as never)).rejects.toBe(refusal);
    expect(assertLakeCountWithinCap).toHaveBeenCalledWith(db, 'creator', undefined);
    expect(create).not.toHaveBeenCalled();
  });
});
