import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CreditHolderType,
  DATA_LAKE_SEARCH_MAX_FILES_DEFAULT,
  IScopedSetting,
  isCustomMcpEnabled,
  MIN_PASSAGE_TOKEN_TARGET,
  PLATFORM_LAKES_SYSTEM_USER_ID,
  ScopeRef,
  SettingScope,
  SettingScopeLevel,
} from '@bike4mind/common';
import { invalidateScopedSettingsCache, invalidateSettingsCache } from '@bike4mind/utils';
import {
  applyClamp,
  computeCandidateRefs,
  pickOverride,
  resolveScopedSetting,
  resolveScopedSettingEntries,
  resolveScopedSettingFromOverrides,
  resolveScopedSettingValues,
  scopeForCaller,
  scopeForFileOwner,
  scopeForLake,
} from './resolveScopedSetting';

const KEY = 'dataLakeSearchMaxFiles'; // registered settableAt [organization, owner], number, min 1
// A key that still declares all three rungs, for the tests that exercise the full ladder. KEY lost
// its Lake rung in #2624 because no retrieval caller could key one.
const LAKE_KEY = 'LakeConvergenceBulkChangeSharePct'; // settableAt [organization, owner, lake], number, 1-100

const owner = { id: 'u1', type: CreditHolderType.User } as const;
const fullScope: SettingScope = { organizationId: 'o1', owner, lakeId: 'l1' };

/** Build a mock `db` whose platform table and override rows are fixed per test. */
function makeDb(
  platform: Record<string, string>,
  overrides: Array<Partial<IScopedSetting>> = [],
  opts?: { throwOverrides?: boolean; throwPlatform?: boolean }
) {
  return {
    adminSettings: {
      findAll: async () => {
        if (opts?.throwPlatform) throw new Error('settings table down');
        return Object.entries(platform).map(([settingName, settingValue]) => ({ settingName, settingValue }));
      },
      findBySettingNames: async (names: string[]) => {
        if (opts?.throwPlatform) throw new Error('settings table down');
        return names.filter(n => platform[n] != null).map(n => ({ settingName: n, settingValue: platform[n] }));
      },
    },
    scopedSettings: {
      findOverrides: async (scopes: ScopeRef[], names: string[]) => {
        if (opts?.throwOverrides) throw new Error('overlay down');
        return overrides.filter(
          o =>
            names.includes(o.settingName as string) &&
            scopes.some(s => s.scopeLevel === o.scopeLevel && s.scopeId === o.scopeId)
        ) as IScopedSetting[];
      },
    },
  } as const;
}

function override(
  scopeLevel: SettingScopeLevel,
  scopeId: string,
  settingValue: string,
  settingName: string = KEY
): Partial<IScopedSetting> {
  return { scopeLevel: scopeLevel as IScopedSetting['scopeLevel'], scopeId, settingName, settingValue };
}

// The global caches are process-wide; reset both so each test reads its own mock repos fresh.
beforeEach(() => {
  invalidateSettingsCache();
  invalidateScopedSettingsCache();
});

