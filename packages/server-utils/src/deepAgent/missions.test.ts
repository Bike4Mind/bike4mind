import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { applyAgentToolPolicy, type Charter, type DeepAgentStore, type Episode, type Handoff } from '@bike4mind/agents';

// missions.ts touches agentRepository at module scope via @bike4mind/database -
// mock the surface it uses; everything else in that barrel stays untouched.
const findById = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/database', async importOriginal => {
  const original = await importOriginal<Record<string, unknown>>();
  return { ...original, agentRepository: { findById } };
});

import {
  deepAgentCharterRepository,
  deepAgentHandoffRepository,
  deserializeCharter,
  deserializeHandoff,
} from '@bike4mind/database';
import { listAgentsForOwner } from './consoleReads';
import {
  enrollMissionForAgent,
  formatMissionStatusReport,
  listMissionsForAgent,
  loadLinkedAgentContext,
} from './missions';

class FakeStore implements DeepAgentStore {
  charters: Charter[] = [];
  async loadCharter() {
    return null;
  }
  async saveCharter(c: Charter) {
    this.charters.push(c);
    return c;
  }
  async loadHandoff() {
    return null;
  }
  async saveHandoff(h: Handoff) {
    return h;
  }
  async appendEpisode(e: Episode) {
    return e;
  }
  async recentEpisodes() {
    return [];
  }
}

/** The owner enrollment expects, and the payer resolved for them. */
const PAYER = { expectedOwnerUserId: 'erik', billingOrganizationId: null };

const CEREBO = {
  id: 'b4m-cerebo',
  name: 'Cerebo',
  userId: 'erik',
  systemPrompt: 'You are Cerebo, a go-to-market strategist.',
  allowedTools: ['web_search', 'web_fetch'],
  deniedTools: ['image_generation'],
};

