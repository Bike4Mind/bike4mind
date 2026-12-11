/**
 * Daily data lake digest: one email per subscribed user listing the files added to their lakes.
 * Schedule: daily 13:00 UTC (infra/cron.ts lakeDigest). Self-host twin: apps/workers/src/selfhost/lakeDigest.ts.
 * The logic is dataLakeService.runLakeDigest; this file wires its ports. Per-user failures are
 * counted, not thrown, so the failure metric (infra/alarms.ts) is the page, not the DLQ.
 */
import { StandardUnit } from '@aws-sdk/client-cloudwatch';
import {
  adminSettingsRepository,
  connectDB,
  dataLakeAccessGrantRepository,
  dataLakeProposalRepository,
  dataLakeRepository,
  dataLakeResearchRunRepository,
  emailPreferencesRepository,
  fabFileRepository,
  lakeConfigChangeEventRepository,
  lakeDigestClaimRepository,
  lakeDigestSubscriptionRepository,
  lakeMembershipChangeEventRepository,
  organizationRepository,
  userRepository,
} from '@bike4mind/database';
import { buildDataLakeAccessContext } from '@bike4mind/common';
import { Logger } from '@bike4mind/observability';
import { dataLakeService } from '@bike4mind/services';
import { signLakeDigestUnsubscribeToken } from '@bike4mind/server-utils/dataLakes/lakeDigestUnsubscribeToken';
import { getUserEntitlements } from '@bike4mind/server-utils/entitlements/index';
import { isFeatureEnabled } from '@bike4mind/server-utils/middlewares/featureFlag';
import { emitMetrics } from '@bike4mind/server-utils/utils/cloudwatch';
import { Config } from '@bike4mind/server-utils/utils/config';
import { queuedMailer } from '@bike4mind/server-utils/utils/mailer/queuedMailer';
import { Resource } from 'sst';

const logger = new Logger({ metadata: { service: 'lakeDigest' } });

const CLOUDWATCH_NAMESPACE = 'Lumina5/LakeDigest';

export type LakeDigestJobResult = dataLakeService.LakeDigestRunSummary | { disabled: true };

export async function runLakeDigestJob(
  options: { emitMetrics?: boolean; stage?: string; now?: () => Date } = {}
): Promise<LakeDigestJobResult> {
  const [lakes, digest] = await Promise.all([
    isFeatureEnabled('EnableDataLakes', { skipCache: true }),
    isFeatureEnabled('EnableLakeDigest', { skipCache: true }),
  ]);
  if (!lakes || !digest) return { disabled: true };
  const appUrl = process.env.APP_URL?.trim();
  if (!appUrl) throw new Error('APP_URL is not set, so digest links cannot be built');

  const summary = await dataLakeService.runLakeDigest({
    db: {
      subscriptions: lakeDigestSubscriptionRepository,
      claims: lakeDigestClaimRepository,
      users: userRepository,
      emailPreferences: emailPreferencesRepository,
      dataLakes: dataLakeRepository,
      dataLakeAccessGrants: dataLakeAccessGrantRepository,
      settings: adminSettingsRepository,
      feed: {
        lakeMembershipChangeEvents: lakeMembershipChangeEventRepository,
        lakeConfigChangeEvents: lakeConfigChangeEventRepository,
        dataLakeResearchRuns: dataLakeResearchRunRepository,
        dataLakeProposals: dataLakeProposalRepository,
        fabFiles: fabFileRepository,
      },
      proposals: dataLakeProposalRepository,
    },
    buildAccessContext: recipient =>
      buildDataLakeAccessContext(
        recipient,
        {
          membershipOrgIds: () => organizationRepository.findMembershipOrgIds(recipient.id),
          entitlementKeys: () =>
            getUserEntitlements({
              id: recipient.id,
              tags: recipient.tags,
              isAdmin: recipient.isAdmin,
              email: recipient.email,
              emailVerified: true,
              lastCreditsPurchasedAt: recipient.lastCreditsPurchasedAt,
              serviceAccountOrganizationId: recipient.serviceAccountOrganizationId,
            }),
          administeredOrgIds: () => organizationRepository.findIdsWithAdminRights(recipient.id),
        },
        { asMember: true }
      ),
    signUnsubscribeToken: (userId, lakeId) => signLakeDigestUnsubscribeToken({ userId, lakeId }),
    mailer: queuedMailer,
    appUrl,
    logger,
    now: options.now,
  });

  if (options.emitMetrics ?? true) {
    const dimensions = { Stage: options.stage ?? Resource.App.stage };
    await emitMetrics(CLOUDWATCH_NAMESPACE, [
      { name: 'Sent', value: summary.sent, dimensions, unit: StandardUnit.Count },
      { name: 'Skipped', value: summary.skipped, dimensions, unit: StandardUnit.Count },
      { name: 'Failed', value: summary.failed, dimensions, unit: StandardUnit.Count },
    ]);
  }
  return summary;
}

export const handler = async () => {
  await connectDB(Config.MONGODB_URI.replace('%STAGE%', Resource.App.stage));
  return runLakeDigestJob();
};