describe('computeCandidateRefs (rung gating - the decision-7 seam)', () => {
  it('returns rungs narrowest-first for a fully-scoped, all-rungs setting', () => {
    const refs = computeCandidateRefs(
      KEY,
      [SettingScopeLevel.Organization, SettingScopeLevel.Owner, SettingScopeLevel.Lake],
      false,
      fullScope,
      true
    );
    expect(refs.map(r => r.scopeLevel)).toEqual([
      SettingScopeLevel.Lake,
      SettingScopeLevel.Owner,
      SettingScopeLevel.Organization,
    ]);
  });

  it('excludes the lake rung when a setting is owner-only (chunk-policy / decision 7)', () => {
    const refs = computeCandidateRefs(KEY, [SettingScopeLevel.Owner], false, fullScope, true);
    expect(refs.map(r => r.scopeLevel)).toEqual([SettingScopeLevel.Owner]);
    expect(refs.some(r => r.scopeLevel === SettingScopeLevel.Lake)).toBe(false);
  });

  it('returns nothing for a platform-only setting (no settableAt)', () => {
    expect(computeCandidateRefs(KEY, undefined, false, fullScope, true)).toEqual([]);
    expect(computeCandidateRefs(KEY, [], false, fullScope, true)).toEqual([]);
  });

  it('returns nothing and warns for a sensitive setting even if scoped', () => {
    const logger = { warn: vi.fn() };
    const refs = computeCandidateRefs(KEY, [SettingScopeLevel.Owner], true, fullScope, true, logger as never);
    expect(refs).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('refusing to scope sensitive'));
  });

  it('returns nothing when there is no scoped store', () => {
    expect(computeCandidateRefs(KEY, [SettingScopeLevel.Owner], false, fullScope, false)).toEqual([]);
  });

  it('warns when a settable rung is in scope but no store is wired (forgotten db.scopedSettings)', () => {
    const logger = { warn: vi.fn() };
    const refs = computeCandidateRefs(KEY, [SettingScopeLevel.Owner], false, fullScope, false, logger as never);
    expect(refs).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('no scoped-override store was provided'));
  });

  it('stays silent about a missing store when the scope carries no settable rung', () => {
    const logger = { warn: vi.fn() };
    // settable only at lake, but scope has no lakeId -> nothing to resolve, nothing to warn about.
    computeCandidateRefs(KEY, [SettingScopeLevel.Lake], false, { organizationId: 'o1' }, false, logger as never);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('warns and resolves wider rungs when owner is required but absent from scope', () => {
    const logger = { warn: vi.fn() };
    const refs = computeCandidateRefs(
      KEY,
      [SettingScopeLevel.Organization, SettingScopeLevel.Owner, SettingScopeLevel.Lake],
      false,
      { organizationId: 'o1' }, // no owner, no lake
      true,
      logger as never
    );
    expect(refs.map(r => r.scopeLevel)).toEqual([SettingScopeLevel.Organization]);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(`'${KEY}' is settable at owner/lake but no such rung is in scope`)
    );
  });

  // #2624 regression: the pre-#2709 check only reported a missing OWNER, so a declared Lake rung
  // resolved through a caller-derived scope (org + owner, never a lakeId) was inert in total silence.
  it('warns that a declared lake rung is inert when the scope carries owner and org but no lake', () => {
    const logger = { warn: vi.fn() };
    const refs = computeCandidateRefs(
      KEY,
      [SettingScopeLevel.Organization, SettingScopeLevel.Owner, SettingScopeLevel.Lake],
      false,
      { organizationId: 'o1', owner }, // what scopeForCaller/scopeForFileOwner build: no lakeId
      true,
      logger as never
    );
    expect(refs.map(r => r.scopeLevel)).toEqual([SettingScopeLevel.Owner, SettingScopeLevel.Organization]);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(`'${KEY}' is settable at lake but no such rung is in scope`)
    );
  });

  it('stays silent when the scope keys every declared rung', () => {
    const logger = { warn: vi.fn() };
    computeCandidateRefs(
      KEY,
      [SettingScopeLevel.Organization, SettingScopeLevel.Owner, SettingScopeLevel.Lake],
      false,
      fullScope,
      true,
      logger as never
    );
    expect(logger.warn).not.toHaveBeenCalled();
  });

  // The org rung is data-dependent, not structural: scopeForCaller/scopeForFileOwner set
  // `organizationId` only when the principal has one, and fall the owner rung back to the user. An
  // org-settable key is therefore NORMAL to resolve without an org rung, and warning here would fire
  // on every resolve for every personal user across the 10 org/owner-settable settings.
  it('stays silent for a personal (non-org) caller resolving an org/owner-settable key', () => {
    const logger = { warn: vi.fn() };
    const refs = computeCandidateRefs(
      KEY,
      [SettingScopeLevel.Organization, SettingScopeLevel.Owner],
      false,
      { owner: { id: 'u1', type: CreditHolderType.User } }, // scopeForCaller for a user with no org
      true,
      logger as never
    );
    expect(refs.map(r => r.scopeLevel)).toEqual([SettingScopeLevel.Owner]);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('stays silent for a deliberate platform-only read of a non-owner-settable key', () => {
    const logger = { warn: vi.fn() };
    // `{}` is the documented platform-only idiom (lakeAdmissionGate). It keys no declared rung, so it
    // reads as deliberate rather than as a forgotten scope.
    computeCandidateRefs(KEY, [SettingScopeLevel.Organization], false, {}, true, logger as never);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('still reports a missing owner even when the scope keys no rung at all (#1660)', () => {
    const logger = { warn: vi.fn() };
    computeCandidateRefs(
      KEY,
      [SettingScopeLevel.Organization, SettingScopeLevel.Owner],
      false,
      {},
      true,
      logger as never
    );
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(`'${KEY}' is settable at owner but no such rung is in scope`)
    );
  });
});

describe('pickOverride (narrower-wins + parse guard)', () => {
  const numberSchema = {
    safeParse: (v: unknown) => {
      const n = Number(v);
      return Number.isFinite(n) && n >= 1 ? { success: true, data: n } : { success: false };
    },
  };
  const refs: ScopeRef[] = [
    { scopeLevel: SettingScopeLevel.Lake, scopeId: 'l1' },
    { scopeLevel: SettingScopeLevel.Owner, scopeId: 'u1' },
    { scopeLevel: SettingScopeLevel.Organization, scopeId: 'o1' },
  ];
  const key = (lvl: SettingScopeLevel, id: string) => JSON.stringify([lvl, id, KEY]);

  it('picks the narrowest rung that has a value', () => {
    const overrides = new Map<string, string | null>([
      [key(SettingScopeLevel.Owner, 'u1'), '1500'],
      [key(SettingScopeLevel.Organization, 'o1'), '2000'],
    ]);
    expect(pickOverride(KEY, refs, overrides, numberSchema)).toEqual({
      won: { value: 1500, source: SettingScopeLevel.Owner },
      ignored: [],
    });
  });

  it('skips an unparseable narrower override and warns, falling through to the next rung', () => {
    const logger = { warn: vi.fn() };
    const overrides = new Map<string, string | null>([
      [key(SettingScopeLevel.Lake, 'l1'), 'not-a-number'],
      [key(SettingScopeLevel.Organization, 'o1'), '2000'],
    ]);
    expect(pickOverride(KEY, refs, overrides, numberSchema, logger as never)).toEqual({
      won: { value: 2000, source: SettingScopeLevel.Organization },
      ignored: [{ scopeLevel: SettingScopeLevel.Lake, scopeId: 'l1', reason: 'unparseable' }],
    });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('unparseable override'));
  });

  it('returns won: null when no rung has a value (caller keeps platform)', () => {
    expect(pickOverride(KEY, refs, new Map(), numberSchema)).toEqual({ won: null, ignored: [] });
  });
});

