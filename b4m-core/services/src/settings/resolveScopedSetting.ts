import {
  CreditHolderType,
  IAdminSettingsRepository,
  IScopedSetting,
  IScopedSettingsRepository,
  isBlankSettingValue,
  ScopeRef,
  SettingKey,
  SettingScope,
  SettingScopeLevel,
  SettingValue,
  SETTING_SCOPE_PRECEDENCE,
  settingsMap,
  PLATFORM_LAKES_SYSTEM_USER_ID,
} from '@bike4mind/common';
import { getScopedOverrides, getSettingsByNames, getSettingsValue, scopedOverrideKey } from '@bike4mind/utils/settings';
import { Logger } from '@bike4mind/observability';

/**
 * Scoped settings resolver - the mechanism for epic #1658's governing rule: "every operational value
 * is a lever resolved platform -> org -> owner -> lake, with the narrower scope winning."
 *
 * Platform values live in `AdminSettings` (read via the existing cached accessor); org/owner/lake
 * OVERRIDES live in the `ScopedSetting` overlay. A setting participates only if it opts in via its
 * definition's `scope` metadata (`settableAt`), so a setting with no metadata resolves to exactly its
 * platform value at every scope - which is why every existing platform-only consumer is unchanged.
 *
 * By default, failed reads and unparseable overrides fall back to the next wider scope. Security
 * callers opt into `readFailureMode: 'throw'` so an unavailable policy cannot grant access through
 * a wider fallback. Missing settings still resolve to their registered defaults.
 */

/** A narrower-rung override that existed but was skipped during resolution, and why. */
export interface IgnoredOverride {
  scopeLevel: SettingScopeLevel;
  scopeId: string;
  reason: 'unparseable';
}

export interface ResolvedSetting<T> {
  value: T;
  /** Which rung supplied the winning value - for observability, so a smoke test can see a lever fire. */
  source: SettingScopeLevel;
  /**
   * Narrower rungs that had a stored override but were skipped rather than winning (currently: failed
   * the setting's own schema parse). Absent/empty when nothing was skipped. Lets a caller distinguish
   * "no override exists" from "an override exists but was discarded" - the same `source: 'platform'`
   * response otherwise looks identical for both, which is exactly the silent-lever failure epic #1658
   * exists to prevent.
   */
  ignoredOverrides?: IgnoredOverride[];
}

/**
 * A {@link ResolvedSetting} plus whether any rung actually stored a value for it. `stored: false` means
 * `value` is the coded default - the only way to tell "never set" from "set to exactly the default",
 * which both read paths otherwise return identically.
 */
export interface ScopedSettingEntry<T> extends ResolvedSetting<T> {
  stored: boolean;
  /**
   * Set when the platform row holds a non-blank value that failed the setting's schema, so `value`
   * is the coded default despite a stored row. Separates "dropped" from "never set" (both `stored: false`).
   */
  platformRejected?: true;
}

/** The repositories the resolver reads. `scopedSettings` is optional: absent means platform-only. */
export interface ScopedSettingsDb {
  adminSettings: Pick<IAdminSettingsRepository, 'findBySettingNames' | 'findAll'>;
  scopedSettings?: Pick<IScopedSettingsRepository, 'findOverrides'>;
}

export type ScopedSettingResolveOptions = {
  logger?: Logger;
  /** Security decisions must reject failed reads instead of trusting a wider fallback. */
  readFailureMode?: 'fallback' | 'throw';
};

function scopeIdForLevel(scope: SettingScope, level: SettingScopeLevel): string | undefined {
  switch (level) {
    case SettingScopeLevel.Lake:
      return scope.lakeId || undefined;
    case SettingScopeLevel.Owner:
      return scope.owner?.id || undefined;
    case SettingScopeLevel.Organization:
      return scope.organizationId || undefined;
    default:
      return undefined;
  }
}

