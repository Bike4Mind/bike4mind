import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import mongoose from 'mongoose';
import { EmailSendStatus, type EmailSendFeedback } from '@bike4mind/common';
import { createMongoServer } from '../../../__test__/createMongoServer';
import { EmailSendAttempt, emailSendAttemptRepository as repo } from './EmailSendAttemptModel';

let server: Awaited<ReturnType<typeof createMongoServer>>;

beforeAll(async () => {
  server = await createMongoServer();
  await mongoose.connect(server.getUri());
}, 60000);

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
}, 60000);

afterEach(async () => {
  await EmailSendAttempt.deleteMany({});
});

let seq = 0;
async function attemptIn(status: EmailSendStatus, extra: Record<string, unknown> = {}) {
  seq++;
  const doc = await EmailSendAttempt.create({
    jobId: 'job-1',
    recipientId: `r-${seq}`,
    recipientType: 'direct',
    recipientEmail: `r${seq}@example.org`,
    trackingToken: `tok-${seq}`,
    status,
    ...extra,
  });
  return doc._id.toString();
}

const at = new Date('2026-01-02T00:00:00Z');
const permanent: EmailSendFeedback = { kind: 'bounce', type: 'Permanent', subType: 'General', feedbackId: 'fb-1', at };
const transient: EmailSendFeedback = {
  kind: 'bounce',
  type: 'Transient',
  subType: 'MailboxFull',
  feedbackId: 'fb-t',
  at,
};
const complaint: EmailSendFeedback = { kind: 'complaint', type: 'abuse', feedbackId: 'fb-c', at };

describe('EmailSendAttemptRepository SES feedback', () => {
  it('stores the provider message id with a successful outcome', async () => {
    const id = await attemptIn(EmailSendStatus.QUEUED);
    await repo.recordDeliveryOutcome(id, { ok: true, at, messageId: 'ses-1' });
    expect((await EmailSendAttempt.findById(id).lean())?.providerMessageId).toBe('ses-1');
  });

  it('marks a permanent bounce BOUNCED once; a redelivery writes nothing but still names the job', async () => {
    const id = await attemptIn(EmailSendStatus.SENT, { providerMessageId: 'ses-1' });
    await expect(repo.recordFeedback('ses-1', permanent, EmailSendStatus.BOUNCED)).resolves.toEqual({
      jobId: 'job-1',
      applied: true,
    });
    // The redelivery still names the job, so the caller can redo a recount that failed the first time.
    await expect(repo.recordFeedback('ses-1', permanent, EmailSendStatus.BOUNCED)).resolves.toEqual({
      jobId: 'job-1',
      applied: false,
    });
    expect(await EmailSendAttempt.findById(id).lean()).toMatchObject({
      status: EmailSendStatus.BOUNCED,
      feedback: { kind: 'bounce', type: 'Permanent', feedbackId: 'fb-1' },
    });
  });

  it('marks a complaint COMPLAINED, also after the reader opened the mail', async () => {
    const id = await attemptIn(EmailSendStatus.OPENED, { providerMessageId: 'ses-2' });
    await expect(repo.recordFeedback('ses-2', complaint, EmailSendStatus.COMPLAINED)).resolves.toEqual({
      jobId: 'job-1',
      applied: true,
    });
    expect((await EmailSendAttempt.findById(id).lean())?.status).toBe(EmailSendStatus.COMPLAINED);
  });

  it('records a transient bounce without changing the status', async () => {
    const id = await attemptIn(EmailSendStatus.SENT, { providerMessageId: 'ses-3' });
    await repo.recordFeedback('ses-3', transient);
    expect(await EmailSendAttempt.findById(id).lean()).toMatchObject({
      status: EmailSendStatus.SENT,
      feedback: { type: 'Transient', feedbackId: 'fb-t' },
    });
  });

  it('returns null for an unknown message id', async () => {
    await attemptIn(EmailSendStatus.SENT, { providerMessageId: 'ses-4' });
    await expect(repo.recordFeedback('ses-unknown', permanent, EmailSendStatus.BOUNCED)).resolves.toBeNull();
  });

  it('never lets a later open or click overwrite the feedback status', async () => {
    const id = await attemptIn(EmailSendStatus.COMPLAINED, { trackingToken: 'tok-guard' });
    await repo.markOpened('tok-guard');
    await repo.recordClick('tok-guard', 'https://example.org/a');
    const doc = await EmailSendAttempt.findById(id).lean();
    expect(doc?.status).toBe(EmailSendStatus.COMPLAINED);
    expect(doc?.openedAt).toBeInstanceOf(Date);
    expect(doc?.clickedLinks).toEqual(['https://example.org/a']);
  });

  it('still moves an ordinary attempt to OPENED then CLICKED, deduplicating links', async () => {
    const id = await attemptIn(EmailSendStatus.SENT, { trackingToken: 'tok-plain' });
    await repo.markOpened('tok-plain');
    expect((await EmailSendAttempt.findById(id).lean())?.status).toBe(EmailSendStatus.OPENED);
    await repo.recordClick('tok-plain', 'https://example.org/a');
    await repo.recordClick('tok-plain', 'https://example.org/a');
    const doc = await EmailSendAttempt.findById(id).lean();
    expect(doc?.status).toBe(EmailSendStatus.CLICKED);
    expect(doc?.clickedLinks).toEqual(['https://example.org/a']);
  });

  it('counts bounced within failed and complained within sent in the job summary', async () => {
    await attemptIn(EmailSendStatus.SENT);
    await attemptIn(EmailSendStatus.BOUNCED);
    await attemptIn(EmailSendStatus.COMPLAINED);
    await attemptIn(EmailSendStatus.FAILED);
    const summary = await repo.getJobSummary('job-1');
    expect(summary).toMatchObject({ total: 4, sent: 2, failed: 2, bounced: 1, complained: 1 });
  });
});
