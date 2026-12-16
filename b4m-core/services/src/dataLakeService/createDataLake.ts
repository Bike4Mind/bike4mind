import type {
  DataLakePendingConnector,
  IAdminSettingsRepository,
  IDataLakeAccessGrantRepository,
  IDataLakeDocument,
  IDataLakeRepository,
  LakeAuditPrincipal,
  LakeConfigChangeField,
} from '@bike4mind/common';
import {
  ConflictError,
  CreateDataLakeRequestInput,
  DATA_LAKES,
  ForbiddenError,
  PLATFORM_LAKES_SYSTEM_USER_ID,
  isRegistryLakeKey,
  MAX_DATA_LAKE_SLUG_LENGTH,
  normalizeEntitlementKey,
  slugifyDataLakeName,
  secureParameters,
  BadRequestError,
} from '@bike4mind/common';
import {
  TAG_PREFIX_UNAVAILABLE_CODE,
  collidesWithRegistryPrefix,
  findCollidingPrefixLakes,
} from './tagPrefixCollision';
import { getOrCreatePlatformLakesSystemUser } from '../userApiKeyService/getSystemUser';
import { diffLakeConfig } from './diffLakeConfig';
import { assertLakeCountWithinCap } from './assertLakeCountWithinCap';
import { recordLakeConfigChange, type LakeConfigAuditAdapters } from './recordLakeConfigChange';
import type { z } from 'zod';

type PlatformLakesSystemUserAdapters = Parameters<typeof getOrCreatePlatformLakesSystemUser>[0];

type CreateDataLakeParams = z.infer<typeof CreateDataLakeRequestInput>;

interface CreateDataLakeAdapters {
  db: LakeConfigAuditAdapters['db'] & {
    dataLakes: Pick<IDataLakeRepository, 'create' | 'find' | 'countCountedCreatedBy'> &
      Partial<Pick<IDataLakeRepository, 'findOne'>>;
    /** Required, with `dataLakes.findOne`, for a platform create, which materialises the principal user first. */
    users?: PlatformLakesSystemUserAdapters['db']['users'];
    adminSettings: Pick<IAdminSettingsRepository, 'findBySettingNames' | 'findAll'>;
    dataLakeAccessGrants: Pick<IDataLakeAccessGrantRepository, 'upsertGrant'>;
  };
  logger?: LakeConfigAuditAdapters['logger'] & { warn: (msg: string, ...args: unknown[]) => void };
}

/**
 * Left out of the `create` history row: the principal column already says who created the lake,
 * and the org id and join meta-tag are internal ids an owner cannot act on.
 */
const CREATE_ROW_OMITTED_FIELDS = new Set<LakeConfigChangeField>(['createdByUserId', 'organizationId', 'datalakeTag']);

/**
 * `additionalInfo.code` on the 409 a unique slug or `datalakeTag` index answers with. A caller that
 * generated the slug itself (a connector placeholder) keys a retry on it, rather than re-reading the
 * raw duplicate-key error this service already classified.
 */
export const DATA_LAKE_SLUG_UNAVAILABLE_CODE = 'DATA_LAKE_SLUG_UNAVAILABLE';

/**
 * Builds the unique join meta-tag. Org-scoped lakes get `datalake:<org>:<slug>`;
 * org-less lakes get `datalake:<slug>`. Because the tag is the uniqueness key,
 * org-less lakes may not share a slug.
 *
 * Exported so read paths can check a persisted row's tag against the one its own slug/org
 * would mint - a row where they disagree did not come through this function.
 */
export function buildDatalakeTag(slug: string, organizationId?: string): string {
  return organizationId ? `datalake:${organizationId}:${slug}` : `datalake:${slug}`;
}