/**
 * The rungs whose absence from a scope is STRUCTURAL rather than incidental, so an inert declaration
 * of one is a caller bug worth reporting. All three scope builders always populate `owner` (falling
 * back to the individual user), and only `scopeForLake` ever populates `lakeId` - so either one
 * missing means the caller built the wrong shape of scope. `Organization` is deliberately absent:
 * `SettingScope.organizationId` is "the organization boundary the resource lives under, if any", so
 * every personal (non-org) caller legitimately keys no org rung.
 *
 * This checks the SCOPE, not the declaration. The epic's companion mandate - a lake-settable setting
 * is also owner-settable (#1660) - is a property of the registration, and is pinned where it belongs,
 * by `settings.scopeMetadata.test.ts`, so there is no need to re-derive it on every resolve.
 */
const STRUCTURAL_RUNGS: readonly SettingScopeLevel[] = [SettingScopeLevel.Owner, SettingScopeLevel.Lake];

/**
 * The override rungs a key can be resolved from for this scope, narrowest-first. Pure and free of the
 * global `settingsMap` (settableAt/isSensitive are passed in) so the gating logic - which encodes epic
 * decision 7: a chunk-policy setting `settableAt: ['owner']` yields no lake rung, so a lake can never
 * override it - is seam-testable. Empty when the key is platform-only, sensitive, has no store, or the
 * scope carries none of its rungs. Warns (never throws) when the scope cannot key a declared rung that
 * {@link STRUCTURAL_RUNGS} says it always should - an override stored at that rung would be inert.
 */
export function computeCandidateRefs(
  key: string,
  settableAt: readonly SettingScopeLevel[] | undefined,
  isSensitive: boolean,
  scope: SettingScope,
  hasStore: boolean,
  logger?: Logger
): ScopeRef[] {
  if (!settableAt || settableAt.length === 0) return [];
  if (!hasStore) {
    // A scoped-capable setting resolved with a populated scope but no overlay store wired is almost
    // always a caller that forgot to add `scopedSettings` to its ad-hoc `db` object (there is no
    // central aggregate to inherit it from). Silently falling back to platform-only is exactly the
    // no-op lever the epic forbids, so say so when the scope actually carried a settable rung.
    const carriesSettableRung = settableAt.some(level => !!scopeIdForLevel(scope, level));
    if (carriesSettableRung) {
      logger?.warn?.(
        `[scopedSettings] '${key}' is settable at ${settableAt.join('/')} and a matching rung is in scope, ` +
          `but no scoped-override store was provided; resolving platform value only`
      );
    }
    return [];
  }
  if (isSensitive) {
    // Sensitive values live encrypted in AdminSettings and are stored plaintext-only in the overlay;
    // never resolve one through a scoped rung. The lockstep test forbids the registration; this is
    // the runtime backstop so a stray row can never surface a scoped sensitive value.
    logger?.warn?.(`[scopedSettings] refusing to scope sensitive setting '${key}'; using platform value`);
    return [];
  }
  // A declared rung this scope cannot key is an inert lever: an operator stores an override there and
  // this caller silently ignores it. That is #2624 exactly - three search budgets declared Lake while
  // their only callers passed `scopeForCaller`, a builder that never carries a lakeId, so the rung
  // resolved nothing and nothing said so. The pre-#2709 check reported only a missing OWNER, which is
  // why the Lake half of that stayed invisible. Reporting it here rather than in a declaration-side
  // guard is deliberate: whether a rung is honored is a property of the CALL SITE, and every consumer
  // passes through this function - including one in a private overlay, which no static check over
  // this repo could see (the false-positive that scoped #1683's guard down to one setting family).
  const inert = settableAt.filter(level => STRUCTURAL_RUNGS.includes(level) && !scopeIdForLevel(scope, level));
  if (inert.length > 0) {
    logger?.warn?.(
      `[scopedSettings] '${key}' is settable at ${inert.join('/')} but no such rung is in scope; ` +
        `an override stored there is inert for this caller`
    );
  }

  const refs: ScopeRef[] = [];
  for (const level of SETTING_SCOPE_PRECEDENCE) {
    if (!settableAt.includes(level)) continue;
    const id = scopeIdForLevel(scope, level);
    if (id) refs.push({ scopeLevel: level, scopeId: id });
  }
  return refs;
}

