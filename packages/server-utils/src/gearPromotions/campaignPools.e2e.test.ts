import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MongoMemoryServer } from 'mongodb-memory-server';
import { EmailCategory, EmailJobStatus, EmailSendStatus } from '@bike4mind/common';
import { mongoose } from '@bike4mind/database';
import { EmailJob, emailJobRepository } from '@bike4mind/database/models/infra/email/EmailJobModel';
import {
  EmailSendAttempt,
  emailSendAttemptRepository,
} from '@bike4mind/database/models/infra/email/EmailSendAttemptModel';
import { GearPromotion, type GearPromotionStatus } from '@bike4mind/database/models/content/GearPromotionModel';
import { MONGO_TEST_TIMEOUT_MS, createMongoServer } from '../../../../packages/database/src/__test__/createMongoServer';
import { reconcileEmailJob } from '../email/reconcileEmailJob';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });
vi.mock('../email/emailRecipients', async importOriginal => ({
  ...(await importOriginal<typeof import('../email/emailRecipients')>()),
  configuredInternalStaffDomains: () => ['staff.example'],
}));
vi.mock('../email/campaignSlackSummary', () => ({ postCampaignRunSummary: vi.fn() }));

// Same as EMAILS_PER_BATCH in apps/workers/src/queueHandlers/emailJobOrchestrator.ts.
const EMAILS_PER_BATCH = 25;
const BONUS = 500;
const AUDIENCE = 60;

let mongoServer: MongoMemoryServer;

beforeAll(async () => {
  mongoServer = await createMongoServer();
  await mongoose.connect(mongoServer.getUri());
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer.stop();
});

beforeEach(async () => {
  await Promise.all([EmailJob.deleteMany({}), EmailSendAttempt.deleteMany({}), GearPromotion.deleteMany({})]);
});

const userIds = Array.from({ length: AUDIENCE }, () => new mongoose.Types.ObjectId().toHexString());
/** The first STAFF of userIds are sent to a staff address. */
const STAFF = 4;
const emailOf = (userId: string) => `${userId}@${userIds.indexOf(userId) < STAFF ? 'staff.example' : 'example.org'}`;

async function createJob(): Promise<string> {
  const job = await EmailJob.create({
    name: 'Newsletter',
    templateId: 'tpl-1',
    category: EmailCategory.NEWSLETTER,
    recipientFilter: { segment: 'logged_in_users' },
    createdBy: 'admin-1',
  });
  return String(job._id);
}

async function createBonus(jobId: string, pool: Record<string, unknown>, status: GearPromotionStatus = 'active') {
  const bonus = await GearPromotion.create({
    key: `voice-${jobId.slice(-6)}`,
    campaignRef: { channel: 'email', id: jobId },
    trigger: { kind: 'action', action: 'b4m.voice.call_completed', params: {} },
    reward: { kind: 'credits', amount: BONUS },
    pool,
    startsAt: new Date(Date.now() - 60_000),
    endsAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    status,
  });
  return String(bonus._id);
}

const poolOf = async (id: string) => (await GearPromotion.findById(id).lean())!.pool;

/**
 * One send run as the pipeline writes it: the send route claims the job (lastSentAt), the orchestrator
 * creates every attempt PENDING before fanning out batches of 25, and each batch marks its attempts
 * QUEUED then reconciles the job (emailBatch.ts). Returns whether the job was completed after each batch.
 */
async function sendRun(jobId: string, recipients: string[], options: { test: boolean }): Promise<boolean[]> {
  await emailJobRepository.claimForSending(jobId, { lastSentAt: new Date(), lastSentBy: 'admin-1' });
  await EmailJob.updateOne({ _id: jobId }, { $set: { status: EmailJobStatus.PROCESSING } });
  const attemptIds: string[] = [];
  for (const recipientId of recipients) {
    const attempt = await emailSendAttemptRepository.create({
      jobId,
      recipientId,
      recipientType: 'user',
      recipientEmail: emailOf(recipientId),
      status: EmailSendStatus.PENDING,
      trackingToken: `tok-${new mongoose.Types.ObjectId().toHexString()}`,
      retryCount: 0,
      isTestEmail: options.test,
    });
    attemptIds.push(attempt.id);
  }
  const completedAfterBatch: boolean[] = [];
  for (let start = 0; start < attemptIds.length; start += EMAILS_PER_BATCH) {
    for (const attemptId of attemptIds.slice(start, start + EMAILS_PER_BATCH)) {
      await emailSendAttemptRepository.markQueued(attemptId, { sentAt: new Date(), retryCount: 0 });
      // The email-send worker's outcome, carrying the provider id SES feedback later matches on.
      await emailSendAttemptRepository.recordDeliveryOutcome(attemptId, {
        ok: true,
        at: new Date(),
        messageId: `ses-${attemptId}`,
      });
    }
    await reconcileEmailJob(jobId);
    const job = await EmailJob.findById(jobId).lean();
    completedAfterBatch.push(job!.status === EmailJobStatus.COMPLETED);
  }
  return completedAfterBatch;
}

