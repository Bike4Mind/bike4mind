import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  count: vi.fn(),
  findTemplate: vi.fn(),
  resolveSendingPolicy: vi.fn(),
  post: vi.fn(),
}));
vi.mock('@bike4mind/database/models/infra/email/EmailSendAttemptModel', () => ({
  emailSendAttemptRepository: { count: mocks.count },
}));
vi.mock('@bike4mind/database/models/infra/email/EmailTemplateModel', () => ({
  emailTemplateRepository: { findById: mocks.findTemplate },
}));
vi.mock('../integrations/slack/slack', () => ({ postToEmailAuditChannel: mocks.post }));
vi.mock('../utils/config', () => ({ Config: {} }));
vi.mock('@bike4mind/database', () => ({ adminSettingsRepository: { findOne: vi.fn() } }));
vi.mock('../utils/mailer/sender', async importOriginal => ({
  ...(await importOriginal<typeof import('../utils/mailer/sender')>()),
  resolveSendingPolicy: mocks.resolveSendingPolicy,
}));

import { buildSendingPolicy } from '../utils/mailer/sender';
import { buildCampaignSummaryMessage, postCampaignRunSummary } from './campaignSlackSummary';

const job = { id: 'job-1', name: 'Weekly <news>', category: 'newsletter', templateId: 't-1', lastSentAt: new Date() };
const outcome = { overallStatus: 'complete', sentCount: 840, failedCount: 2, cancelledCount: 0 };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.count.mockResolvedValue(0);
  mocks.findTemplate.mockResolvedValue({ fromAddress: 'news@example.com' });
  mocks.resolveSendingPolicy.mockResolvedValue(buildSendingPolicy('app@example.com'));
});

describe('buildCampaignSummaryMessage', () => {
  it('carries the name, category, sender, status and counts, escaped for Slack', () => {
    const message = buildCampaignSummaryMessage({
      ...outcome,
      name: 'A & <B>',
      category: 'newsletter',
      sender: 'news@example.com',
      isTest: false,
    });
    expect(message).toContain('A &amp; &lt;B&gt;');
    expect(message).toContain('newsletter');
    expect(message).toContain('news@example.com');
    expect(message).toContain('*Sent:* 840 | *Failed:* 2 | *Cancelled:* 0');
    expect(message).not.toContain('[TEST]');
  });

  it('marks a test run', () => {
    expect(buildCampaignSummaryMessage({ ...outcome, name: 'N', category: 'c', sender: 's', isTest: true })).toContain(
      '[TEST] N'
    );
  });
});

describe('postCampaignRunSummary', () => {
  it('posts one message with the campaign sender and no recipient address', async () => {
    await postCampaignRunSummary(job, outcome);
    expect(mocks.post).toHaveBeenCalledTimes(1);
    const [text] = mocks.post.mock.calls[0];
    expect(text).toContain('news@example.com');
    expect(text).toContain('*Sent:* 840');
  });

  it('falls back to the global sender when the template sets none', async () => {
    mocks.findTemplate.mockResolvedValue({});
    await postCampaignRunSummary(job, outcome);
    expect(mocks.post.mock.calls[0][0]).toContain('app@example.com');
  });

  it('names the global sender when the template sender is off the allowed list', async () => {
    mocks.findTemplate.mockResolvedValue({ fromAddress: 'news@example.org' });
    await postCampaignRunSummary(job, outcome);
    const [text] = mocks.post.mock.calls[0];
    expect(text).toContain('app@example.com');
    expect(text).not.toContain('news@example.org');
  });

  it('flags the run as a test when its attempts are test sends', async () => {
    mocks.count.mockResolvedValue(1);
    await postCampaignRunSummary(job, outcome);
    expect(mocks.count).toHaveBeenCalledWith(expect.objectContaining({ jobId: 'job-1', isTestEmail: true }));
    expect(mocks.post.mock.calls[0][0]).toContain('[TEST]');
  });

  it('never throws when a lookup fails', async () => {
    mocks.findTemplate.mockRejectedValue(new Error('db down'));
    await expect(postCampaignRunSummary(job, outcome)).resolves.toBeUndefined();
    expect(mocks.post).not.toHaveBeenCalled();
  });
});