/**
 * Pick the winning override for one key from a pre-fetched overrides map: the narrowest rung whose
 * value parses against `schema` wins; an unparseable override is skipped (warn, and reported in
 * `ignored`) and resolution falls through. `won` is null when no override wins (the caller keeps the
 * platform value). Pure, so the narrower-wins + parse-guard decision is seam-testable without a DB or
 * the global settingsMap.
 */
export function pickOverride(
  key: string,
  refs: ScopeRef[],
  overrides: Map<string, string | null>,
  schema: { safeParse: (v: unknown) => { success: boolean; data?: unknown } },
  logger?: Logger
): { won: { value: unknown; source: SettingScopeLevel } | null; ignored: IgnoredOverride[] } {
  const ignored: IgnoredOverride[] = [];
  for (const ref of refs) {
    const raw = overrides.get(scopedOverrideKey(ref.scopeLevel, ref.scopeId, key));
    if (raw === null || raw === undefined) continue;
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
      logger?.warn?.(`[scopedSettings] ignoring unparseable override for '${key}' at ${ref.scopeLevel}:${ref.scopeId}`);
      ignored.push({ scopeLevel: ref.scopeLevel, scopeId: ref.scopeId, reason: 'unparseable' });
      continue;
    }
    return { won: { value: parsed.data, source: ref.scopeLevel }, ignored };
  }
  return { won: null, ignored };
}

/**
 * Apply a setting's safety-rail clamp to a resolved value ("adjustable does not mean unbounded"). A
 * no-op unless a clamp is declared and the value is numeric - the canonical use is bounding a chunk
 * size to the embedding model's context window (#1662). Pure and exported so the rail is testable
 * independently of which rung produced the value.
 */
export function applyClamp(
  value: unknown,
  scope: SettingScope,
  clamp?: (v: number, s: SettingScope) => number
): unknown {
  if (!clamp || typeof value !== 'number') return value;
  return clamp(value, scope);
}

/**
 * Core resolution: value + winning source for every key, narrower rung winning. One platform read
 * and at most one overlay query cover all keys. Both public APIs derive from this.
 */