describe('applyClamp (safety rail)', () => {
  const windowClamp = (v: number) => Math.min(v, 6554);
  it('clamps a numeric value above the rail', () => {
    expect(applyClamp(8000, fullScope, windowClamp)).toBe(6554);
  });
  it('leaves a value under the rail untouched', () => {
    expect(applyClamp(512, fullScope, windowClamp)).toBe(512);
  });
  it('is a no-op with no clamp or a non-numeric value', () => {
    expect(applyClamp(8000, fullScope, undefined)).toBe(8000);
    expect(applyClamp('str', fullScope, windowClamp)).toBe('str');
  });
});

describe('resolveScopedSettingEntries (stored)', () => {
  const scope = { organizationId: 'o1', owner };
  const storedFor = async (platform: Record<string, string>, overrides: ReturnType<typeof override>[] = []) =>
    (await resolveScopedSettingEntries([KEY], scope, makeDb(platform, overrides)))[KEY];

  it('is false for a key no rung stores, even though value is the coded default', async () => {
    expect(await storedFor({})).toMatchObject({ value: DATA_LAKE_SEARCH_MAX_FILES_DEFAULT, stored: false });
  });

  it('is true for a parseable platform row, including one equal to the default', async () => {
    expect(await storedFor({ [KEY]: String(DATA_LAKE_SEARCH_MAX_FILES_DEFAULT) })).toMatchObject({ stored: true });
  });

  it('is false for an unparseable platform row, which resolves to the default', async () => {
    expect(await storedFor({ [KEY]: 'not-a-number' })).toMatchObject({ stored: false });
  });

  it('is false for a blank platform row, which the schema would preprocess into the default', async () => {
    expect(await storedFor({ [KEY]: '' })).toMatchObject({ stored: false });
    expect(await storedFor({ [KEY]: '  ' })).toMatchObject({ stored: false });
  });

  it('is true when an override wins over no platform row', async () => {
    expect(await storedFor({}, [override(SettingScopeLevel.Organization, 'o1', '2000')])).toMatchObject({
      value: 2000,
      stored: true,
    });
  });

  it('flags platformRejected for a non-blank platform row that failed the schema', async () => {
    expect(await storedFor({ [KEY]: 'not-a-number' })).toMatchObject({ platformRejected: true });
  });

  it('does not flag platformRejected for an unset platform row', async () => {
    expect(await storedFor({})).not.toHaveProperty('platformRejected');
  });

  it('does not flag platformRejected for a blank platform row', async () => {
    expect(await storedFor({ [KEY]: '' })).not.toHaveProperty('platformRejected');
  });

  it('does not flag platformRejected for a valid platform row', async () => {
    expect(await storedFor({ [KEY]: '2000' })).not.toHaveProperty('platformRejected');
  });
});