/**
 * Whether a persisted lake's `datalakeTag` is one its own slug/org could legitimately carry.
 * Tolerant of BOTH forms on purpose: a lake created org-less keeps its `datalake:<slug>` tag after
 * being promoted into an org, because setLakeVisibility deliberately does NOT re-mint the tag - it
 * is the membership join key, and re-minting would orphan every file that already carries it. So an
 * org-scoped lake is well-formed if its tag matches EITHER the org-qualified form OR the org-less
 * form. Safe because `datalakeTag` is globally unique (a sparse unique index), so accepting the
 * historical org-less form admits no cross-lake collision. Without this tolerance a promoted lake
 * would silently fail the well-formedness screen on the owner-exemption path in
 * getDynamicDataLakeTags and drop out of its own owner's dynamic lake set.
 */
export function isDatalakeTagWellFormed(lake: { datalakeTag: string; slug: string; organizationId?: string }): boolean {
  return (
    lake.datalakeTag === buildDatalakeTag(lake.slug, lake.organizationId) ||
    lake.datalakeTag === buildDatalakeTag(lake.slug, undefined)
  );
}

/**
 * Builds the `<base>-<attempt>` candidate, sized so the RESULT fits MAX_DATA_LAKE_SLUG_LENGTH
 * rather than being appended past it. Disambiguation runs after validation, so an unbounded append
 * persists a slug no other surface treats as legal - notably the `datalake:<slug>` entitlement key,
 * which registry.ts re-checks against MAX_DATA_LAKE_SLUG_LENGTH and therefore reports as unknown,
 * failing an admin's grant closed on a key that is in fact correct.
 *
 * Trailing hyphens are stripped after truncation so a cut landing mid-hyphen cannot produce
 * `...a--1`. That still matches DATA_LAKE_SLUG_REGEX (which permits interior runs) but reads as a
 * typo. The base is regex-guaranteed to start alphanumeric, so the trim can never empty it, and the
 * shortest reachable result is a 1-char base plus a 2-char suffix - still over the 2-char minimum.
 *
 * Truncating means a max-length name loses its tail on collision, and two names sharing a
 * (MAX - suffix.length)-char prefix collapse onto ONE candidate family, so they share the caller's
 * 50-attempt budget instead of each having their own. That is the intended trade - a hash suffix
 * would read worse to the lake's owner - but it is why the caller's exhaustion path is now
 * reachable by lakes with different names.
 */
function withDisambiguatingSuffix(baseSlug: string, attempt: number): string {
  const suffix = `-${attempt}`;
  // Room is derived from `suffix.length`, deliberately, NOT hardcoded to 2: attempts 10-49 already
  // carry a 3-char suffix, so a literal would persist 61 today - this is not a hypothetical about
  // raising the cap. `keeps fitting once the suffix reaches two digits` is the test that catches it;
  // keep that test if you touch this line.
  const trimmedBase = baseSlug.slice(0, MAX_DATA_LAKE_SLUG_LENGTH - suffix.length).replace(/-+$/, '');
  return `${trimmedBase}${suffix}`;
}

/**
 * Resolves a slug collision within the lake's scope (org) deterministically by
 * appending -1, -2, ... until free. Keeps create idempotent-ish instead of hard-failing.
 *
 * A slug is "taken" if a lake in the same scope holds it OR if it would mint a meta-tag the
 * static registry already owns. The registry has no Mongo documents, so the unique index on
 * `datalakeTag` cannot see that second collision - and the meta-tag is an ownership BYPASS in
 * buildOwnershipConditions, so a lake minting `datalake:<registry-slug>` would read every
 * tenant's files in that registry lake.
 *
 * A registry lake's id or slug is taken in every scope, org included: an org lake holding one
 * could otherwise be moved org-less later, and id-or-slug lookups answer such a key with one lake.
 *
 * Also taken if any lake, in any scope, already carries the tag it would mint: setLakeVisibility
 * moves a lake between scopes without re-minting its tag, so the scope check alone can pass a slug
 * whose tag the globally unique index then rejects.
 */