async function resolveAll<K extends SettingKey>(
  keys: readonly K[],
  scope: SettingScope,
  db: ScopedSettingsDb,
  options: ScopedSettingResolveOptions = {}
): Promise<Map<K, ScopedSettingEntry<SettingValue<K>>>> {
  const { logger, readFailureMode = 'fallback' } = options;
  const result = new Map<K, ScopedSettingEntry<SettingValue<K>>>();
  if (keys.length === 0) return result;

  // 1. Platform base for every key (existing cached accessor - a warm cache costs no round-trip).
  //    Read errors degrade unless the caller requires strict resolution. `getSettingsByNames`
  //    yields `string | null`; strip the nulls so getSettingsValue sees a genuinely-missing key and falls to
  //    the coded default, instead of coercing null (e.g. z.coerce.number() would turn null into 0).
  const platformRecord: Record<string, string> = {};
  try {
    const raw = await getSettingsByNames(keys as unknown as SettingKey[], db, { logger });
    for (const [name, val] of Object.entries(raw)) {
      if (val !== null && val !== undefined) platformRecord[name] = val;
    }
  } catch (err) {
    if (readFailureMode === 'throw') throw err;
    logger?.warn?.('[scopedSettings] platform settings read failed; resolving coded defaults', err);
  }

  // 2. Collect every possible (rung, key) override and fetch them in a single overlay query.
  const refsByKey = new Map<K, ScopeRef[]>();
  const allRefs = new Map<string, ScopeRef>();
  const scopedKeys: SettingKey[] = [];
  const hasStore = !!db.scopedSettings;
  for (const key of keys) {
    // `key` is a registered SettingKey, so `settingsMap[key]` is always present - accessed unguarded
    // here and in the resolve loop below (the `scope`/`isSensitive` fields are the optional parts).
    const def = settingsMap[key] as { scope?: { settableAt: readonly SettingScopeLevel[] }; isSensitive?: boolean };
    const refs = computeCandidateRefs(key, def.scope?.settableAt, !!def.isSensitive, scope, hasStore, logger);
    if (refs.length === 0) continue;
    refsByKey.set(key, refs);
    scopedKeys.push(key);
    for (const ref of refs) allRefs.set(`${ref.scopeLevel}:${ref.scopeId}`, ref);
  }

  let overrides = new Map<string, string | null>();
  if (allRefs.size > 0 && db.scopedSettings) {
    try {
      overrides = await getScopedOverrides(
        Array.from(allRefs.values()),
        scopedKeys,
        { scopedSettings: db.scopedSettings },
        { logger }
      );
    } catch (err) {
      if (readFailureMode === 'throw') throw err;
      logger?.warn?.('[scopedSettings] overlay read failed; resolving platform values only', err);
    }
  }

  // 3. Resolve each key: narrowest valid override wins, else platform. Clamp last (a safety rail that
  //    also applies to the platform value - "adjustable does not mean unbounded").
  for (const key of keys) {
    const def = settingsMap[key];
    let value: unknown = getSettingsValue(key, platformRecord, def.defaultValue as never);
    let source = SettingScopeLevel.Platform;

    const { won, ignored } = pickOverride(key, refsByKey.get(key) ?? [], overrides, def.schema, logger);
    if (won) {
      value = won.value;
      source = won.source;
    }

    const clamp = (def as { scope?: { clamp?: (v: number, s: SettingScope) => number } }).scope?.clamp;
    const clamped = applyClamp(value, scope, clamp);
    if (clamped !== value) {
      logger?.debug?.(`[scopedSettings] clamped '${key}' from ${value} to ${clamped}`);
      value = clamped;
    }

    if (source !== SettingScopeLevel.Platform) {
      logger?.debug?.(`[scopedSettings] '${key}' resolved from ${source} scope`);
    }
    // An unparseable platform row resolves to the coded default above, so it counts as not stored. So
    // does a blank one: a number schema's preprocess turns '' into the prefaulted default, not a choice.
    const raw = platformRecord[key];
    const platformParses = !isBlankSettingValue(raw) && def.schema.safeParse(raw).success;
    const stored = !!won || platformParses;
    const platformRejected = !won && raw !== undefined && !isBlankSettingValue(raw) && !platformParses;
    result.set(key, {
      value: value as SettingValue<K>,
      source,
      ...(ignored.length > 0 ? { ignoredOverrides: ignored } : {}),
      stored,
      ...(platformRejected ? { platformRejected: true as const } : {}),
    });
  }

  return result;
}

/**
 * Resolve the effective values of several settings for one scope, narrower rung winning. Returned as
 * a mapped type so each key keeps its own value type.
 */
export async function resolveScopedSettingValues<K extends SettingKey>(
  keys: readonly K[],
  scope: SettingScope,
  db: ScopedSettingsDb,
  opts?: ScopedSettingResolveOptions
): Promise<{ [P in K]: SettingValue<P> }> {
  const entries = await resolveScopedSettingEntries(keys, scope, db, opts);
  const out = {} as { [P in K]: SettingValue<P> };
  for (const key of keys) out[key] = entries[key].value;
  return out;
}

/**
 * {@link resolveScopedSettingValues} with each key's full resolution, including `stored` - for a
 * consumer that must treat an unset setting differently from one explicitly set to its default.
 */
