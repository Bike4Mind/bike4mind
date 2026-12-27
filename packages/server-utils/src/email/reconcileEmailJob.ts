import { emailJobRepository, emailSendAttemptRepository } from '@bike4mind/database';
import { EmailJobOverallStatus, EmailJobStatus, EmailSendStatus } from '@bike4mind/common';
import { Logger } from '@bike4mind/observability';
import { recomputeCampaignPoolsSafely } from '../gearPromotions/campaignPools';
import { postCampaignRunSummary } from './campaignSlackSummary';

// Must stay in sync with getJobSummary in packages/database/src/models/infra/email/EmailSendAttemptModel.ts.
const SENT_STATUSES = [
  EmailSendStatus.QUEUED,
  EmailSendStatus.SENT,
  EmailSendStatus.DELIVERED,
  EmailSendStatus.OPENED,
  EmailSendStatus.CLICKED,
  // A complaint is about mail that arrived.
  EmailSendStatus.COMPLAINED,
];
const FAILED_STATUSES = [EmailSendStatus.FAILED, EmailSendStatus.BOUNCED];
const IN_FLIGHT_STATUSES = [EmailSendStatus.PENDING, EmailSendStatus.PROCESSING];

// Each lost race means another recount wrote meanwhile; this only bounds a pathological storm.
const MAX_ATTEMPTS = 10;

interface Recount {
  inFlight: number;
  currentRunAttempts: number;
  sentCount: number;
  failedCount: number;
  cancelledCount: number;
}

// Only claimed attempts can affect run completion. Older and scheduled tests still own a claim.
async function recount(jobId: string, runStartedAt: Date | undefined, claimed: boolean): Promise<Recount> {
  const real = { jobId, isTestEmail: { $ne: true } };
  const run = claimed ? { jobId, testRequestedAt: null } : real;
  const [inFlight, currentRunAttempts, sentCount, failedCount, cancelledCount] = await Promise.all([
    emailSendAttemptRepository.count({ ...run, status: { $in: IN_FLIGHT_STATUSES } }),
    emailSendAttemptRepository.count(runStartedAt ? { ...run, createdAt: { $gte: runStartedAt } } : run),
    emailSendAttemptRepository.count({ ...real, status: { $in: SENT_STATUSES } }),
    emailSendAttemptRepository.count({ ...real, status: { $in: FAILED_STATUSES } }),
    emailSendAttemptRepository.count({ ...real, status: EmailSendStatus.CANCELLED }),
  ]);
  return { inFlight, currentRunAttempts, sentCount, failedCount, cancelledCount };
}

async function countRun(jobId: string, runStartedAt: Date | undefined, isTestRun: boolean) {
  const run = {
    jobId,
    testRequestedAt: null,
    isTestEmail: isTestRun ? true : { $ne: true },
    ...(runStartedAt && { createdAt: { $gte: runStartedAt } }),
  };
  const [sentCount, failedCount, cancelledCount] = await Promise.all([
    emailSendAttemptRepository.count({ ...run, status: { $in: SENT_STATUSES } }),
    emailSendAttemptRepository.count({ ...run, status: { $in: FAILED_STATUSES } }),
    emailSendAttemptRepository.count({ ...run, status: EmailSendStatus.CANCELLED }),
  ]);
  return { sentCount, failedCount, cancelledCount };
}

/**
 * Recounts a job's sent/failed/cancelled totals from its attempts and, once none is in flight,
 * completes it. A recount rather than an increment, so the email-send worker's outcome landing
 * after the batch finished still converges to the right counts and overallStatus. Every write is
 * conditioned on the job version read before the recount, so a recount that read older attempts
 * than a concurrent one cannot overwrite it; the loser reads again. Completion never overrides a
 * cancel, and never closes a newer send claimed (lastSentAt) before its attempts exist. The write that
 * completes a run posts its one email-audit Slack summary (campaignSlackSummary.ts).
 */
export async function reconcileEmailJob(jobId: string): Promise<void> {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const job = await emailJobRepository.findById(jobId);
    if (!job) return;
    const version = (job as { __v?: number }).__v;
    const claimed =
      job.overallStatus === EmailJobOverallStatus.SENDING ||
      job.status === EmailJobStatus.QUEUED ||
      job.status === EmailJobStatus.PROCESSING;
    // /start and the scheduler stamp startedAt without setting lastSentAt.
    const runStartedAt =
      job.startedAt && (!job.lastSentAt || job.startedAt > job.lastSentAt) ? job.startedAt : job.lastSentAt;
    const current = await recount(jobId, runStartedAt, claimed);
    const { sentCount, failedCount, cancelledCount } = current;
    const counts = { sentCount, failedCount, cancelledCount };
    const countsUnchanged =
      job.sentCount === sentCount && job.failedCount === failedCount && job.cancelledCount === cancelledCount;

    const canComplete = claimed || job.status === EmailJobStatus.COMPLETED || job.status === EmailJobStatus.FAILED;
    if (
      canComplete &&
      current.inFlight === 0 &&
      current.currentRunAttempts > 0 &&
      job.status !== EmailJobStatus.CANCELLED
    ) {
      const legacyTestRun =
        claimed &&
        !(await emailSendAttemptRepository.count({
          jobId,
          isTestEmail: { $ne: true },
          ...(runStartedAt && { createdAt: { $gte: runStartedAt } }),
        }));
      const outcome = legacyTestRun ? await countRun(jobId, runStartedAt, true) : counts;
      let overallStatus: EmailJobOverallStatus;
      if (outcome.failedCount === 0 && outcome.cancelledCount === 0) overallStatus = EmailJobOverallStatus.COMPLETE;
      else if (outcome.sentCount === 0) overallStatus = EmailJobOverallStatus.FAILED;
      else overallStatus = EmailJobOverallStatus.PARTIAL;

      if (
        !claimed &&
        job.status === EmailJobStatus.COMPLETED &&
        job.overallStatus === overallStatus &&
        countsUnchanged
      ) {
        return;
      }

      // A rerun moves status off COMPLETED (orchestrator), so a fresh stamp marks each run's end.
      const completedAt = job.status === EmailJobStatus.COMPLETED && job.completedAt ? job.completedAt : new Date();
      const completed = await emailJobRepository.completeRun(jobId, job.lastSentAt, version, {
        ...counts,
        overallStatus,
        completedAt,
      });
      if (completed) {
        // Later recounts (late delivery outcomes, check-status) complete the run again; only the
        // write that moved it to COMPLETED posts, so a run gets exactly one Slack summary.
        if (job.status !== EmailJobStatus.COMPLETED) {
          // The summary is best-effort: a failed run count falls back to the lifetime counts.
          const runCounts =
            !legacyTestRun && runStartedAt ? await countRun(jobId, runStartedAt, false).catch(() => counts) : outcome;
          await postCampaignRunSummary({ ...job, lastSentAt: runStartedAt }, { ...runCounts, overallStatus });
          // The campaign's bonuses are capped on its audience estimate until now; re-cap them on who it reached.
          await recomputeCampaignPoolsSafely({ channel: 'email', id: jobId });
        }
        return;
      }
    }
    if (countsUnchanged) return;
    // Also reached when completion was refused by a cancel or a newer claim: the counts still land.
    if (await emailJobRepository.updateCounts(jobId, version, counts)) return;
  }
  Logger.warn(`Email job ${jobId} recount lost ${MAX_ATTEMPTS} write races; the next recount corrects it`);
}