describe('resolveScopedSetting (integration, through the real settingsMap)', () => {
  it('carries neither stored nor platformRejected, even for a platform row that failed the schema', async () => {
    const r = await resolveScopedSetting(KEY, {}, makeDb({ [KEY]: 'not-a-number' }));
    expect(r).toEqual({ value: DATA_LAKE_SEARCH_MAX_FILES_DEFAULT, source: SettingScopeLevel.Platform });
  });

  it('returns the platform value with an empty scope', async () => {
    const db = makeDb({ [KEY]: '3000' });
    const r = await resolveScopedSetting(KEY, {}, db);
    expect(r).toEqual({ value: 3000, source: SettingScopeLevel.Platform });
  });

  it('falls back to the coded default when there is no platform row', async () => {
    const db = makeDb({});
    const r = await resolveScopedSetting(KEY, {}, db);
    expect(r.value).toBe(DATA_LAKE_SEARCH_MAX_FILES_DEFAULT);
    expect(r.source).toBe(SettingScopeLevel.Platform);
  });

  it('an org override beats platform', async () => {
    const db = makeDb({ [KEY]: '3000' }, [override(SettingScopeLevel.Organization, 'o1', '2000')]);
    const r = await resolveScopedSetting(KEY, { organizationId: 'o1', owner }, db);
    expect(r).toEqual({ value: 2000, source: SettingScopeLevel.Organization });
  });

  it('owner beats org when no lake override exists', async () => {
    const db = makeDb({ [KEY]: '3000' }, [
      override(SettingScopeLevel.Organization, 'o1', '2000'),
      override(SettingScopeLevel.Owner, 'u1', '1500'),
    ]);
    const r = await resolveScopedSetting(KEY, { organizationId: 'o1', owner }, db);
    expect(r).toEqual({ value: 1500, source: SettingScopeLevel.Owner });
  });

  it('lake beats owner and org (narrowest wins)', async () => {
    // On LAKE_KEY, since the ladder under test is the resolver's and KEY no longer climbs that far.
    const db = makeDb({ [LAKE_KEY]: '80' }, [
      override(SettingScopeLevel.Organization, 'o1', '60', LAKE_KEY),
      override(SettingScopeLevel.Owner, 'u1', '40', LAKE_KEY),
      override(SettingScopeLevel.Lake, 'l1', '20', LAKE_KEY),
    ]);
    const r = await resolveScopedSetting(LAKE_KEY, fullScope, db);
    expect(r).toEqual({ value: 20, source: SettingScopeLevel.Lake });
  });

  it('never consults a rung the setting does not declare, even with one in scope (#2624)', async () => {
    // fullScope carries a lakeId and the row exists, so the ONLY thing keeping it out of the answer
    // is settableAt. This is the defect the issue reported, pinned from the read side: a stored
    // Lake override on a scan budget must not resolve.
    const db = makeDb({ [KEY]: '3000' }, [override(SettingScopeLevel.Lake, 'l1', '1000')]);
    const r = await resolveScopedSetting(KEY, fullScope, db);
    expect(r).toEqual({ value: 3000, source: SettingScopeLevel.Platform });
  });

  it('an unparseable override falls through to platform and is reported in ignoredOverrides', async () => {
    const db = makeDb({ [KEY]: '3000' }, [override(SettingScopeLevel.Organization, 'o1', 'not-a-number')]);
    const r = await resolveScopedSetting(KEY, { organizationId: 'o1', owner }, db);
    expect(r).toEqual({
      value: 3000,
      source: SettingScopeLevel.Platform,
      ignoredOverrides: [{ scopeLevel: SettingScopeLevel.Organization, scopeId: 'o1', reason: 'unparseable' }],
    });
  });

  it('ignores overrides when no scoped store is wired (platform-only db)', async () => {
    // An Organization row, not a Lake one: on a Lake row this would pass whether or not the store
    // gate worked, because KEY has no Lake rung to resolve it with.
    const db = makeDb({ [KEY]: '3000' }, [override(SettingScopeLevel.Organization, 'o1', '1000')]);
    const platformOnly = { adminSettings: db.adminSettings };
    const r = await resolveScopedSetting(KEY, fullScope, platformOnly);
    expect(r).toEqual({ value: 3000, source: SettingScopeLevel.Platform });
  });

  it('degrades to the platform value (and warns) when the overlay read throws', async () => {
    const logger = { warn: vi.fn(), debug: vi.fn() };
    const db = makeDb({ [KEY]: '3000' }, [], { throwOverrides: true });
    const r = await resolveScopedSetting(KEY, fullScope, db, { logger: logger as never });
    expect(r).toEqual({ value: 3000, source: SettingScopeLevel.Platform });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('overlay read failed'), expect.anything());
  });

  it('NEVER throws: a platform-read outage degrades to the coded default and warns', async () => {
    // The module contract promises the platform read is guarded too, not only the overlay read.
    const logger = { warn: vi.fn(), debug: vi.fn() };
    const db = makeDb({ [KEY]: '3000' }, [], { throwPlatform: true });
    const r = await resolveScopedSetting(KEY, fullScope, db, { logger: logger as never });
    expect(r.value).toBe(DATA_LAKE_SEARCH_MAX_FILES_DEFAULT);
    expect(r.source).toBe(SettingScopeLevel.Platform);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('platform settings read failed'),
      expect.anything()
    );
  });

  it('resolves several keys in one call, each keeping its own value', async () => {
    const db = makeDb({ dataLakeSearchMaxFiles: '3000', dataLakeSearchMaxChunks: '50000' }, [
      override(SettingScopeLevel.Organization, 'o1', '1000'),
    ]);
    const values = await resolveScopedSettingValues(
      ['dataLakeSearchMaxFiles', 'dataLakeSearchMaxChunks'],
      fullScope,
      db
    );
    expect(values.dataLakeSearchMaxFiles).toBe(1000); // org override
    expect(values.dataLakeSearchMaxChunks).toBe(50000); // no override -> platform
  });
});

