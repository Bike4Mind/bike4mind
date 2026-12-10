import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  assignFeedback: vi.fn(),
  publish: vi.fn(),
  post: vi.fn(),
  record: vi.fn(),
  users: [] as { _id: string; email?: string; username: string }[],
  settings: {} as Record<string, string>,
  config: { STAGE: 'production' as string | undefined },
}));

vi.mock('@bike4mind/observability', () => ({ Logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));
vi.mock('@bike4mind/database/models/infra/ops/AdminSettingsModel', () => ({ adminSettingsRepository: {} }));
vi.mock('@bike4mind/database/models/infra/admin/AdminAuditLogModel', () => ({ adminAuditLogRepository: {} }));
vi.mock('@bike4mind/database/models/auth/UserModel', () => ({
  User: { find: () => ({ select: () => ({ lean: async () => mocks.users }) }) },
}));
vi.mock('@bike4mind/database/models/social/feedbackRouting', () => ({ assignFeedback: mocks.assignFeedback }));
vi.mock('@bike4mind/services/adminAuditService', () => ({ recordAdminAction: mocks.record }));
vi.mock('@bike4mind/utils/settings', () => ({
  getSettingsMap: async () => mocks.settings,
  getSettingsValue: (key: string, settings: Record<string, string>) => settings[key],
}));
vi.mock('./config', () => ({ Config: mocks.config }));
vi.mock('./eventBus', () => ({ EmailEvents: { Send: { publish: mocks.publish } } }));
vi.mock('./feedbackDeepLinks', () => ({ buildFeedbackDeepLinks: () => ({ record: 'https://app.test/r/1' }) }));
vi.mock('./adminAudit', () => ({
  systemAuditActor: (name: string) => ({ kind: 'system', name }),
  userAuditTarget: async (id: string) => ({ kind: 'user', id, displayName: id }),
}));
vi.mock('axios', () => ({ default: { post: mocks.post } }));

import { routeNewFeedback, sendOwnerNotice } from './feedbackOwnerRouting';

const TEAM_HOOK = 'https://hooks.slack.com/services/team';
const NONPROD_HOOK = 'https://hooks.slack.com/services/nonprod';
const notice = {
  feedbackId: 'f1',
  recipients: [{ userId: 'u1', slackMemberId: 'U123' }],
  slackWebhookUrl: TEAM_HOOK,
  headline: 'A feedback report was assigned to you',
};

describe('sendOwnerNotice', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.users = [{ _id: 'u1', email: 'owner@example.com', username: 'owner' }];
    mocks.settings = { SlackNonProdFeedbackWebhookUrl: NONPROD_HOOK, FeedbackReceiveEmailNonProd: 'qa@example.com' };
    mocks.config.STAGE = 'production';
    delete process.env.B4M_SELF_HOST;
  });

  it('tells the real owner on production, with a Slack mention in the team channel', async () => {
    await sendOwnerNotice(notice);
    expect(mocks.publish).toHaveBeenCalledWith(expect.objectContaining({ to: 'owner@example.com' }));
    expect(mocks.post).toHaveBeenCalledWith(TEAM_HOOK, { text: expect.stringContaining('<@U123>') }, expect.anything());
  });

  it('sends only to the non-prod Slack and inbox on any other stage, with no real mention', async () => {
    mocks.config.STAGE = 'pr1234';
    await sendOwnerNotice(notice);
    expect(mocks.publish).toHaveBeenCalledTimes(1);
    expect(mocks.publish).toHaveBeenCalledWith(expect.objectContaining({ to: 'qa@example.com' }));
    expect(mocks.post).toHaveBeenCalledTimes(1);
    const [url, body] = mocks.post.mock.calls[0];
    expect(url).toBe(NONPROD_HOOK);
    expect(body.text).not.toContain('<@');
  });

  it('sends nothing on a non-prod stage with no non-prod channels configured', async () => {
    mocks.config.STAGE = 'dev';
    mocks.settings = {};
    await sendOwnerNotice(notice);
    expect(mocks.publish).not.toHaveBeenCalled();
    expect(mocks.post).not.toHaveBeenCalled();
  });

  it('never throws when a send fails', async () => {
    mocks.publish.mockRejectedValue(new Error('down'));
    mocks.post.mockRejectedValue(new Error('down'));
    await expect(sendOwnerNotice(notice)).resolves.toBeUndefined();
  });
});

describe('routeNewFeedback', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.config.STAGE = 'production';
    mocks.users = [{ _id: 'u1', email: 'owner@example.com', username: 'owner' }];
  });

  const assignment = {
    assigneeId: 'u1',
    member: { userId: 'u1', away: false },
    team: { _id: 't1', name: 'Bugs', slackWebhookUrl: TEAM_HOOK },
    ruleId: 'r1',
    reporterUserId: 'rep',
  };

  it('audits and notifies an assignment', async () => {
    mocks.assignFeedback.mockResolvedValue(assignment);
    expect(await routeNewFeedback('f1')).toBe('u1');
    expect(mocks.record.mock.calls[0][0]).toMatchObject({
      action: 'feedback.assigned',
      details: { feedbackId: 'f1', teamId: 't1', ruleId: 'r1' },
    });
    expect(mocks.publish).toHaveBeenCalled();
  });

  it('stays silent when notify is off (the backfill)', async () => {
    mocks.assignFeedback.mockResolvedValue(assignment);
    await routeNewFeedback('f1', { notify: false });
    expect(mocks.record).toHaveBeenCalled();
    expect(mocks.publish).not.toHaveBeenCalled();
    expect(mocks.post).not.toHaveBeenCalled();
  });

  it('returns null instead of throwing when assignment fails', async () => {
    mocks.assignFeedback.mockRejectedValue(new Error('db down'));
    expect(await routeNewFeedback('f1')).toBe(null);
  });
});
