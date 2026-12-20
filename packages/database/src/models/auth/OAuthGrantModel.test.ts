import { afterEach, describe, it, expect, vi } from 'vitest';
import { LAST_USED_RESOLUTION_MS, oauthGrantRepository, OAuthGrantModel } from './OAuthGrantModel';
import { setupMongoTest } from '../../__test__/utils';

setupMongoTest();
afterEach(() => {
  vi.restoreAllMocks();
});

describe('OAuthGrantModel repository', () => {
  it('upsertGrant creates then updates a single (user,client) row', async () => {
    const created = await oauthGrantRepository.upsertGrant({
      userId: 'u1',
      clientId: 'c1',
      scopes: ['openid'],
      source: 'authorize',
    });
    expect(created?.scopes).toEqual(['openid']);

    const widened = await oauthGrantRepository.upsertGrant({
      userId: 'u1',
      clientId: 'c1',
      scopes: ['openid', 'profile'],
      source: 'authorize',
    });
    expect(widened?.id).toBe(created?.id); // same row, not a duplicate
    expect(widened?.scopes).toEqual(['openid', 'profile']);
  });

  it('upsertGrant unions disjoint scopes instead of overwriting them (no lost update)', async () => {
    await oauthGrantRepository.upsertGrant({ userId: 'u4', clientId: 'c4', scopes: ['openid'], source: 'authorize' });
    // A second consent approving a *different* scope must widen, not replace: a $set of ['email']
    // would drop 'openid' (the lost-update race two tabs could trigger).
    const widened = await oauthGrantRepository.upsertGrant({
      userId: 'u4',
      clientId: 'c4',
      scopes: ['email'],
      source: 'authorize',
    });
    expect(widened?.scopes).toEqual(expect.arrayContaining(['openid', 'email']));
    expect(widened?.scopes).toHaveLength(2);
  });

  it('upsertGrant folds concurrent initial consents into one row instead of throwing', async () => {
    // The E11000 retry only fires when the unique (clientId, userId) index exists; setupMongoTest
    // drops the DB (and its indexes) before each test and does not build this model's, so build it
    // here. In production the ensure-oauthgrant-client-user-index migration does this.
    await OAuthGrantModel.ensureIndexes();
    // Both start from no grant and race the upsert insert; the unique index lets one win and the
    // other retries as an update. The single surviving row must carry both scopes.
    const [a, b] = await Promise.all([
      oauthGrantRepository.upsertGrant({ userId: 'u5', clientId: 'c5', scopes: ['email'], source: 'authorize' }),
      oauthGrantRepository.upsertGrant({ userId: 'u5', clientId: 'c5', scopes: ['profile'], source: 'authorize' }),
    ]);
    expect(a?.id).toBe(b?.id); // one row, not a duplicate
    const grant = await oauthGrantRepository.findGrant('u5', 'c5');
    expect(grant?.scopes).toEqual(expect.arrayContaining(['email', 'profile']));
    expect(grant?.scopes).toHaveLength(2);
  });

  it('findGrant returns the active grant and null for an unknown pair', async () => {
    await oauthGrantRepository.upsertGrant({ userId: 'u2', clientId: 'c2', scopes: ['email'], source: 'authorize' });
    expect((await oauthGrantRepository.findGrant('u2', 'c2'))?.scopes).toEqual(['email']);
    expect(await oauthGrantRepository.findGrant('u2', 'nope')).toBeNull();
  });

  it('revoke hides the grant from findGrant until re-consented', async () => {
    await oauthGrantRepository.upsertGrant({ userId: 'u3', clientId: 'c3', scopes: ['openid'], source: 'authorize' });
    await oauthGrantRepository.revoke('u3', 'c3');
    expect(await oauthGrantRepository.findGrant('u3', 'c3')).toBeNull();

    // A fresh consent clears the revocation and the grant is active again.
    await oauthGrantRepository.upsertGrant({ userId: 'u3', clientId: 'c3', scopes: ['openid'], source: 'authorize' });
    expect((await oauthGrantRepository.findGrant('u3', 'c3'))?.scopes).toEqual(['openid']);
  });

  it('does not restore revoked spend scopes when the user re-consents to openid only', async () => {
    const params = { userId: 'u-reconsent', clientId: 'c-reconsent', source: 'authorize' };
    const original = await oauthGrantRepository.upsertGrant({ ...params, scopes: ['openid', 'ai:generate'] });
    await oauthGrantRepository.revoke(params.userId, params.clientId);

    const fresh = await oauthGrantRepository.upsertGrant({ ...params, scopes: ['openid', 'openid'] });

    expect(fresh?.id).toBe(original?.id);
    expect(fresh?.scopes).toEqual(['openid']);
    expect((await oauthGrantRepository.findGrant(params.userId, params.clientId))?.scopes).toEqual(['openid']);
    // An active grant still widens, and consenting to a subset never drops active scopes.
    await oauthGrantRepository.upsertGrant({ ...params, scopes: ['email'] });
    await oauthGrantRepository.upsertGrant({ ...params, scopes: ['openid'] });
    expect((await oauthGrantRepository.findGrant(params.userId, params.clientId))?.scopes).toEqual(['openid', 'email']);
  });

  it('unions concurrent re-consents without restoring scopes from the revoked grant', async () => {
    await OAuthGrantModel.ensureIndexes();
    const params = { userId: 'u-concurrent-reconsent', clientId: 'c-concurrent-reconsent', source: 'authorize' };
    await oauthGrantRepository.upsertGrant({ ...params, scopes: ['ai:generate'] });
    await oauthGrantRepository.revoke(params.userId, params.clientId);

    const grants = await Promise.all([
      oauthGrantRepository.upsertGrant({ ...params, scopes: ['openid'] }),
      oauthGrantRepository.upsertGrant({ ...params, scopes: ['email'] }),
      oauthGrantRepository.upsertGrant({ ...params, scopes: ['profile'] }),
    ]);

    expect(new Set(grants.map(grant => grant?.id)).size).toBe(1);
    const active = await oauthGrantRepository.findGrant(params.userId, params.clientId);
    expect(active?.scopes).toEqual(expect.arrayContaining(['openid', 'email', 'profile']));
    expect(active?.scopes).toHaveLength(3);
    expect(await OAuthGrantModel.countDocuments({ userId: params.userId, clientId: params.clientId })).toBe(1);
  });

  it('retries the revoked-row guard when revocation races the active upsert', async () => {
    await OAuthGrantModel.ensureIndexes();
    const params = { userId: 'u-revoke-race', clientId: 'c-revoke-race', source: 'authorize' };
    await oauthGrantRepository.upsertGrant({ ...params, scopes: ['ai:generate'] });
    await oauthGrantRepository.revoke(params.userId, params.clientId);
    const collision = Object.assign(new Error('duplicate key'), { code: 11000 });
    // Simulate the first guard observing an active row, then revocation before the upsert.
    const update = vi.spyOn(OAuthGrantModel, 'findOneAndUpdate');
    update.mockReturnValueOnce({ exec: async () => null } as ReturnType<typeof OAuthGrantModel.findOneAndUpdate>);
    update.mockReturnValueOnce({
      exec: async () => {
        throw collision;
      },
    } as ReturnType<typeof OAuthGrantModel.findOneAndUpdate>);

    const fresh = await oauthGrantRepository.upsertGrant({ ...params, scopes: ['openid'] });

    expect(fresh?.scopes).toEqual(['openid']);
    expect(update).toHaveBeenCalledTimes(3);
  });

  it('stops retrying duplicate-key failures and propagates the database error', async () => {
    const collision = Object.assign(new Error('duplicate key'), { code: 11000 });
    const update = vi.spyOn(OAuthGrantModel, 'findOneAndUpdate').mockReturnValue({
      exec: async () => {
        throw collision;
      },
    } as ReturnType<typeof OAuthGrantModel.findOneAndUpdate>);

    await expect(
      oauthGrantRepository.upsertGrant({
        userId: 'u-exhausted',
        clientId: 'c-exhausted',
        source: 'authorize',
        scopes: ['openid'],
      })
    ).rejects.toBe(collision);

    expect(update).toHaveBeenCalledTimes(3);
  });

  it('propagates non-duplicate database failures without retrying', async () => {
    const failure = new Error('database unavailable');
    const update = vi.spyOn(OAuthGrantModel, 'findOneAndUpdate').mockReturnValue({
      exec: async () => {
        throw failure;
      },
    } as ReturnType<typeof OAuthGrantModel.findOneAndUpdate>);

    await expect(
      oauthGrantRepository.upsertGrant({
        userId: 'u-failure',
        clientId: 'c-failure',
        source: 'authorize',
        scopes: ['openid'],
      })
    ).rejects.toBe(failure);

    expect(update).toHaveBeenCalledTimes(1);
  });

  it('revoke returns null for an already-revoked grant instead of re-stamping revokedAt', async () => {
    await oauthGrantRepository.upsertGrant({ userId: 'u8', clientId: 'c8', scopes: ['openid'], source: 'authorize' });
    const first = await oauthGrantRepository.revoke('u8', 'c8');
    expect(first).not.toBeNull();
    // A second revoke on an already-revoked grant must return null, not update the timestamp.
    const second = await oauthGrantRepository.revoke('u8', 'c8');
    expect(second).toBeNull();
  });

  it('listActiveByUser returns only non-revoked grants for that user', async () => {
    await oauthGrantRepository.upsertGrant({ userId: 'u6', clientId: 'c6a', scopes: ['openid'], source: 'authorize' });
    await oauthGrantRepository.upsertGrant({ userId: 'u6', clientId: 'c6b', scopes: ['profile'], source: 'authorize' });
    // Revoke one; only the active grant should be listed.
    await oauthGrantRepository.revoke('u6', 'c6a');

    const active = await oauthGrantRepository.listActiveByUser('u6');
    expect(active).toHaveLength(1);
    expect(active[0].clientId).toBe('c6b');
  });

  it('listActiveByUser returns active grants sorted by updatedAt desc (most-recently approved first)', async () => {
    // Insert in a deliberate order; the most-recently upserted one should appear first
    // because upsertGrant bumps updatedAt, matching the approvedAt the API returns.
    await oauthGrantRepository.upsertGrant({ userId: 'u8', clientId: 'c8a', scopes: ['openid'], source: 'authorize' });
    await oauthGrantRepository.upsertGrant({ userId: 'u8', clientId: 'c8b', scopes: ['email'], source: 'authorize' });

    const activeAfterInitial = await oauthGrantRepository.listActiveByUser('u8');
    // c8b was approved last so it should be first
    expect(activeAfterInitial[0].clientId).toBe('c8b');
    expect(activeAfterInitial[1].clientId).toBe('c8a');

    // Re-approving c8a (e.g. after a revoke+re-consent) bumps its updatedAt and moves it to front
    await oauthGrantRepository.revoke('u8', 'c8a');
    await oauthGrantRepository.upsertGrant({ userId: 'u8', clientId: 'c8a', scopes: ['openid'], source: 'authorize' });

    const activeAfterReapprove = await oauthGrantRepository.listActiveByUser('u8');
    expect(activeAfterReapprove[0].clientId).toBe('c8a');
    expect(activeAfterReapprove[1].clientId).toBe('c8b');
  });

  it('listActiveByUser returns an empty array when the user has no active grants', async () => {
    const active = await oauthGrantRepository.listActiveByUser('u-nobody');
    expect(active).toEqual([]);
  });

  it('listActiveByUser does not return grants belonging to a different user', async () => {
    await oauthGrantRepository.upsertGrant({ userId: 'u7', clientId: 'c7', scopes: ['email'], source: 'authorize' });
    const active = await oauthGrantRepository.listActiveByUser('u-other');
    expect(active).toHaveLength(0);
  });
});