describe('scope builders', () => {
  it('scopeForLake: an org-owned lake is owned by the Organization', () => {
    expect(scopeForLake({ id: 'l1', createdByUserId: 'u1', ownerKind: undefined, organizationId: 'o1' })).toEqual({
      organizationId: 'o1',
      owner: { id: 'o1', type: CreditHolderType.Organization },
      lakeId: 'l1',
    });
  });

  it('scopeForLake: an org-less lake (empty string) is individually owned', () => {
    expect(scopeForLake({ id: 'l1', createdByUserId: 'u1', ownerKind: undefined, organizationId: '' })).toEqual({
      organizationId: undefined,
      owner: { id: 'u1', type: CreditHolderType.User },
      lakeId: 'l1',
    });
  });

  it('scopeForFileOwner: org-owned file is owned by the Organization, no lake rung (decision 7)', () => {
    const s = scopeForFileOwner({ userId: 'u1', organizationId: 'o1' });
    // Owner derivation mirrors scopeForLake: org-owned -> Organization owner, so an org chunk policy
    // set via the lake path (owner:o1) is read by the file path (owner:o1), not stranded at owner:u1.
    expect(s.owner).toEqual({ id: 'o1', type: CreditHolderType.Organization });
    expect(s.organizationId).toBe('o1');
    expect(s.lakeId).toBeUndefined();
  });

  it('scopeForFileOwner: an org-less file is individually owned', () => {
    const s = scopeForFileOwner({ userId: 'u1', organizationId: '' });
    expect(s.owner).toEqual({ id: 'u1', type: CreditHolderType.User });
    expect(s.organizationId).toBeUndefined();
    expect(s.lakeId).toBeUndefined();
  });

  it('scopeForCaller (#1955): an org member resolves at owner:<orgId>, with no lake rung', () => {
    const s = scopeForCaller({ userId: 'u1', organizationId: 'o1' });
    // Owner derivation mirrors scopeForLake/scopeForFileOwner: org member -> Organization owner, so
    // an org-wide override written via any of the three paths lands at the same owner:o1 rung.
    expect(s.owner).toEqual({ id: 'o1', type: CreditHolderType.Organization });
    expect(s.organizationId).toBe('o1');
    expect(s.lakeId).toBeUndefined();
  });

  it('scopeForCaller: an org-less caller is individually owned', () => {
    const s = scopeForCaller({ userId: 'u1', organizationId: '' });
    expect(s.owner).toEqual({ id: 'u1', type: CreditHolderType.User });
    expect(s.organizationId).toBeUndefined();
    expect(s.lakeId).toBeUndefined();
  });

  // The resolver's STRUCTURAL_RUNGS treats a missing owner or lake rung as a CALLER bug, which is
  // sound only while these builders guarantee it. The cases above pin each builder on its own; this
  // pins the cross-builder invariant a FOURTH builder would have to keep, since breaking it would
  // make computeCandidateRefs warn on correct code.
  it('every builder populates the owner rung, and only scopeForLake carries a lakeId', () => {
    const built = [
      scopeForLake({ id: 'l1', createdByUserId: 'u1', ownerKind: undefined, organizationId: 'o1' }),
      scopeForLake({ id: 'l1', createdByUserId: 'u1' }),
      scopeForFileOwner({ userId: 'u1', organizationId: 'o1' }),
      scopeForFileOwner({ userId: 'u1' }),
      scopeForCaller({ userId: 'u1', organizationId: 'o1' }),
      scopeForCaller({ userId: 'u1' }),
    ];
    for (const scope of built) expect(scope.owner?.id).toBeTruthy();
    expect(built.filter(s => s.lakeId !== undefined)).toHaveLength(2); // the two scopeForLake cases
  });
});

