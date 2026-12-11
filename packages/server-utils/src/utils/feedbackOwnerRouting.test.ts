import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  assignFeedback: vi.fn(),
  claim: vi.fn(),
  unowned: [] as { _id: string; createdAt?: Date }[],
  owned: [] as Record<string, unknown>[],
  teams: [] as Record<string, unknown>[],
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
vi.mock('@bike4mind/database/models/social/feedbackRouting', async importOriginal => {
  const real = await importOriginal<typeof import('@bike4mind/database/models/social/feedbackRouting')>();
  return {
    assignFeedback: mocks.assignFeedback,
    claimEscalationStep: mocks.claim,
    escalationDue: real.escalationDue,
    FEEDBACK_ESCALATION_MAX_LEVEL: real.FEEDBACK_ESCALATION_MAX_LEVEL,
  };
});
const chain = (rows: () => unknown[]) => {
  const query = { select: () => query, sort: () => query, limit: () => query, lean: async () => rows() };
  return query;
};
vi.mock('@bike4mind/database/models/social/FeedbackModel', () => ({
  FeedbackModel: {
    find: (filter: { assigneeId: { $exists: boolean } }) =>
      chain(() => (filter.assigneeId.$exists ? mocks.owned : mocks.unowned)),
  },
}));
vi.mock('@bike4mind/database/models/social/FeedbackAiModel', () => ({
  FeedbackAiModel: { find: () => chain(() => []) },
}));
vi.mock('@bike4mind/database/models/social/FeedbackRoutingModel', () => ({
  FeedbackRoutingTeamModel: {
    find: () => chain(() => mocks.teams),
    exists: async () => (mocks.teams.length > 0 ? { _id: 'any' } : null),
  },
}));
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

import { routeNewFeedback, runFeedbackEscalationSweep, sendOwnerNotice } from './feedbackOwnerRouting';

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

describe('runFeedbackEscalationSweep', () => {
  const NOW = new Date('2026-12-10T00:00:00Z');
  const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3600_000);
  const hours = { remind: 24, team: 48, triage: 72 };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.config.STAGE = 'production';
    mocks.users = [];
    mocks.unowned = [];
    mocks.teams = [
      {
        _id: 'team',
        name: 'Bugs',
        isTriage: false,
        escalationHours: hours,
        slackWebhookUrl: TEAM_HOOK,
        members: [
          { userId: 'owner', away: false },
          { userId: 'mate', away: false },
          { userId: 'gone', away: true },
        ],
      },
      {
        _id: 'tri',
        name: 'Triage',
        isTriage: true,
        escalationHours: hours,
        members: [{ userId: 'tri1', away: false }],
      },
    ];
    mocks.claim.mockResolvedValue(true);
  });

  const report = (id: string, level: number, age: number) => ({
    _id: id,
    userId: 'rep',
    assigneeId: 'owner',
    assignedAt: hoursAgo(age),
    escalationLevel: level,
    routingTeamId: 'team',
  });

  it('sends each due step to the right people, after claiming it', async () => {
    mocks.owned = [report('r1', 0, 25), report('r2', 1, 49), report('r3', 2, 73), report('r4', 0, 2)];
    const result = await runFeedbackEscalationSweep(NOW);
    expect(result.escalated).toBe(3);
    expect(mocks.claim.mock.calls).toEqual([
      ['r1', 'owner', hoursAgo(25), 0, NOW],
      ['r2', 'owner', hoursAgo(49), 1, NOW],
      ['r3', 'owner', hoursAgo(73), 2, NOW],
    ]);
    const steps = mocks.record.mock.calls.map(([entry]) => [entry.details.feedbackId, entry.changes[0].after]);
    expect(steps).toEqual([
      ['r1', 1],
      ['r2', 2],
      ['r3', 3],
    ]);
    // Step 1 pings the owner, step 2 the present team; the triage team has no channel here.
    const texts = mocks.post.mock.calls.map(([, body]) => body.text as string);
    expect(texts).toHaveLength(2);
    expect(texts[0]).toMatch(/^@owner Reminder/);
    expect(texts[1]).toMatch(/^@owner @mate /);
  });

  it('does not ping triage twice for a report its own triage team owns', async () => {
    mocks.users = [{ _id: 'tri1', email: 'tri1@example.com', username: 'tri1' }];
    mocks.owned = [{ ...report('r1', 2, 73), assigneeId: 'tri1', routingTeamId: undefined }];
    expect((await runFeedbackEscalationSweep(NOW)).escalated).toBe(1);
    expect(mocks.record.mock.calls[0][0].changes[0].after).toBe(3);
    expect(mocks.publish).not.toHaveBeenCalled();
    expect(mocks.post).not.toHaveBeenCalled();
  });

  it('skips assigning when no routing team exists yet', async () => {
    mocks.teams = [];
    mocks.unowned = [{ _id: 'fresh', createdAt: hoursAgo(1) }];
    mocks.owned = [];
    expect((await runFeedbackEscalationSweep(NOW)).assigned).toBe(0);
    expect(mocks.assignFeedback).not.toHaveBeenCalled();
  });

  it('sends nothing for a step another run already claimed', async () => {
    mocks.owned = [report('r1', 0, 25)];
    mocks.claim.mockResolvedValue(false);
    expect((await runFeedbackEscalationSweep(NOW)).escalated).toBe(0);
    expect(mocks.record).not.toHaveBeenCalled();
    expect(mocks.post).not.toHaveBeenCalled();
  });

  it('assigns recent unowned reports first, telling the owner only about fresh ones', async () => {
    mocks.unowned = [
      { _id: 'fresh', createdAt: hoursAgo(1) },
      { _id: 'backlog', createdAt: hoursAgo(5 * 24) },
    ];
    mocks.owned = [];
    mocks.assignFeedback.mockImplementation(async (id: string) => ({
      assigneeId: 'owner',
      member: { userId: 'owner' },
      team: mocks.teams[0],
      reporterUserId: 'rep',
      id,
    }));
    expect((await runFeedbackEscalationSweep(NOW)).assigned).toBe(2);
    expect(mocks.assignFeedback.mock.calls.map(([id]) => id)).toEqual(['fresh', 'backlog']);
    // Both get a history entry; only the fresh one is announced.
    expect(mocks.record).toHaveBeenCalledTimes(2);
    expect(mocks.post).toHaveBeenCalledTimes(1);
  });
});