async function disambiguateSlug(
  db: { dataLakes: Pick<IDataLakeRepository, 'find'> },
  baseSlug: string,
  organizationId?: string
): Promise<string> {
  const scope = organizationId ? { organizationId } : { organizationId: { $in: [null, ''] } };
  const reservedTags = new Set(DATA_LAKES.map(lake => lake.datalakeTag));
  for (let attempt = 0; attempt < 50; attempt++) {
    const slug = attempt === 0 ? baseSlug : withDisambiguatingSuffix(baseSlug, attempt);
    const datalakeTag = buildDatalakeTag(slug, organizationId);
    if (reservedTags.has(datalakeTag) || isRegistryLakeKey(slug)) continue;
    const existing = await db.dataLakes.find({ ...scope, slug });
    if (existing.length > 0) continue;
    const tagHolders = await db.dataLakes.find({ datalakeTag });
    if (tagHolders.length === 0) return slug;
  }
  throw new BadRequestError(
    `Could not find an available slug for "${baseSlug}" after 50 attempts — choose another name`
  );
}

/**
 * The slug `createDataLake` would mint for `name` right now, `-N` suffix included, so the wizard
 * can show it before create. Advisory only: a concurrent create can still take it first. Lakes in
 * any status count as taken, including deleted ones (they keep their slug for restore).
 */
export async function previewDataLakeSlug(
  db: { dataLakes: Pick<IDataLakeRepository, 'find'> },
  name: string,
  organizationId?: string
): Promise<string> {
  return disambiguateSlug(db, slugifyDataLakeName(name), organizationId);
}

/**
 * Refuses a `fileTagPrefix` that another lake in scope already matches.
 *
 * Two lakes sharing a prefix share their prefix-tagged files, so permanently deleting one would
 * destroy files that only the other holds - overlap (exact or nested) has no DB-level constraint
 * to stop it. Rejecting rather than auto-suffixing like the slug: `acme:-1` is not a meaningful
 * prefix, and silently rewriting it would change every tag the taxonomy step just showed the user.
 *
 * Read-then-write, so two concurrent creates in one scope can still both pass for an OVERLAPPING
 * (not exact-equal) prefix, or for an org-scope exact match - the correct key for either is
 * conditional (org arm OR creator arm) and overlap-aware, which no single unique index expresses.
 * A same-creator EXACT match is now backstopped by a real unique index on DataLakeModel
 * ({ createdByUserId, fileTagPrefix }), closing that one slice of the race.
 */
async function assertPrefixAvailable(
  db: CreateDataLakeAdapters['db'],
  userId: string,
  rawPrefix: string,
  organizationId?: string
): Promise<void> {
  if (collidesWithRegistryPrefix(rawPrefix)) {
    throw new BadRequestError(
      `Tag prefix "${rawPrefix}" is reserved by a built-in knowledge base - choose a different prefix.`,
      { code: TAG_PREFIX_UNAVAILABLE_CODE }
    );
  }
  const [clash] = await findCollidingPrefixLakes(db, rawPrefix, { createdByUserId: userId, organizationId });
  if (clash) {
    // The clash is named only when the caller created it. An org lake gated by a tag or
    // entitlement the caller lacks is invisible to them everywhere else, and echoing its name
    // here would turn this into a guess-confirm oracle for lakes they cannot read.
    const naming = clash.createdByUserId === userId ? ` ("${clash.name}")` : ' in this organization';
    throw new BadRequestError(
      `Tag prefix "${rawPrefix}" overlaps an existing data lake${naming} - choose a different prefix.`,
      { code: TAG_PREFIX_UNAVAILABLE_CODE }
    );
  }
}