describe('campaign bonus caps across a send', () => {
  it('a test run does not re-cap a running bonus, and a multi-batch run re-caps it only once it completes', async () => {
    const jobId = await createJob();
    const confirmed = AUDIENCE * BONUS;
    const bonusId = await createBonus(jobId, {
      recipients: AUDIENCE,
      maxCredits: confirmed,
      confirmedMaxCredits: confirmed,
    });

    // A test send claims and completes the same job; it reaches no one who can claim.
    expect(await sendRun(jobId, [userIds[0]], { test: true })).toEqual([true]);
    expect((await emailSendAttemptRepository.countDeliveredUsers(jobId, [])).recipients).toBe(0);
    expect((await poolOf(bonusId)).maxCredits).toBe(confirmed);

    // Every attempt exists (PENDING) before the first batch runs, so no batch but the last completes the run.
    expect(await sendRun(jobId, userIds, { test: false })).toEqual([false, false, true]);
    expect((await emailSendAttemptRepository.countDeliveredUsers(jobId, [])).recipients).toBe(AUDIENCE);
    expect(await poolOf(bonusId)).toMatchObject({
      recipients: AUDIENCE,
      recipientsStaff: STAFF,
      maxCredits: confirmed,
    });
  });

  it('counts a complaint as reached and a bounce as not, and a late outcome does not re-cap', async () => {
    const jobId = await createJob();
    const bonusId = await createBonus(jobId, {
      recipients: AUDIENCE,
      maxCredits: AUDIENCE * BONUS,
      confirmedMaxCredits: AUDIENCE * BONUS,
    });
    await sendRun(jobId, userIds, { test: false });
    const [bounced, complained] = await EmailSendAttempt.find({ jobId }).limit(2).lean();
    const at = new Date();
    await emailSendAttemptRepository.recordFeedback(
      bounced.providerMessageId!,
      { kind: 'bounce', type: 'Permanent', subType: 'General', feedbackId: 'fb-b', at },
      EmailSendStatus.BOUNCED
    );
    await emailSendAttemptRepository.recordFeedback(
      complained.providerMessageId!,
      { kind: 'complaint', type: 'abuse', feedbackId: 'fb-c', at },
      EmailSendStatus.COMPLAINED
    );
    await reconcileEmailJob(jobId); // as sesFeedback.ts does

    expect((await emailSendAttemptRepository.countDeliveredUsers(jobId, [])).recipients).toBe(AUDIENCE - 1);
    // The run was already complete, so the feedback's recount leaves the bonus as the completion set it.
    expect((await poolOf(bonusId)).maxCredits).toBe(AUDIENCE * BONUS);
  });

  it('restores a running cap an earlier recount lowered, up to the confirmed cap', async () => {
    const jobId = await createJob();
    const bonusId = await createBonus(jobId, { recipients: 1, maxCredits: BONUS, confirmedMaxCredits: 100 * BONUS });
    await sendRun(jobId, userIds, { test: false });
    expect(await poolOf(bonusId)).toMatchObject({ recipients: AUDIENCE, maxCredits: AUDIENCE * BONUS });
  });

  it('never raises a running cap above the confirmed cap', async () => {
    const jobId = await createJob();
    const confirmed = 40 * BONUS;
    const bonusId = await createBonus(jobId, { recipients: 40, maxCredits: confirmed, confirmedMaxCredits: confirmed });
    await sendRun(jobId, userIds, { test: false });
    expect((await poolOf(bonusId)).maxCredits).toBe(confirmed);
  });

  it('keeps a bonus activated before the confirmed cap existed lower-only', async () => {
    const jobId = await createJob();
    const bonusId = await createBonus(jobId, { recipients: 1, maxCredits: BONUS });
    await sendRun(jobId, userIds, { test: false });
    expect((await poolOf(bonusId)).maxCredits).toBe(BONUS);
  });

  it('never re-caps below what a running bonus has granted', async () => {
    const jobId = await createJob();
    const bonusId = await createBonus(jobId, {
      recipients: 100,
      maxCredits: 100 * BONUS,
      confirmedMaxCredits: 100 * BONUS,
    });
    await GearPromotion.updateOne({ _id: bonusId }, { $set: { 'granted.credits': 70 * BONUS, 'granted.claims': 70 } });
    await sendRun(jobId, userIds, { test: false });
    expect((await poolOf(bonusId)).maxCredits).toBe(70 * BONUS);
  });

  it('lets a draft take the delivered count', async () => {
    const jobId = await createJob();
    const bonusId = await createBonus(jobId, { recipients: 100, maxCredits: 100 * BONUS }, 'draft');
    await sendRun(jobId, [userIds[0]], { test: true });
    expect((await poolOf(bonusId)).maxCredits).toBe(100 * BONUS);
    await sendRun(jobId, userIds, { test: false });
    expect((await poolOf(bonusId)).maxCredits).toBe(AUDIENCE * BONUS);
  });
});
