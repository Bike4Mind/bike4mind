import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import mongoose from 'mongoose';
import { EmailSendStatus } from '@bike4mind/common';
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
async function attempt(status: EmailSendStatus, extra: Record<string, unknown> = {}) {
  seq++;
  await EmailSendAttempt.create({
    jobId: 'job-1',
    recipientId: `r-${seq}`,
    recipientType: 'direct',
    recipientEmail: `r${seq}@example.org`,
    trackingToken: `delivered-tok-${seq}`,
    status,
    ...extra,
  });
}

describe('EmailSendAttemptRepository.hasDeliveredToRealRecipients', () => {
  it.each([EmailSendStatus.QUEUED, EmailSendStatus.SENT, EmailSendStatus.OPENED, EmailSendStatus.BOUNCED])(
    'is true once a real email is %s',
    async status => {
      await attempt(status);
      await expect(repo.hasDeliveredToRealRecipients('job-1')).resolves.toBe(true);
    }
  );

  it('is false when only test emails went out', async () => {
    await attempt(EmailSendStatus.SENT, { isTestEmail: true });
    await expect(repo.hasDeliveredToRealRecipients('job-1')).resolves.toBe(false);
  });

  it('is false when every real email failed, was cancelled or never left', async () => {
    await attempt(EmailSendStatus.FAILED);
    await attempt(EmailSendStatus.CANCELLED);
    await attempt(EmailSendStatus.PENDING);
    await expect(repo.hasDeliveredToRealRecipients('job-1')).resolves.toBe(false);
  });

  it('looks only at the given job', async () => {
    await attempt(EmailSendStatus.SENT, { jobId: 'job-2' });
    await expect(repo.hasDeliveredToRealRecipients('job-1')).resolves.toBe(false);
  });
});

describe('EmailSendAttemptRepository.hasDeliveredToPublicRecipients', () => {
  it('is true once a real email outside staff left for the transport', async () => {
    await attempt(EmailSendStatus.SENT, { isStaffOnly: false });
    await expect(repo.hasDeliveredToPublicRecipients('job-1')).resolves.toBe(true);
  });

  it('ignores staff-only deliveries after a real run that delivered nothing', async () => {
    await attempt(EmailSendStatus.FAILED);
    await attempt(EmailSendStatus.SENT, { isStaffOnly: true });
    await expect(repo.hasDeliveredToPublicRecipients('job-1')).resolves.toBe(false);
    await expect(repo.hasDeliveredToRealRecipients('job-1')).resolves.toBe(true);
  });

  it('ignores test emails', async () => {
    await attempt(EmailSendStatus.SENT, { isTestEmail: true });
    await expect(repo.hasDeliveredToPublicRecipients('job-1')).resolves.toBe(false);
  });

  it('counts an attempt stored before the staff marker existed as non-staff', async () => {
    await EmailSendAttempt.collection.insertOne({
      jobId: 'job-1',
      recipientId: 'r-legacy',
      recipientType: 'direct',
      recipientEmail: 'legacy@example.org',
      trackingToken: 'delivered-tok-legacy',
      status: EmailSendStatus.SENT,
      isTestEmail: false,
    });
    await expect(repo.hasDeliveredToPublicRecipients('job-1')).resolves.toBe(true);
  });
});