export const createDataLake = async (
  userId: string,
  parameters: CreateDataLakeParams,
  { db, logger }: CreateDataLakeAdapters,
  // The lake's org scope. The route resolves this from the caller's active-switcher org and
  // authorization-validates it (resolveActiveOrg) before passing it here - the service trusts
  // it as an already-checked value and never re-derives it from the raw request body.
  requestedOrganizationId?: string,
  /** Set by a route that accepts API-key auth, so a key-driven create is attributed to the key. */
  auditPrincipal?: LakeAuditPrincipal,
  // Server-decided, never read from the request body: only a connector-first create route sets it.
  options?: { pendingConnector?: DataLakePendingConnector; ownerKind?: 'platform'; isAdmin?: boolean }
): Promise<IDataLakeDocument> => {
  const params = secureParameters(parameters, CreateDataLakeRequestInput);
  const isAdmin = options?.isAdmin === true;
  const isPlatformCreate = options?.ownerKind === 'platform';
  if (isPlatformCreate && !isAdmin) {
    throw new ForbiddenError('Only an administrator can create a platform lake');
  }
  // A platform lake is never org-scoped: an org id would hand that org's admins manage rights on it.
  const organizationId = isPlatformCreate ? undefined : requestedOrganizationId;

  await assertLakeCountWithinCap(db, userId, logger);

  // Before the slug work: a rejected prefix should fail fast rather than after resolving a slug.
  await assertPrefixAvailable(db, userId, params.fileTagPrefix, organizationId);

  // Lowercased at the mint point, so a lake can never be created with a mixed-case slug and
  // therefore never with a mixed-case `datalakeTag`. That matters because the meta-tag write gates
  // (`assertCanWriteDataLakeTags` and friends) lowercase their input before an exact-match lookup: a
  // mixed-case stored tag would resolve to no lake and refuse a write its owner is entitled to make.
  // Normalizing here rather than inside `buildDatalakeTag` deliberately leaves that function pure, so
  // the well-formedness comparison in `getDynamicDataLakeTags` still reproduces existing rows exactly
  // and no already-persisted lake is reclassified by this change.
  const slug = await disambiguateSlug(db, params.slug.toLowerCase(), organizationId);
  const datalakeTag = buildDatalakeTag(slug, organizationId);

  if (isPlatformCreate) {
    const { users } = db;
    const { findOne } = db.dataLakes;
    if (!users || !findOne) throw new Error('A platform lake create needs the users and dataLakes.findOne adapters');
    const logError = logger?.error?.bind(logger);
    await getOrCreatePlatformLakesSystemUser({
      db: { users, dataLakes: { findOne } },
      logger: logError ? { error: logError } : undefined,
    });
  }

  // Lakes start in 'draft' and stay invisible to Discover and retrieval until published via
  // `promoteDataLake` - nothing else moves them out of draft, so the client reads `status` off
  // this response to disclose that (#3222).
  try {
    const dataLake = await db.dataLakes.create({
      name: params.name,
      slug,
      description: params.description,
      fileTagPrefix: params.fileTagPrefix,
      datalakeTag,
      requiredUserTag: params.requiredUserTag,
      requiredEntitlement: params.requiredEntitlement ? normalizeEntitlementKey(params.requiredEntitlement) : undefined,
      // Undefined falls through to the Mongoose schema default ('curated'); see the schema comment
      // on CreateDataLakeRequestInput for why only the caller's own request may set this here.
      origin: params.origin,
      createdByUserId: userId,
      ...(isPlatformCreate ? { ownerKind: 'platform' as const } : {}),
      organizationId,
      status: 'draft',
      ...(options?.pendingConnector ? { pendingConnector: options.pendingConnector } : {}),
      fileCount: 0,
      totalSizeBytes: 0,
      totalChunkedChars: 0,
    } as Omit<IDataLakeDocument, 'id' | 'createdAt' | 'updatedAt'>);

    // A platform lake is owned through its principal grant (createdByUserId stays as provenance),
    // so a failed write must fail the create. The creator gets no grant: an admin reaches the
    // lake as an admin, never as its owner.
    if (isPlatformCreate) {
      await db.dataLakeAccessGrants.upsertGrant({
        dataLakeId: dataLake.id,
        principalType: 'user',
        principalId: PLATFORM_LAKES_SYSTEM_USER_ID,
        role: 'owner',
        grantedByUserId: userId,
      });
    } else {
      // Seed the creator's explicit owner grant so the lake is self-describing for the membership
      // view (#1672), succession, and transfer (transfer moves this owner row rather than mutating
      // the immutable createdByUserId). Best-effort by design: management/ownership resolution falls
      // back to createdByUserId when no owner grant exists, so a failed seed leaves the lake correctly
      // owned - it just isn't yet listed as an explicit row. A hard failure here would strand an
      // already-created lake, which is the worse outcome; log so a missing seed is diagnosable rather
      // than silent.
      try {
        await db.dataLakeAccessGrants.upsertGrant({
          dataLakeId: dataLake.id,
          principalType: 'user',
          principalId: userId,
          role: 'owner',
          grantedByUserId: userId,
        });
      } catch (grantErr) {
        logger?.warn(
          '[dataLakes] failed to seed owner access grant for new lake; ownership falls back to createdByUserId',
          { dataLakeId: dataLake.id, err: grantErr }
        );
      }
    }

    await recordLakeConfigChange(
      {
        actor: { userId, isAdmin, administeredOrgIds: [], auditPrincipal },
        lake: dataLake,
        action: 'create',
        changes: diffLakeConfig({}, dataLake).filter(change => !CREATE_ROW_OMITTED_FIELDS.has(change.field)),
      },
      { db, logger }
    );

    return dataLake;
  } catch (err) {
    throw mapCreateDuplicateKeyError(err, { slug, fileTagPrefix: params.fileTagPrefix }, logger);
  }
};

