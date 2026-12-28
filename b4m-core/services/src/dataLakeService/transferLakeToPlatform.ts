import {
  DATALAKE_TAG_STRENGTH,
  PLATFORM_LAKES_SYSTEM_USER_ID,
  type IDataLakeAccessGrantRepository,
  type IDataLakeDocument,
  type IDataLakeGrantOfferRepository,
  type IDataLakeOwnershipOfferRepository,
  type IDataLakeRepository,
  type IFabFileRepository,
  type ILakeConfigFieldChange,
  type IOrgGitHubLakeConnectionRepository,
  type IOrgGoogleDriveConnectionRepository,
} from '@bike4mind/common';
import { BadRequestError, ForbiddenError, NotFoundError } from '@bike4mind/utils';
import { getOrCreatePlatformLakesSystemUser } from '../userApiKeyService/getSystemUser';
import { isFallbackLake } from './assertLakeAccess';
import { loadActiveLakeGrants } from './authorizeLakeManage';
import { diffLakeConfig, ownershipChange } from './diffLakeConfig';
import { lakeMembershipScope } from './lakeMembershipScope';
import { withLakeMemoryFence } from './lakeMemoryFence';
import { rehomeLakeMemoryToPrincipal, type RehomeLakeMemoryDeps } from './rehomeLakeMemoryToPrincipal';
import { resolveEffectiveOwnerIds, type ManageActor } from './manageRule';
import { recordLakeConfigChange, type LakeConfigAuditAdapters } from './recordLakeConfigChange';
import { demotePriorOwnersToCurator } from './transferLakeOwnership';

const MAX_LISTED_FILES = 20;
const SOLE_OWNER_MESSAGE =
  'Only the sole owner of a lake can transfer it to the platform. Ask the current owner to transfer ownership to you first.';

export interface TransferLakeToPlatformAdapters extends LakeConfigAuditAdapters {
  db: LakeConfigAuditAdapters['db'] & {
    dataLakes: Pick<IDataLakeRepository, 'findById' | 'update' | 'findOne'>;
    users: Parameters<typeof getOrCreatePlatformLakesSystemUser>[0]['db']['users'];
    dataLakeAccessGrants: Pick<IDataLakeAccessGrantRepository, 'listByLake' | 'upsertGrant'>;
    grantOffers: Pick<IDataLakeGrantOfferRepository, 'findPendingFor' | 'resolve'>;
    ownershipOffers: Pick<IDataLakeOwnershipOfferRepository, 'findPendingForLake' | 'resolve'>;
    fabFiles: Pick<IFabFileRepository, 'findLiveDataLakeMembersNotOwnedBy' | 'stampDataLakeTagOnPrefixOnlyMembers'>;
    orgGoogleDriveConnections: Pick<IOrgGoogleDriveConnectionRepository, 'findByDataLakeIdAny'>;
    orgGitHubLakeConnections: Pick<IOrgGitHubLakeConnectionRepository, 'findByDataLakeIdAny'>;
    lakeConnectorClaims: { findByLakeId(lakeId: string): Promise<unknown | null> };
  };
  rehome: RehomeLakeMemoryDeps;
  /** Runs the grant and flag writes as one unit (the route passes `withTransaction`). Default: inline. */
  runAtomically?: <T>(fn: () => Promise<T>) => Promise<T>;
}

export interface TransferLakeToPlatformResult {
  changed: boolean;
  lake: IDataLakeDocument;
}

async function assertNoConnector(lake: IDataLakeDocument, db: TransferLakeToPlatformAdapters['db']): Promise<void> {
  const [drive, github, claim] = await Promise.all([
    db.orgGoogleDriveConnections.findByDataLakeIdAny(lake.id),
    db.orgGitHubLakeConnections.findByDataLakeIdAny(lake.id),
    db.lakeConnectorClaims.findByLakeId(lake.id),
  ]);
  if (drive || github || claim || lake.pendingConnector) {
    throw new BadRequestError('This data lake has a connector. Disconnect it before transferring to the platform.');
  }
}

/**
 * Move a personal lake to platform ownership. Admin only, and only for a lake the acting admin
 * solely owns and whose member files are all theirs. Every step is idempotent, so a retry on a lake
 * already flagged platform skips eligibility and finishes whatever a failed run left undone. The
 * memory-write fence is held across the grant, flag, tag and memory steps, not one transaction.
 */
