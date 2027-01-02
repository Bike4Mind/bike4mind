import {
  scheduledWorkOrgIds,
  scheduledWorkOwnerLeft,
  type IOrganizationRepository,
  type IUserRepository,
  type ScheduledWorkAccounts,
} from '@bike4mind/common';
import { BadRequestError, ForbiddenError } from '@bike4mind/utils';
import { isPlatformLake } from '../dataLakeService/assertLakeAccess';
import type { LakeConfigAuditLakeRef } from '../dataLakeService/recordLakeConfigChange';

export interface ResearchAccountsAdapters {
  db: {
    users: Pick<IUserRepository, 'findById'>;
    organizations: Pick<IOrganizationRepository, 'findMembershipOrgIds'>;
  };
}

export const RESEARCH_SCHEDULE_OWNER_LEFT_MESSAGE =
  "This schedule cannot run: the data lake's owner is not a member of the organization it is set up with.";

/**
 * The accounts a config is stored with. Scheduled runs are billed to the lake's owner, so only the owner's
 * own save picks an account; another manager's save keeps the stored ones, or records the owner's saved payer
 * when none are. A platform lake is paid by the platform and stores none.
 *
 * `mustRun` refuses accounts the owner can no longer use, for a save that leaves the schedule running.
 */
export async function resolveResearchAccounts(
  {
    lake,
    actorUserId,
    payerOrganizationId,
    stored,
    mustRun,
  }: {
    lake: LakeConfigAuditLakeRef;
    actorUserId: string;
    /** What the saving request pays with; null = the caller's own credits. */
    payerOrganizationId: string | null;
    stored?: ScheduledWorkAccounts;
    mustRun: boolean;
  },
  { db }: ResearchAccountsAdapters
): Promise<ScheduledWorkAccounts> {
  if (isPlatformLake(lake)) return {};
  const owner = await db.users.findById(lake.createdByUserId);
  if (!owner) return {};
  const orgIds = scheduledWorkOrgIds(owner, await db.organizations.findMembershipOrgIds(owner.id));
  const ownerSaves = actorUserId === owner.id;
  if (ownerSaves && scheduledWorkOwnerLeft({ payerOrganizationId }, orgIds)) {
    throw new ForbiddenError('Scheduled work can only use an organization you belong to');
  }

  const accounts = ((): ScheduledWorkAccounts => {
    if (!ownerSaves && stored?.payerOrganizationId !== undefined) {
      return {
        payerOrganizationId: stored.payerOrganizationId,
        workingOrganizationId: stored.workingOrganizationId ?? null,
      };
    }
    const saved = owner.organizationId ? String(owner.organizationId) : null;
    const lakeOrgId = lake.organizationId ? String(lake.organizationId) : null;
    // An owner outside the lake's organization has left it, unless they are a platform admin (who may create lakes
    // for any organization) or are saving the schedule themselves, on an account they chose.
    const worksInLakeOrg = !!lakeOrgId && (orgIds.includes(lakeOrgId) || (!ownerSaves && !owner.isAdmin));
    return {
      payerOrganizationId: ownerSaves ? payerOrganizationId : saved && orgIds.includes(saved) ? saved : null,
      workingOrganizationId: worksInLakeOrg ? lakeOrgId : null,
    };
  })();

  if (mustRun && scheduledWorkOwnerLeft(accounts, orgIds)) {
    throw new BadRequestError(RESEARCH_SCHEDULE_OWNER_LEFT_MESSAGE);
  }
  return accounts;
}