/**
 * Turns a unique-index rejection of the insert into the error the caller should see, so a collision
 * the pre-checks above missed answers 4xx instead of 500. Anything else is returned unchanged.
 *
 * Dispatched on `keyPattern`, not on the bare code, because this collection carries several unique
 * indexes and each collision means something different to the user:
 *
 * - `fileTagPrefix` ({ createdByUserId, fileTagPrefix }): a concurrent create by the same user won
 *   the race against assertPrefixAvailable. Same friendly error the read-arm check produces.
 * - `slug` or `datalakeTag`: disambiguateSlug cleared this slug, yet an index rejected it. Either a
 *   concurrent create in the same scope took it first (a resubmit then sees the winner and suffixes
 *   past it), or the collection still carries an index wider than the per-scope one the model
 *   declares (the legacy global `slug_1`, which the 20260529000000 migration drops; there a resubmit
 *   computes the same slug and only another name gets through). Answer 409 rather than guess which.
 *   The holder may sit in another org, so it is never named.
 *
 * The slug arm logs the index's key pattern: a recurring warning means an environment still has the
 * legacy index, and that is fixed by running the migration, not here.
 */
function mapCreateDuplicateKeyError(
  err: unknown,
  attempted: { slug: string; fileTagPrefix: string },
  logger?: CreateDataLakeAdapters['logger']
): unknown {
  const keyPattern = duplicateKeyPattern(err);
  if (!keyPattern) return err;
  if ('fileTagPrefix' in keyPattern) {
    return new BadRequestError(
      `Tag prefix "${attempted.fileTagPrefix}" overlaps an existing data lake - choose a different prefix.`,
      { code: TAG_PREFIX_UNAVAILABLE_CODE }
    );
  }
  if ('slug' in keyPattern || 'datalakeTag' in keyPattern) {
    logger?.warn('[dataLakes] create rejected by a unique index the slug pre-check cleared', {
      slug: attempted.slug,
      keyPattern,
    });
    return new ConflictError(`The data lake slug "${attempted.slug}" is already taken - choose a different name.`, {
      code: DATA_LAKE_SLUG_UNAVAILABLE_CODE,
    });
  }
  return err;
}

/** The violated index's key pattern when `err` is a duplicate-key error that names one. */
function duplicateKeyPattern(err: unknown): Record<string, unknown> | undefined {
  if (typeof err !== 'object' || err === null) return undefined;
  const { code, keyPattern } = err as { code?: unknown; keyPattern?: unknown };
  if (code !== 11000 || typeof keyPattern !== 'object' || keyPattern === null) return undefined;
  return keyPattern as Record<string, unknown>;
}
