import { MAX_RETENTION_DAYS, retentionKinds } from '@bike4mind/common';
import { connectDB, Organization } from '@bike4mind/database';
import { Config } from '@bike4mind/server-utils/utils/config';
import { Resource } from 'sst';
import { retryGeneratedFileCleanup } from '@bike4mind/server-utils/utils/generatedFileCleanup';
import { cleanupOrganizationRetention, RetentionPolicyChangedError } from '@workers/organizations/retentionCleanup';
import { Logger } from '@bike4mind/observability';
import { cleanupLiveDocuments } from '@bike4mind/server-utils/liveDocuments/cleanup';
import { cleanupOrgArtifacts } from '@bike4mind/server-utils/orgArtifacts/cleanup';
import { cleanupExpiredTemporarySessions } from '@workers/cron/temporarySessionCleanup';

export const organizationRetentionFilter = {
  personal: false,
  retentionVersion: { $gt: 0 },
  $or: retentionKinds.map(kind => ({ [`retentionPolicy.${kind}`]: { $gte: 1, $lte: MAX_RETENTION_DAYS } })),
};

export async function handler() {
  await connectDB(Config.MONGODB_URI.replace('%STAGE%', Resource.App.stage));
  return runOrganizationRetention();
}

export async function runOrganizationRetention() {
  const startedAt = Date.now();
  const deadline = startedAt + 120_000;
  // The function is stopped at 180 seconds. The steps' own limits add up to this, so each one gets its turn.
  const stepsDeadline = startedAt + 165_000;
  const stepDeadline = (limitMs: number) => Math.min(stepsDeadline, Date.now() + limitMs);
  let failures = 0;
  let fileCleanupFailed = false;
  try {
    await retryGeneratedFileCleanup({ deadline: stepDeadline(90_000) });
  } catch (error) {
    Logger.globalInstance.error('Generated Files retention cleanup batch failed', { error });
    fileCleanupFailed = true;
  }
  let temporarySessionFailures = 0;
  try {
    ({ failed: temporarySessionFailures } = await cleanupExpiredTemporarySessions({
      deadline: stepDeadline(45_000),
    }));
  } catch (error) {
    Logger.globalInstance.error('Temporary session cleanup batch failed', { error });
    temporarySessionFailures = 1;
  }
  let orgArtifactFailures = 0;
  try {
    ({ failed: orgArtifactFailures } = await cleanupOrgArtifacts({ deadline: stepDeadline(20_000) }));
  } catch (error) {
    Logger.globalInstance.error('Organization artifact cleanup batch failed', { error });
    orgArtifactFailures = 1;
  }
  let liveDocumentFailures = 0;
  try {
    ({ failed: liveDocumentFailures } = await cleanupLiveDocuments({ deadline: stepDeadline(10_000) }));
  } catch (error) {
    Logger.globalInstance.error('Live document cleanup batch failed', { error });
    liveDocumentFailures = 1;
  }
  const organizations = await Organization.find(organizationRetentionFilter)
    .sort({ retentionLastSweptAt: 1, _id: 1 })
    .limit(20)
    .maxTimeMS(5000);
  for (const org of organizations) {
    if (Date.now() >= deadline) break;
    try {
      await cleanupOrganizationRetention(org.id, { deadline });
    } catch (error) {
      if (error instanceof RetentionPolicyChangedError) {
        Logger.globalInstance.info('Organization retention stopped after a policy change', { organizationId: org.id });
      } else {
        Logger.globalInstance.error('Organization retention sweep failed', { organizationId: org.id, error });
        failures++;
      }
    } finally {
      await Organization.updateOne({ _id: org._id }, { $set: { retentionLastSweptAt: new Date() } });
    }
  }
  if (failures || fileCleanupFailed || temporarySessionFailures || orgArtifactFailures || liveDocumentFailures)
    throw new Error(
      `Organization retention failed for ${failures} organization(s), ${fileCleanupFailed ? 1 : 0} generated Files cleanup batch(es), ${temporarySessionFailures} temporary session(s), ${orgArtifactFailures} organization artifact(s) and ${liveDocumentFailures} live document(s)`
    );
}