export async function resolveScopedSettingEntries<K extends SettingKey>(
  keys: readonly K[],
  scope: SettingScope,
  db: ScopedSettingsDb,
  opts?: ScopedSettingResolveOptions
): Promise<{ [P in K]: ScopedSettingEntry<SettingValue<P>> }> {
  const resolved = await resolveAll(keys, scope, db, opts);
  const out = {} as { [P in K]: ScopedSettingEntry<SettingValue<P>> };
  for (const key of keys) out[key] = resolved.get(key)! as ScopedSettingEntry<SettingValue<typeof key>>;
  return out;
}

/** Resolve one setting for a scope, returning the winning value and which rung produced it. */
export async function resolveScopedSetting<K extends SettingKey>(
  key: K,
  scope: SettingScope,
  db: ScopedSettingsDb,
  opts?: ScopedSettingResolveOptions
): Promise<ResolvedSetting<SettingValue<K>>> {
  const resolved = await resolveAll([key], scope, db, opts);
  // Entry-only fields stay off the single-key result, matching its ResolvedSetting type.
  const { stored, platformRejected, ...setting } = resolved.get(key)!;
  return setting;
}

/**
 * Resolve one setting across MANY scopes from an ALREADY-FETCHED override set. The bulk twin of
 * {@link resolveScopedSetting}, and PURE - no platform read, no overlay read, no cache.
 *
 * The async API resolves one scope per call, which is the wrong shape for a consumer that has to
 * grade every overridden lake in the install at once: that is one overlay round trip per lake. Such a
 * consumer reads the setting's whole override set in a single query
 * (`IScopedSettingsRepository.findBySettingName`), reads the platform value once, and grades here.
 * The chunk rescue sweep's per-run pause map is that consumer (#2157).
 *
 * `platformValue` is the base the caller already read - passed in rather than read here so this stays
 * pure and so the caller's own degrade-on-failure policy governs what "the platform value" means when
 * that read fails. Override rows naming a DIFFERENT setting are ignored, so a caller may hand over a
 * wider row set than it needs.
 *
 * Shares `computeCandidateRefs`, `pickOverride` and `applyClamp` with `resolveAll`, so "narrower rung
 * wins", the `settableAt` gating, the sensitive-setting refusal and the safety-rail clamp each have
 * exactly ONE implementation - a second copy of narrower-wins is the drift this delegation prevents.
 * Result order matches `scopes`.
 */
export function resolveScopedSettingFromOverrides<K extends SettingKey>(
  key: K,
  scopes: readonly SettingScope[],
  platformValue: SettingValue<K>,
  overrideRows: readonly Pick<IScopedSetting, 'scopeLevel' | 'scopeId' | 'settingName' | 'settingValue'>[],
  logger?: Logger
): ResolvedSetting<SettingValue<K>>[] {
  const def = settingsMap[key] as {
    scope?: { settableAt: readonly SettingScopeLevel[]; clamp?: (v: number, s: SettingScope) => number };
    isSensitive?: boolean;
    schema: { safeParse: (v: unknown) => { success: boolean; data?: unknown } };
  };
  const overrides = new Map<string, string | null>();
  for (const row of overrideRows) {
    if (row.settingName !== key) continue;
    overrides.set(scopedOverrideKey(row.scopeLevel, row.scopeId, key), row.settingValue);
  }

  return scopes.map(scope => {
    // hasStore: true - the caller HAS read the overlay, which is what that flag reports. Passing
    // false would make computeCandidateRefs warn about a missing store and resolve platform-only.
    const refs = computeCandidateRefs(key, def.scope?.settableAt, !!def.isSensitive, scope, true, logger);
    const { won, ignored } = pickOverride(key, refs, overrides, def.schema, logger);
    const value = applyClamp(won ? won.value : platformValue, scope, def.scope?.clamp);
    return {
      value: value as SettingValue<K>,
      source: won ? won.source : SettingScopeLevel.Platform,
      ...(ignored.length > 0 ? { ignoredOverrides: ignored } : {}),
    };
  });
}

