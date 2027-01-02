import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  findAgentsByName: vi.fn(),
  enrollMissionForAgent: vi.fn(),
  runMissionFirstWake: vi.fn(),
  assertOwnerCanAfford: vi.fn(),
  discardEnrolledMission: vi.fn(),
  recordFeatureUsed: vi.fn(),
  MissionPayerLostError: class extends Error {},
}));

vi.mock('@bike4mind/server-utils/analytics/featureUsed', () => ({ recordFeatureUsed: m.recordFeatureUsed }));

vi.mock('@bike4mind/server-utils/deepAgent/missions', () => ({
  findAgentsByName: m.findAgentsByName,
  enrollMissionForAgent: m.enrollMissionForAgent,
  discardEnrolledMission: m.discardEnrolledMission,
  formatMissionStatusReport: vi.fn(),
  listMissionsForAgent: vi.fn(),
}));
vi.mock('@bike4mind/server-utils/deepAgent/store', () => ({ MongoDeepAgentStore: class {} }));
vi.mock('@bike4mind/server-utils/deepAgent/firstWake', () => ({ runMissionFirstWake: m.runMissionFirstWake }));
vi.mock('@bike4mind/server-utils/deepAgent/wakeMetering', () => ({
  assertOwnerCanFundWake: m.assertOwnerCanAfford,
  MissionPayerLostError: m.MissionPayerLostError,
}));

import { insufficientCreditsError } from '@bike4mind/common';
import { createMissionChatTools } from './missionChatTools';

const run = (
  user: { id: string; isAdmin?: boolean; tags?: string[] },
  authOrigin = 'session',
  origin: Parameters<typeof createMissionChatTools>[0] = {},
  payer: string | null = null
) =>
  createMissionChatTools(origin, payer)
    .create_mission.implementation({ userId: user.id, user, authOrigin } as never)
    .toolFn({ agentName: 'Cerebo', goal: 'Draft copy weekly' });

describe('create_mission chat tool', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    m.findAgentsByName.mockResolvedValue([{ id: 'agent-1', name: 'Cerebo' }]);
    m.enrollMissionForAgent.mockResolvedValue({ missionId: 'mission-1' });
    m.discardEnrolledMission.mockResolvedValue(undefined);
    m.runMissionFirstWake.mockResolvedValue({ handoff: { lastActionSummary: 'woke', nextIntendedAction: 'next' } });
  });

  it('refuses a caller who is neither admin nor developer, before enrolling or waking', async () => {
    const reply = await run({ id: 'u1', tags: [] });
    expect(reply).toMatch(/admins and developers only/);
    expect(m.enrollMissionForAgent).not.toHaveBeenCalled();
    expect(m.runMissionFirstWake).not.toHaveBeenCalled();
  });

  it('tells an out-of-credits caller no mission started, before enrolling or waking', async () => {
    m.assertOwnerCanAfford.mockRejectedValueOnce(insufficientCreditsError('Insufficient credits'));
    const reply = await run({ id: 'u1', tags: ['Developer'] });
    expect(reply).toMatch(/out of credits/);
    expect(m.enrollMissionForAgent).not.toHaveBeenCalled();
    expect(m.runMissionFirstWake).not.toHaveBeenCalled();
  });

  it.each(['org-1', null])('checks and stores the account paying for the chat (%s)', async payer => {
    await run({ id: 'u1', tags: ['Developer'] }, 'session', {}, payer);
    expect(m.assertOwnerCanAfford).toHaveBeenCalledWith(expect.anything(), expect.anything(), payer);
    expect(m.enrollMissionForAgent).toHaveBeenCalledWith(
      expect.objectContaining({ expectedOwnerUserId: 'u1', billingOrganizationId: payer }),
      expect.anything()
    );
  });

  it('starts nothing when the caller no longer belongs to the organization paying for the chat', async () => {
    m.assertOwnerCanAfford.mockRejectedValueOnce(new m.MissionPayerLostError());
    const reply = await run({ id: 'u1', tags: ['Developer'] }, 'session', {}, 'org-left');
    expect(reply).toMatch(/not a member of the organization/);
    expect(m.enrollMissionForAgent).not.toHaveBeenCalled();
  });

  it('enrolls for a developer, passing whether the caller is an admin', async () => {
    await run({ id: 'u1', tags: ['Developer'] });
    expect(m.enrollMissionForAgent).toHaveBeenCalledWith(
      expect.objectContaining({ callerUserId: 'u1', callerIsAdmin: false }),
      expect.anything()
    );
    expect(m.runMissionFirstWake).toHaveBeenCalledOnce();
  });

  it.each([
    ['apiKey', { adminRoleWithheld: true }],
    ['session', undefined],
    ['internal', undefined],
  ])(
    'enrolls from a turn of origin %s with the matching model admission context',
    async (authOrigin, apiKeyModelAdmission) => {
      await run({ id: 'u1', tags: ['Developer'] }, authOrigin);
      expect(m.enrollMissionForAgent).toHaveBeenCalledWith(
        expect.objectContaining({ apiKeyModelAdmission }),
        expect.anything()
      );
    }
  );

  it('discards the just-enrolled mission and surfaces the error when the first wake fails', async () => {
    const failure = insufficientCreditsError('Insufficient credits');
    m.runMissionFirstWake.mockRejectedValueOnce(failure);
    await expect(run({ id: 'u1', tags: ['Developer'] })).rejects.toBe(failure);
    expect(m.discardEnrolledMission).toHaveBeenCalledWith('mission-1');
    expect(m.recordFeatureUsed).not.toHaveBeenCalled();
  });

  it('counts the first wake for the caller under the client of the enclosing run', async () => {
    await run({ id: 'u1', tags: ['Developer'] }, 'session', { client: 'desktop' });
    expect(m.recordFeatureUsed).toHaveBeenCalledExactlyOnceWith(
      { feature: 'deep_agent_run', userId: 'u1', client: 'desktop' },
      expect.anything()
    );
  });

  it('counts nothing for an impersonated run', async () => {
    await run({ id: 'u1', tags: ['Developer'] }, 'session', { client: 'web', impersonated: true });
    expect(m.runMissionFirstWake).toHaveBeenCalledOnce();
    expect(m.recordFeatureUsed).not.toHaveBeenCalled();
  });
});