beforeEach(() => {
  findById.mockReset();
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('enrollMissionForAgent', () => {
  it('derives identity from the agent and records the linkage', async () => {
    findById.mockResolvedValue(CEREBO);
    const store = new FakeStore();
    const result = await enrollMissionForAgent(
      { b4mAgentId: 'b4m-cerebo', callerUserId: 'erik', ...PAYER, goal: 'Draft weekly marketing content.' },
      store
    );

    expect(result.charter.identity.name).toBe('Cerebo');
    expect(result.charter.identity.ownerUserId).toBe('erik');
    expect(result.charter.identity.linkedAgentId).toBe('b4m-cerebo');
    expect(result.charter.goal.description).toBe('Draft weekly marketing content.');
    expect(result.missionId).toBe(result.charter.identity.agentId);
    expect(store.charters).toHaveLength(1);
  });

  it('records on the charter that an API key created the mission', async () => {
    findById.mockResolvedValue(CEREBO);
    const create = async (apiKeyModelAdmission?: Charter['apiKeyModelAdmission']) =>
      (
        await enrollMissionForAgent(
          { b4mAgentId: 'b4m-cerebo', callerUserId: 'erik', ...PAYER, goal: 'g', apiKeyModelAdmission },
          new FakeStore()
        )
      ).charter.apiKeyModelAdmission;
    expect(await create({ adminRoleWithheld: false })).toEqual({ adminRoleWithheld: false });
    expect(await create()).toBeUndefined();
  });

  it.each(['org-1', null])('passes the resolved payer %s through to the charter', async payer => {
    findById.mockResolvedValue(CEREBO);
    const { charter } = await enrollMissionForAgent(
      { b4mAgentId: 'b4m-cerebo', callerUserId: 'erik', ...PAYER, goal: 'g', billingOrganizationId: payer },
      new FakeStore()
    );
    expect(charter.billingOrganizationId).toBe(payer);
  });

  it('refuses enrollment when ownership changes after checking the payer', async () => {
    findById.mockResolvedValueOnce({ ...CEREBO, userId: 'new-owner' });
    const store = new FakeStore();
    await expect(
      enrollMissionForAgent(
        {
          b4mAgentId: 'b4m-cerebo',
          callerUserId: 'admin',
          callerIsAdmin: true,
          ...PAYER,
          goal: 'g',
        },
        store
      )
    ).rejects.toThrow('not your agent');
    expect(store.charters).toHaveLength(0);
  });

  it("rejects creating a mission on someone else's agent (non-admin)", async () => {
    findById.mockResolvedValue(CEREBO);
    await expect(
      enrollMissionForAgent({ b4mAgentId: 'b4m-cerebo', callerUserId: 'mallory', ...PAYER, goal: 'g' }, new FakeStore())
    ).rejects.toThrow(/not your agent/);
  });

  it('allows admins onto any agent, and 404s a missing agent', async () => {
    findById.mockResolvedValue(CEREBO);
    const ok = await enrollMissionForAgent(
      {
        b4mAgentId: 'b4m-cerebo',
        callerUserId: 'admin',
        callerIsAdmin: true,
        expectedOwnerUserId: 'erik',
        billingOrganizationId: 'owner-org',
        goal: 'g',
      },
      new FakeStore()
    );
    expect(ok.charter.identity.ownerUserId).toBe('erik'); // owner stays the agent's owner
    expect(ok.charter.billingOrganizationId).toBe('owner-org');

    findById.mockResolvedValue(null);
    await expect(
      enrollMissionForAgent({ b4mAgentId: 'ghost', callerUserId: 'erik', ...PAYER, goal: 'g' }, new FakeStore())
    ).rejects.toThrow(/no agent ghost/);
  });
});

describe('mission roster blockers', () => {
  it('reads the pause reason from the handoff and the initial blockers from a charter without one', async () => {
    findById.mockResolvedValue(CEREBO);
    const { charter, missionId } = await enrollMissionForAgent(
      { b4mAgentId: 'b4m-cerebo', callerUserId: 'erik', ...PAYER, goal: 'g' },
      new FakeStore()
    );
    const timestamp = new Date(charter.updatedAt);
    const charterDoc = {
      ...deserializeCharter({ ...charter, blockers: ['initial blocker'] }),
      id: missionId,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    const pauseReason = 'The owner can no longer use the billing organization.';
    const handoffDoc = {
      ...deserializeHandoff({
        agentId: missionId,
        wakeCount: 1,
        lastWakeAt: charter.updatedAt,
        lastActionSummary: 'previous wake',
        nextIntendedAction: '',
        openBlockers: [pauseReason],
        updatedAt: charter.updatedAt,
      }),
      id: missionId,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    vi.spyOn(deepAgentCharterRepository, 'listByLinkedAgentId').mockResolvedValue([charterDoc]);
    vi.spyOn(deepAgentCharterRepository, 'listByOwnerUserId').mockResolvedValue([charterDoc]);
    const handoffs = vi.spyOn(deepAgentHandoffRepository, 'findByAgentIds').mockResolvedValue([handoffDoc]);

    const missions = await listMissionsForAgent('b4m-cerebo');
    expect(missions[0]?.blockers).toEqual([pauseReason]);
    expect((await listAgentsForOwner('erik'))[0]?.blockers).toEqual([pauseReason]);
    expect(formatMissionStatusReport(CEREBO.name, missions)).toContain(pauseReason);

    handoffs.mockResolvedValue([]);
    expect((await listMissionsForAgent('b4m-cerebo'))[0]?.blockers).toEqual(['initial blocker']);
    expect((await listAgentsForOwner('erik'))[0]?.blockers).toEqual(['initial blocker']);
  });
});

describe('loadLinkedAgentContext', () => {
  it("maps the agent's persona + tool policy, omitting empties", async () => {
    findById.mockResolvedValue(CEREBO);
    const ctx = await loadLinkedAgentContext('b4m-cerebo');
    expect(ctx).toEqual({
      systemPrompt: 'You are Cerebo, a go-to-market strategist.',
      allowedTools: ['web_search', 'web_fetch'],
      deniedTools: ['image_generation'],
    });

    findById.mockResolvedValue({ ...CEREBO, systemPrompt: '', allowedTools: [], deniedTools: undefined });
    expect(await loadLinkedAgentContext('b4m-cerebo')).toEqual({});
  });

  it('returns null when the agent vanished (missions outlive deletion, persona-less)', async () => {
    findById.mockResolvedValue(null);
    expect(await loadLinkedAgentContext('ghost')).toBeNull();
  });
});

describe('applyAgentToolPolicy', () => {
  const profile = ['web_search', 'web_fetch', 'retrieve_knowledge_content', 'math_evaluate'];

  it('passes the profile through untouched for standalone deep agents', () => {
    expect(applyAgentToolPolicy(profile, null)).toEqual(profile);
    expect(applyAgentToolPolicy(profile, undefined)).toEqual(profile);
  });

  it('intersects with the whitelist and subtracts the blacklist', () => {
    expect(applyAgentToolPolicy(profile, { allowedTools: ['web_search', 'math_evaluate', 'not_in_profile'] })).toEqual([
      'web_search',
      'math_evaluate',
    ]);
    expect(applyAgentToolPolicy(profile, { deniedTools: ['web_fetch'] })).toEqual([
      'web_search',
      'retrieve_knowledge_content',
      'math_evaluate',
    ]);
    expect(
      applyAgentToolPolicy(profile, { allowedTools: ['web_search', 'web_fetch'], deniedTools: ['web_fetch'] })
    ).toEqual(['web_search']);
  });

  it('treats an empty whitelist as "no whitelist" (matches AgentModel semantics)', () => {
    expect(applyAgentToolPolicy(profile, { allowedTools: [] })).toEqual(profile);
  });
});