export async function transferLakeToPlatform(
  actor: ManageActor,
  dataLakeId: string,
  input: { budgetUsd?: number },
  { db, logger, rehome, runAtomically }: TransferLakeToPlatformAdapters
): Promise<TransferLakeToPlatformResult> {
  if (!actor.isAdmin) throw new ForbiddenError('Only a platform admin can transfer a lake to the platform');
  if (input.budgetUsd !== undefined && !(Number.isFinite(input.budgetUsd) && input.budgetUsd >= 0)) {
    throw new BadRequestError('The budget must be zero or more');
  }
  if (isFallbackLake({ id: dataLakeId })) {
    throw new BadRequestError('This data lake is built into the platform and cannot be transferred');
  }
  const lake = await db.dataLakes.findById(dataLakeId);
  if (!lake) throw new NotFoundError('Data lake not found');

  const grants = await loadActiveLakeGrants(lake, { db });
  const alreadyPlatform = lake.ownerKind === 'platform';

  if (!alreadyPlatform) {
    if (lake.organizationId) {
      throw new BadRequestError('An organization lake cannot be transferred to the platform');
    }
    await assertNoConnector(lake, db);

    const owners = resolveEffectiveOwnerIds(lake, grants);
    if (owners.length !== 1 || owners[0] !== actor.userId) {
      throw new BadRequestError(SOLE_OWNER_MESSAGE);
    }
    const foreign = await db.fabFiles.findLiveDataLakeMembersNotOwnedBy(
      lakeMembershipScope(lake),
      actor.userId,
      MAX_LISTED_FILES
    );
    if (foreign.total > 0) {
      const names = foreign.files.map(f => f.fileName || f.id).join(', ');
      const more = foreign.total > foreign.files.length ? ` and ${foreign.total - foreign.files.length} more` : '';
      throw new BadRequestError(
        `${foreign.total} file(s) in this lake were uploaded by someone else and must be removed first: ${names}${more}`
      );
    }
  }

  const atomically = runAtomically ?? (<T>(fn: () => Promise<T>) => fn());

  const fenced = await withLakeMemoryFence(
    lake.id,
    async () => {
      const grantsChanged = await atomically(async () => {
        // Read inside the unit: an ownership offer accepted since the eligibility check above has
        // changed the owners, so that transfer is now refused instead of demoting the new owner.
        const livePlatform = ((await db.dataLakes.findById(lake.id)) ?? lake).ownerKind === 'platform';
        const liveGrants = await loadActiveLakeGrants(lake, { db });
        const priorOwners = liveGrants
          .filter(
            g => g.principalType === 'user' && g.role === 'owner' && g.principalId !== PLATFORM_LAKES_SYSTEM_USER_ID
          )
          .map(g => g.principalId);
        if (!livePlatform) {
          const liveOwners = resolveEffectiveOwnerIds(lake, liveGrants);
          if (liveOwners.length !== 1 || liveOwners[0] !== actor.userId) {
            throw new BadRequestError(SOLE_OWNER_MESSAGE);
          }
        }
        // Before the grant and the flag: the helper refuses to create the user once a platform lake exists.
        const logError = logger?.error?.bind(logger);
        await getOrCreatePlatformLakesSystemUser({
          db: { users: db.users, dataLakes: { findOne: filter => db.dataLakes.findOne(filter) } },
          logger: logError ? { error: logError } : undefined,
        });
        const hadPrincipalGrant = liveGrants.some(
          g => g.principalType === 'user' && g.role === 'owner' && g.principalId === PLATFORM_LAKES_SYSTEM_USER_ID
        );
        const pending = await db.ownershipOffers.findPendingForLake(lake.id);
        const offerCancelled = pending ? (await db.ownershipOffers.resolve(pending.id, 'cancelled')) !== null : false;

        await db.dataLakeAccessGrants.upsertGrant({
          dataLakeId: lake.id,
          principalType: 'user',
          principalId: PLATFORM_LAKES_SYSTEM_USER_ID,
          role: 'owner',
          grantedByUserId: actor.userId,
          expiresAt: null,
        });
        const demoted = await demotePriorOwnersToCurator(
          actor,
          lake.id,
          priorOwners,
          PLATFORM_LAKES_SYSTEM_USER_ID,
          db
        );
        const budgetMoves = input.budgetUsd !== undefined && input.budgetUsd !== lake.researchBudgetMonthlyUsd;
        if (!livePlatform || budgetMoves) {
          await db.dataLakes.update({
            id: lake.id,
            ownerKind: 'platform',
            ...(input.budgetUsd !== undefined ? { researchBudgetMonthlyUsd: input.budgetUsd } : {}),
          });
        }
        const changed = !hadPrincipalGrant || demoted.length > 0 || !livePlatform || budgetMoves || offerCancelled;
        if (changed) {
          const changes: ILakeConfigFieldChange[] = [
            ...diffLakeConfig(lake, {
              ...lake,
              ownerKind: 'platform',
              ...(input.budgetUsd !== undefined ? { researchBudgetMonthlyUsd: input.budgetUsd } : {}),
            }),
          ];
          const ownership = priorOwners.length > 0 ? ownershipChange(priorOwners, PLATFORM_LAKES_SYSTEM_USER_ID) : null;
          if (ownership) changes.push(ownership);
          // Committed with the flag, so a failure in the steps below cannot lose the row on retry.
          await recordLakeConfigChange(
            { actor, lake, grants: liveGrants, action: 'transfer-to-platform', changes },
            { db, logger }
          );
        }
        return changed;
      });

      const stamped = await db.fabFiles.stampDataLakeTagOnPrefixOnlyMembers(
        lakeMembershipScope(lake),
        DATALAKE_TAG_STRENGTH
      );
      const moved = await rehomeLakeMemoryToPrincipal(lake, rehome, { fenceHeld: true });
      const memoryMoved = moved.eventsMoved + moved.keysMoved + moved.coverageMoved > 0;
      return grantsChanged || stamped > 0 || memoryMoved;
    },
    rehome
  );

  const updated = (await db.dataLakes.findById(lake.id)) ?? lake;
  return { changed: fenced, lake: updated };
}