describe('OAuthGrantModel monthly spend meter and cap', () => {
  const grant = (userId: string, clientId: string) =>
    oauthGrantRepository.upsertGrant({ userId, clientId, scopes: ['openid'], source: 'authorize' });

  it('meters spend per month and rolls the meter over in a new month', async () => {
    await grant('s1', 'c1');
    await oauthGrantRepository.incrementMonthlySpend('s1', 'c1', 10, '2026-11');
    await oauthGrantRepository.incrementMonthlySpend('s1', 'c1', 4, '2026-12');
    await oauthGrantRepository.incrementMonthlySpend('s1', 'c1', 6, '2026-12');
    // A late charge stamped with the month already left does not wipe the new month.
    await oauthGrantRepository.incrementMonthlySpend('s1', 'c1', 99, '2026-11');

    expect(await oauthGrantRepository.findSpendState('s1', 'c1')).toEqual({
      monthSpend: { period: '2026-12', credits: 10 },
    });
  });

  it('leaves updatedAt alone, since it is the approval time the Approved apps list shows', async () => {
    const created = await grant('s2', 'c2');
    await oauthGrantRepository.incrementMonthlySpend('s2', 'c2', 3, '2026-12');
    await oauthGrantRepository.setMonthlySpendCap('s2', 'c2', 50);

    const after = await OAuthGrantModel.findOne({ userId: 's2', clientId: 'c2' }).lean();
    expect(after?.updatedAt).toEqual(created?.updatedAt);
  });

  it('sets and clears the cap on an active grant only', async () => {
    await grant('s3', 'c3');
    expect(await oauthGrantRepository.setMonthlySpendCap('s3', 'c3', 75)).toBe(true);
    expect((await oauthGrantRepository.findSpendState('s3', 'c3'))?.monthlySpendCap).toBe(75);

    expect(await oauthGrantRepository.setMonthlySpendCap('s3', 'c3', null)).toBe(true);
    expect(await oauthGrantRepository.findSpendState('s3', 'c3')).toEqual({});

    await oauthGrantRepository.revoke('s3', 'c3');
    expect(await oauthGrantRepository.setMonthlySpendCap('s3', 'c3', 75)).toBe(false);
    expect(await oauthGrantRepository.findSpendState('s3', 'c3')).toBeNull();
  });

  it('meters and reads an active grant by its id, as an MCP connector request names it', async () => {
    const created = await oauthGrantRepository.upsertGrant({
      userId: 's4',
      clientId: 'c4',
      scopes: ['ai:chat'],
      source: 'mcp-connector',
      monthlySpendCap: 200,
    });
    const grantId = String(created?.id);
    await oauthGrantRepository.incrementMonthlySpendById(grantId, 5, '2026-12');
    await oauthGrantRepository.incrementMonthlySpendById(grantId, 7, '2026-12');

    expect(await oauthGrantRepository.findSpendStateById(grantId)).toEqual({
      monthlySpendCap: 200,
      monthSpend: { period: '2026-12', credits: 12 },
    });
    // The (user, client) reads see the same meter: one grant, one meter.
    expect((await oauthGrantRepository.findSpendState('s4', 'c4'))?.monthSpend?.credits).toBe(12);

    await oauthGrantRepository.revoke('s4', 'c4');
    expect(await oauthGrantRepository.findSpendStateById(grantId)).toBeNull();
  });

  it('reads nothing for an id that is not an ObjectId', async () => {
    expect(await oauthGrantRepository.findSpendStateById('key-1')).toBeNull();
    await expect(oauthGrantRepository.incrementMonthlySpendById('key-1', 5, '2026-12')).resolves.toBeUndefined();
  });

  it('a consent that passes no cap keeps the stored one', async () => {
    await oauthGrantRepository.upsertGrant({
      userId: 's5',
      clientId: 'c5',
      scopes: ['ai:chat'],
      source: 'x',
      monthlySpendCap: 40,
    });
    await oauthGrantRepository.upsertGrant({ userId: 's5', clientId: 'c5', scopes: ['me:read'], source: 'x' });
    expect((await oauthGrantRepository.findSpendState('s5', 'c5'))?.monthlySpendCap).toBe(40);
  });
});