describe('resolveScopedSettingFromOverrides (the bulk, pure resolver - #2157)', () => {
  // 'PauseLakeConvergence' rather than the numeric KEY above: the bulk API exists for the boolean
  // pause switch, and a boolean is where the `=== true` vs truthy distinction its callers depend on
  // actually lives.
  const PAUSE = 'PauseLakeConvergence' as const;
  const lake = (id: string, createdByUserId = 'u1', organizationId?: string) =>
    scopeForLake({ id, createdByUserId, organizationId });
  const pauseOverride = (scopeLevel: SettingScopeLevel, scopeId: string, settingValue: string) =>
    ({ scopeLevel, scopeId, settingName: PAUSE, settingValue }) as IScopedSetting;

  it('grades many scopes against ONE row set, in the order given', () => {
    const resolved = resolveScopedSettingFromOverrides(PAUSE, [lake('l1'), lake('l2'), lake('l3')], false, [
      pauseOverride(SettingScopeLevel.Lake, 'l2', 'true'),
    ]);

    expect(resolved.map(r => r.value)).toEqual([false, true, false]);
    expect(resolved.map(r => r.source)).toEqual([
      SettingScopeLevel.Platform,
      SettingScopeLevel.Lake,
      SettingScopeLevel.Platform,
    ]);
  });

  it('an override can point EITHER way against the platform value', () => {
    // The direction that is easy to forget: a platform-wide pause with a lake overriding back to
    // "keep running". The rescue sweep leans on this arm to keep such a lake's files sweeping.
    const [paused, running] = resolveScopedSettingFromOverrides(PAUSE, [lake('l1'), lake('l2')], true, [
      pauseOverride(SettingScopeLevel.Lake, 'l2', 'false'),
    ]);

    expect(paused.value).toBe(true);
    expect(paused.source).toBe(SettingScopeLevel.Platform);
    expect(running.value).toBe(false);
    expect(running.source).toBe(SettingScopeLevel.Lake);
  });

  it('narrower rung wins, same order as the async resolver', () => {
    const resolved = resolveScopedSettingFromOverrides(PAUSE, [lake('l1', 'u1', 'o1')], false, [
      pauseOverride(SettingScopeLevel.Organization, 'o1', 'true'),
      pauseOverride(SettingScopeLevel.Owner, 'o1', 'true'),
      pauseOverride(SettingScopeLevel.Lake, 'l1', 'false'),
    ]);

    expect(resolved[0]).toEqual({ value: false, source: SettingScopeLevel.Lake });
  });

  it('ignores rows naming a DIFFERENT setting, so a caller may pass a wider row set', () => {
    const resolved = resolveScopedSettingFromOverrides(PAUSE, [lake('l1')], false, [
      { scopeLevel: SettingScopeLevel.Lake, scopeId: 'l1', settingName: KEY, settingValue: '9' } as IScopedSetting,
    ]);

    expect(resolved[0]).toEqual({ value: false, source: SettingScopeLevel.Platform });
  });

  it('an unparseable override falls through to the platform value rather than throwing', () => {
    // Same parse-guard as pickOverride's own contract. Pinned here because this API has no overlay
    // read to fail, so a bad ROW is the only failure mode it has.
    const resolved = resolveScopedSettingFromOverrides(PAUSE, [lake('l1')], true, [
      pauseOverride(SettingScopeLevel.Lake, 'l1', 'sometimes'),
    ]);

    expect(resolved[0]).toEqual({
      value: true,
      source: SettingScopeLevel.Platform,
      ignoredOverrides: [{ scopeLevel: SettingScopeLevel.Lake, scopeId: 'l1', reason: 'unparseable' }],
    });
  });

  it('an empty row set returns the platform value for every scope, with no rung claimed', () => {
    // The fast path every bulk caller short-circuits on - it must be indistinguishable from a
    // platform-only read, or the caller's "nothing is overridden" branch would not be safe.
    const resolved = resolveScopedSettingFromOverrides(PAUSE, [lake('l1'), lake('l2')], true, []);

    expect(resolved).toEqual([
      { value: true, source: SettingScopeLevel.Platform },
      { value: true, source: SettingScopeLevel.Platform },
    ]);
  });

  it('agrees with the async single-scope resolver on the same inputs', () => {
    // The property that keeps the bulk path from becoming a second, drifting implementation of
    // narrower-wins. Both delegate to computeCandidateRefs + pickOverride; this asserts it.
    const rows = [
      pauseOverride(SettingScopeLevel.Owner, 'u1', 'true'),
      pauseOverride(SettingScopeLevel.Lake, 'l2', 'false'),
    ];
    const scopes = [lake('l1'), lake('l2'), lake('l3', 'u2')];

    const bulk = resolveScopedSettingFromOverrides(PAUSE, scopes, false, rows);

    return Promise.all(
      scopes.map(scope => resolveScopedSetting(PAUSE, scope, makeDb({ [PAUSE]: 'false' }, rows) as never))
    ).then(async single => {
      expect(bulk).toEqual(single);
    });
  });

  it("applies the setting's clamp, including to the platform value the caller passed in", () => {
    // The safety rail is not an override-only concern ("adjustable does not mean unbounded"), so it
    // has to survive the delegation. DefaultChunkSize is the setting that declares one; it clamps UP
    // to MIN_PASSAGE_TOKEN_TARGET, and the platform value is the only side reachable here - a
    // below-min OVERRIDE never gets that far, because the schema rejects it and pickOverride falls
    // through (asserted by the second scope). Both sides go through the same applyClamp call.
    const CHUNK = 'DefaultChunkSize' as const;
    const [clamped, rejectedOverride] = resolveScopedSettingFromOverrides(
      CHUNK,
      [scopeForFileOwner({ userId: 'u1' }), scopeForFileOwner({ userId: 'u2' })],
      1,
      [{ scopeLevel: SettingScopeLevel.Owner, scopeId: 'u2', settingName: CHUNK, settingValue: '1' } as IScopedSetting]
    );

    expect(clamped).toEqual({ value: MIN_PASSAGE_TOKEN_TARGET, source: SettingScopeLevel.Platform });
    expect(rejectedOverride).toEqual({
      value: MIN_PASSAGE_TOKEN_TARGET,
      source: SettingScopeLevel.Platform,
      ignoredOverrides: [{ scopeLevel: SettingScopeLevel.Owner, scopeId: 'u2', reason: 'unparseable' }],
    });
  });
});

