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

describe('EmailSendAttemptRepository.hasRealAttempts', () => {
  it('ignores test attempts and other jobs', async () => {
    await attempt(EmailSendStatus.SENT, { isTestEmail: true });
    await attempt(EmailSendStatus.SENT, { jobId: 'job-3' });
    await expect(repo.hasRealAttempts(['job-1', 'job-2'])).resolves.toBe(false);
    await expect(repo.hasRealAttempts([])).resolves.toBe(false);
  });

  it.each([EmailSendStatus.PENDING, EmailSendStatus.FAILED, EmailSendStatus.SENT])(
    'finds a %s real attempt on any of the jobs',
    async status => {
      await attempt(status, { jobId: 'job-2' });
      await expect(repo.hasRealAttempts(['job-1', 'job-2'])).resolves.toBe(true);
    }
  );
});

describe('EmailSendAttemptRepository.getRunHistory', () => {
  it('reports nothing for a job without attempts', async () => {
    await expect(repo.getRunHistory('job-1')).resolves.toEqual({ hasReal: false, hasTest: false });
  });

  it('keeps a test-only run apart from a real one', async () => {
    await attempt(EmailSendStatus.SENT, { isTestEmail: true });
    await expect(repo.getRunHistory('job-1')).resolves.toEqual({ hasReal: false, hasTest: true });
  });

  it.each([EmailSendStatus.PENDING, EmailSendStatus.FAILED, EmailSendStatus.CANCELLED])(
    'counts a real attempt that is only %s',
    async status => {
      await attempt(status);
      await expect(repo.getRunHistory('job-1')).resolves.toEqual({ hasReal: true, hasTest: false });
    }
  );

  it('ignores another job', async () => {
    await attempt(EmailSendStatus.SENT, { jobId: 'job-2' });
    await expect(repo.getRunHistory('job-1')).resolves.toEqual({ hasReal: false, hasTest: false });
  });
});

describe('EmailSendAttemptRepository.firstRealDeliveryAt', () => {
  const day = (n: number) => new Date(Date.UTC(2026, 0, n));

  it('is the earliest real delivery, past earlier attempts that were tests or never left', async () => {
    await attempt(EmailSendStatus.SENT, { isTestEmail: true, createdAt: day(1) });
    await attempt(EmailSendStatus.PENDING, { createdAt: day(2) });
    await attempt(EmailSendStatus.FAILED, { createdAt: day(3) });
    await attempt(EmailSendStatus.CANCELLED, { createdAt: day(4) });
    await attempt(EmailSendStatus.SENT, { jobId: 'job-2', createdAt: day(5) });
    await expect(repo.firstRealDeliveryAt('job-1')).resolves.toBeNull();

    await attempt(EmailSendStatus.BOUNCED, { createdAt: day(8) });
    await attempt(EmailSendStatus.OPENED, { createdAt: day(7) });
    await expect(repo.firstRealDeliveryAt('job-1')).resolves.toEqual(day(7));
  });
});