/**
 * Derive the scope of a data lake. The owner rung reflects lake ownership: an org-owned lake
 * (`organizationId` set) is owned by that Organization; otherwise the individual `createdByUserId`.
 * This is the individual-vs-org distinction #1675's cost tiers turn on, computed in exactly one place.
 *
 * Note: for an org-owned lake the org and owner rungs carry the same id (`owner` beats `organization`
 * in {@link SETTING_SCOPE_PRECEDENCE}, so the owner rung wins if both are set). They are distinct rows
 * keyed by `scopeLevel`, so this is not a collision - but an admin surface should write org-wide
 * overrides at ONE rung (the owner rung) rather than both, so intent has a single home.
 */
export function scopeForLake(lake: {
  id?: string;
  createdByUserId: string;
  organizationId?: string | null;
  ownerKind: 'platform' | undefined;
}): SettingScope {
  const orgId = lake.organizationId || undefined; // '' (org-less lake convention) counts as absent
  if (lake.ownerKind === 'platform') {
    // The platform principal's rung, never the creator's: overrides written for the creator must not act on it.
    return { owner: { id: PLATFORM_LAKES_SYSTEM_USER_ID, type: CreditHolderType.User }, lakeId: lake.id };
  }
  return {
    organizationId: orgId,
    owner: orgId
      ? { id: orgId, type: CreditHolderType.Organization }
      : { id: lake.createdByUserId, type: CreditHolderType.User },
    lakeId: lake.id,
  };
}

/**
 * Derive the scope for a file's chunk policy (#1662 / epic decision 7): file-owner altitude. The
 * `lakeId` is deliberately OMITTED - chunks are keyed per file and shared across lakes, so a file's
 * policy resolves at its owner, and each lake it belongs to is a separate CONSTRAINT the caller
 * checks, never a narrower-wins override here.
 *
 * Owner derivation MUST match `scopeForLake` (and the rule documented on `SettingOwnerType`): an
 * org-owned file (organizationId set) is owned by that Organization, otherwise by the individual
 * `userId`. If files addressed `owner:<userId>` while org lakes addressed `owner:<orgId>`, an
 * org-wide chunk policy set through the lake path would write a rung the file path never reads - the
 * "lever that does nothing" this scheme exists to prevent.
 */
export function scopeForFileOwner(file: { userId: string; organizationId?: string | null }): SettingScope {
  const orgId = file.organizationId || undefined;
  return {
    organizationId: orgId,
    owner: orgId
      ? { id: orgId, type: CreditHolderType.Organization }
      : { id: file.userId, type: CreditHolderType.User },
  };
}

/**
 * Derive the scope for a retrieval CALLER (#1955): the org/owner altitude of whoever is searching.
 * `lakeId` is deliberately omitted - a knowledge-base search spans a mixed multi-lake corpus (plus
 * the caller's own and shared files), so there is no single lake for a narrower rung to key on.
 * Owner derivation matches `scopeForLake`/`scopeForFileOwner`: an org member resolves at
 * `owner:<orgId>`, otherwise at `owner:<userId>`.
 *
 * CAVEAT for a second consumer: unlike its two siblings, this one cannot derive the org from the
 * resource - there is no resource - so it keys on `caller.organizationId`, which callers feed from
 * `user.organizationId`: the SELECTED-org display pointer, not proof of membership. The #1674
 * invariant is that org resolution comes from membership, and this is the one derivation that does
 * not satisfy it. Tolerable for a read-only BUDGET (worst case a member of two orgs reads the
 * other's ceiling for one search), and NOT tolerable for anything that grants access, hides data or
 * spends money. A consumer in that class must resolve membership first and pass the result here,
 * not reach for this function as-is.
 */
export function scopeForCaller(caller: { userId: string; organizationId?: string | null }): SettingScope {
  const orgId = caller.organizationId || undefined;
  return {
    organizationId: orgId,
    owner: orgId
      ? { id: orgId, type: CreditHolderType.Organization }
      : { id: caller.userId, type: CreditHolderType.User },
  };
}