describe('custom MCP connector settings (org-scoped object and flag)', () => {
  const orgScope: SettingScope = { organizationId: 'o1', owner };

  it('resolves the coded policy default with no rows', async () => {
    const r = await resolveScopedSetting('customMcpPolicy', orgScope, makeDb({}));
    expect(r.value).toMatchObject({ mode: 'presets_only', maxConnectionsPerUser: 20 });
    expect(r.source).toBe(SettingScopeLevel.Platform);
  });

  it('an org policy override, stored as JSON, beats the platform row', async () => {
    const db = makeDb({ customMcpPolicy: JSON.stringify({ mode: 'any' }) }, [
      override(
        SettingScopeLevel.Organization,
        'o1',
        JSON.stringify({ mode: 'allowlist', allowedHostPatterns: ['*.example.com'] }),
        'customMcpPolicy'
      ),
    ]);
    const r = await resolveScopedSetting('customMcpPolicy', orgScope, db);
    expect(r.source).toBe(SettingScopeLevel.Organization);
    expect(r.value).toMatchObject({ mode: 'allowlist', allowedHostPatterns: ['*.example.com'], allowWriteTools: true });
  });

  it('an org cannot turn the platform flag on, and an owner row is ignored', async () => {
    const db = makeDb({ EnableCustomMcpConnectors: 'false' }, [
      override(SettingScopeLevel.Organization, 'o1', 'true', 'EnableCustomMcpConnectors'),
      override(SettingScopeLevel.Owner, 'u1', 'true', 'EnableCustomMcpConnectors'),
    ]);
    const r = await resolveScopedSetting('EnableCustomMcpConnectors', orgScope, db);
    expect(r).toMatchObject({ value: false, source: SettingScopeLevel.Platform });
  });

  it('an org closes connectors with policy mode off, which wins over a platform on', async () => {
    const db = makeDb({ EnableCustomMcpConnectors: 'true', customMcpPolicy: JSON.stringify({ mode: 'any' }) }, [
      override(SettingScopeLevel.Organization, 'o1', JSON.stringify({ mode: 'off' }), 'customMcpPolicy'),
    ]);
    const flag = await resolveScopedSetting('EnableCustomMcpConnectors', orgScope, db);
    const policy = await resolveScopedSetting('customMcpPolicy', orgScope, db);
    expect(isCustomMcpEnabled(flag.value, policy.value)).toBe(false);
    expect(isCustomMcpEnabled(flag.value, { mode: 'any' })).toBe(true);
  });
});