describe('OAuthGrantModel connector consent details', () => {
  const base = { userId: 'k1', clientId: 'https://client.example/meta.json', source: 'mcp-connector' };

  it('stores the ceiling and client name, and a re-consent replaces a wider ceiling', async () => {
    const created = await oauthGrantRepository.upsertGrant({
      ...base,
      scopes: ['notebooks:read'],
      exposureCeiling: 'public',
      clientName: 'Example',
    });
    expect(created).toMatchObject({ exposureCeiling: 'public', clientName: 'Example' });

    const narrowed = await oauthGrantRepository.upsertGrant({
      ...base,
      scopes: ['notebooks:read', 'artifacts:publish'],
      exposureCeiling: 'private',
      clientName: 'Example 2',
    });
    expect(narrowed).toMatchObject({ exposureCeiling: 'private', clientName: 'Example 2' });
  });

  it('sets the ceiling on a reactivated grant', async () => {
    await oauthGrantRepository.upsertGrant({ ...base, userId: 'k2', scopes: ['a'], exposureCeiling: 'organization' });
    await oauthGrantRepository.revoke('k2', base.clientId);
    const reactivated = await oauthGrantRepository.upsertGrant({
      ...base,
      userId: 'k2',
      scopes: ['a'],
      exposureCeiling: 'private',
    });
    expect(reactivated?.exposureCeiling).toBe('private');
  });

  it('keeps the stored ceiling when a consent passes none', async () => {
    await oauthGrantRepository.upsertGrant({ ...base, userId: 'k3', scopes: ['a'], exposureCeiling: 'organization' });
    const widened = await oauthGrantRepository.upsertGrant({ ...base, userId: 'k3', scopes: ['b'] });
    expect(widened?.exposureCeiling).toBe('organization');
  });

  it('clears lastUsedAt when a revoked grant is re-consented', async () => {
    await oauthGrantRepository.upsertGrant({ ...base, userId: 'k6', scopes: ['a'] });
    const grant = await oauthGrantRepository.findGrant('k6', base.clientId);
    await oauthGrantRepository.touchLastUsed(String(grant?.id), new Date('2026-12-14T10:00:00Z'));
    await oauthGrantRepository.revoke('k6', base.clientId);

    const reactivated = await oauthGrantRepository.upsertGrant({ ...base, userId: 'k6', scopes: ['a'] });
    expect(reactivated?.lastUsedAt).toBeNull();
  });

  it('touchLastUsed records use at most once per resolution window and leaves updatedAt alone', async () => {
    const created = await oauthGrantRepository.upsertGrant({ ...base, userId: 'k4', scopes: ['a'] });
    const grantId = String(created?.id);
    const t0 = new Date('2026-12-14T10:00:00Z');
    // Backdated through the raw collection, so a write landing in the same millisecond cannot hide a bumped updatedAt.
    const epoch = new Date(0);
    await OAuthGrantModel.collection.updateOne({ _id: created?._id }, { $set: { updatedAt: epoch } });

    await oauthGrantRepository.touchLastUsed(grantId, t0);
    await oauthGrantRepository.touchLastUsed(grantId, new Date(t0.getTime() + 60_000));
    let row = await OAuthGrantModel.findById(grantId).lean();
    expect(row?.lastUsedAt).toEqual(t0);
    expect(row?.updatedAt).toEqual(epoch);

    const later = new Date(t0.getTime() + LAST_USED_RESOLUTION_MS + 1);
    await oauthGrantRepository.touchLastUsed(grantId, later);
    row = await OAuthGrantModel.findById(grantId).lean();
    expect(row?.lastUsedAt).toEqual(later);
  });

  it('touchLastUsed does not touch a revoked grant', async () => {
    const created = await oauthGrantRepository.upsertGrant({ ...base, userId: 'k5', scopes: ['a'] });
    await oauthGrantRepository.revoke('k5', base.clientId);
    await oauthGrantRepository.touchLastUsed(String(created?.id));
    expect((await OAuthGrantModel.findById(created?.id).lean())?.lastUsedAt).toBeNull();
  });
});

describe('OAuthGrantModel clientUnverified', () => {
  it('records the flag when given and keeps it when a later consent omits it', async () => {
    const base = { userId: 'uv', clientId: 'cv', scopes: ['mcp:read'], source: 'mcp-connector' };
    expect((await oauthGrantRepository.upsertGrant({ ...base, clientUnverified: true }))?.clientUnverified).toBe(true);
    expect((await oauthGrantRepository.upsertGrant(base))?.clientUnverified).toBe(true);
    expect((await oauthGrantRepository.upsertGrant({ ...base, clientUnverified: false }))?.clientUnverified).toBe(
      false
    );
  });
});
