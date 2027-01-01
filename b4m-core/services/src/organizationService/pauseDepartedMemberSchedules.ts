import type {
  IDataLakeRepository,
  IDataLakeResearchConfigRepository,
  IResearchTaskRepository,
  ISessionAgentConfigRepository,
  IUserRepository,
} from '@bike4mind/common';
import { researchSchedulePausedChange } from '../dataLakeService/diffLakeConfig';
import { recordLakeConfigChange, type LakeConfigAuditAdapters } from '../dataLakeService/recordLakeConfigChange';

/** Required on every departure path, so none can end a membership and leave its schedules running. */
export interface PauseDepartedMemberSchedulesAdapters extends LakeConfigAuditAdapters {
  db: LakeConfigAuditAdapters['db'] & {
    users: Pick<IUserRepository, 'findById'>;
    dataLakes: Pick<IDataLakeRepository, 'findIdsCreatedBy'>;
    dataLakeResearchConfigs: Pick<IDataLakeResearchConfigRepository, 'pauseForDepartedOwner'>;
    deepAgentCharters: { recordDepartedPayer(ownerUserId: string, organizationId: string): Promise<void> };
    researchTasks: Pick<IResearchTaskRepository, 'recordDepartedPayer'>;
    sessionAgentConfigs: Pick<ISessionAgentConfigRepository, 'pauseForDepartedOwner'>;
  };
}

/**
 * Pause the scheduled work a departing member set up with this organization, as payer or working organization:
 * agent messages and data lake research. It never moves to another account. Work stored before accounts were
 * recorded counts when the organization is the member's saved payer, so call this BEFORE that is cleared.
 *
 * Runs that check memberships when they start (resolveScheduledWorkPayer) refuse the same work, so a membership
 * that ends on another path still stops it. Scheduled research tasks and missions have no pause here and rely on
 * that check, so ones with no stored payer get this one.
 *
 * Sequential on purpose: callers run it inside withTransaction.
 */
export async function pauseDepartedMemberSchedules(
  userId: string,
  organizationId: string,
  { db, logger }: PauseDepartedMemberSchedulesAdapters
): Promise<void> {
  const member = await db.users.findById(userId);
  const includeUnstored = !!member?.organizationId && String(member.organizationId) === organizationId;

  await db.sessionAgentConfigs.pauseForDepartedOwner(userId, organizationId, { includeUnstored });
  if (includeUnstored) {
    await db.researchTasks.recordDepartedPayer(userId, organizationId);
    await db.deepAgentCharters.recordDepartedPayer(userId, organizationId);
  }

  const lakes = (await db.dataLakes.findIdsCreatedBy(userId)).filter(lake => lake.ownerKind !== 'platform');
  if (lakes.length === 0) return;
  const paused = await db.dataLakeResearchConfigs.pauseForDepartedOwner({
    organizationId,
    lakeIds: lakes.map(lake => lake.id),
    organizationLakeIds: lakes.filter(lake => lake.organizationId === organizationId).map(lake => lake.id),
    includeUnstored,
  });
  for (const config of paused) {
    const lake = lakes.find(candidate => candidate.id === config.dataLakeId);
    if (!lake) continue;
    await recordLakeConfigChange(
      {
        actor: { userId: '', isAdmin: false, administeredOrgIds: [] },
        manageRung: 'system',
        lake: {
          id: lake.id,
          createdByUserId: userId,
          ownerKind: lake.ownerKind,
          organizationId: lake.organizationId,
        },
        action: 'update-research-config',
        target: { kind: 'researchConfig', id: config.id },
        changes: [researchSchedulePausedChange(config.name, true)],
      },
      { db, logger }
    );
  }
}