describe('strict security-setting reads', () => {
  it('rejects a failed org-policy lookup instead of reopening a disabled org', async () => {
    const db = makeDb(
      { customMcpPolicy: JSON.stringify({ mode: 'any' }) },
      [override(SettingScopeLevel.Organization, 'o1', JSON.stringify({ mode: 'off' }), 'customMcpPolicy')],
      { throwOverrides: true }
    );
    await expect(
      resolveScopedSettingEntries(['customMcpPolicy'], fullScope, db, {
        readFailureMode: 'throw',
      })
    ).rejects.toThrow('overlay down');
  });

  it('rejects a failed platform blocklist lookup instead of treating it as empty', async () => {
    const db = makeDb({}, [], { throwPlatform: true });
    await expect(
      resolveScopedSettingEntries(['customMcpBlockedHosts'], fullScope, db, {
        readFailureMode: 'throw',
      })
    ).rejects.toThrow('settings table down');
  });

  it('threads strict resolution through the single-key and values APIs', async () => {
    const db = makeDb({}, [], { throwPlatform: true });
    await expect(
      resolveScopedSetting('customMcpPolicy', fullScope, db, {
        readFailureMode: 'throw',
      })
    ).rejects.toThrow('settings table down');
    await expect(
      resolveScopedSettingValues(['customMcpPolicy'], fullScope, db, {
        readFailureMode: 'throw',
      })
    ).rejects.toThrow('settings table down');
  });
});

describe('scopeForLake platform owner', () => {
  it('is owned by the platform principal, never the stored creator', () => {
    expect(scopeForLake({ id: 'l1', createdByUserId: 'u1', ownerKind: 'platform', organizationId: undefined })).toEqual(
      {
        organizationId: undefined,
        owner: { id: PLATFORM_LAKES_SYSTEM_USER_ID, type: CreditHolderType.User },
        lakeId: 'l1',
      }
    );
  });
});
