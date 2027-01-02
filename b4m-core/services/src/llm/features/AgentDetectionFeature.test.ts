import { describe, it, expect, vi } from 'vitest';
import { findUsableAttachedAgents } from '../attachedAgents';
import { AgentDetectionFeature } from './AgentDetectionFeature';
import type { ChatCompletionContext } from '../ChatCompletionFeatures';

vi.mock('../attachedAgents', async importOriginal => {
  const actual = await importOriginal<typeof import('../attachedAgents')>();
  return { ...actual, findUsableAttachedAgents: vi.fn(actual.findUsableAttachedAgents) };
});

/**
 * Pins the one AgentDetectionFeature behavior the `delegate_to_agent` gate depends on: a persona
 * @mention is written back onto the SAME `session` object, in place, during beforeDataGathering -
 * which runs before ChatCompletionProcess computes `shouldOfferDelegation`. That ordering is why
 * narrowing the gate's @mention arm to store-runnable agents loses no reachable behavior: a
 * mention naming a real persona still reaches the gate, via `session.agentIds` rather than via the
 * mention arm. If this write ever stops happening (or stops mutating the caller's object), that
 * argument breaks and persona summons silently lose delegation.
 */
// `readableBy` maps a user id to the agent ids that user can still read; absent means every agent.
const buildContext = (
  agents: Array<{ id: string; name: string; userId?: string }>,
  readableBy?: Record<string, string[]>
) => {
  const attachAgent = vi.fn().mockResolvedValue(undefined);
  const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() };
  const findAllAccessibleByIds = vi.fn(async (user: { id: string }, ids: string[]) =>
    agents.filter(a => ids.includes(a.id) && (!readableBy || (readableBy[user.id] ?? []).includes(a.id)))
  );
  const context = {
    logger,
    user: { id: 'user-1' },
    db: {
      agents: {
        findByTriggerWords: vi.fn().mockResolvedValue(agents),
        findById: vi.fn().mockImplementation(async (id: string) => agents.find(a => a.id === id) ?? null),
        shareable: { findAllAccessibleByIds },
      },
      users: { findById: vi.fn(async (id: string) => ({ id, groups: [] })) },
      sessions: { attachAgent },
    },
  } as unknown as ChatCompletionContext;
  return { context, attachAgent, findAllAccessibleByIds };
};

const runDetection = async (
  context: ChatCompletionContext,
  session: { id: string; userId?: string; agentIds?: string[] },
  message: string
) => {
  const feature = new AgentDetectionFeature(context);
  // Only the fields AgentDetectionFeature reads are populated; the rest of the arg bag is inert
  // for this path.
  await feature.beforeDataGathering({
    quest: {} as never,
    session: session as never,
    startParams: {},
    llm: undefined,
    model: 'gpt-4',
    message,
    historyCount: 0,
    fabFileIds: [],
    questId: 'quest-1',
  });
};

describe('AgentDetectionFeature session attachment', () => {
  it('writes a resolved persona mention onto the caller session object in place', async () => {
    const { context, attachAgent } = buildContext([{ id: 'agent-1', name: 'coffee-bot', userId: 'user-1' }]);
    const session = { id: 'session-1', agentIds: [] as string[] };

    await runDetection(context, session, '@coffee-bot what should I order');

    expect(attachAgent).toHaveBeenCalledWith('session-1', 'agent-1');
    expect(session.agentIds).toEqual(['agent-1']);
  });

  it("does not summon another user's agent shared with the caller", async () => {
    const { context, attachAgent } = buildContext([{ id: 'agent-2', name: 'help', userId: 'other-user' }]);
    const session = { id: 'session-1', agentIds: [] as string[] };

    await runDetection(context, session, '@help with this');

    expect(attachAgent).not.toHaveBeenCalled();
    expect(session.agentIds).toEqual([]);
  });

  it('leaves the session untouched when the mention resolves to no agent', async () => {
    const { context, attachAgent } = buildContext([]);
    const session = { id: 'session-1', agentIds: [] as string[] };

    await runDetection(context, session, 'can you loop in @dave on this thread');

    expect(attachAgent).not.toHaveBeenCalled();
    expect(session.agentIds).toEqual([]);
  });

  it('does not re-attach an agent already on the session', async () => {
    const { context, attachAgent } = buildContext([{ id: 'agent-1', name: 'coffee-bot' }]);
    const session = { id: 'session-1', agentIds: ['agent-1'] };

    await runDetection(context, session, 'anything at all');

    expect(attachAgent).not.toHaveBeenCalled();
    expect(session.agentIds).toEqual(['agent-1']);
  });
});

describe('AgentDetectionFeature attached-agent access', () => {
  const detectAttached = async (readableBy: Record<string, string[]>, sessionOwner = 'user-1') => {
    const { context, findAllAccessibleByIds } = buildContext([{ id: 'agent-1', name: 'coffee-bot' }], readableBy);
    const feature = new AgentDetectionFeature(context);
    await feature.beforeDataGathering({
      quest: {} as never,
      session: { id: 'session-1', userId: sessionOwner, agentIds: ['agent-1'] } as never,
      startParams: {},
      llm: undefined,
      model: 'gpt-4',
      message: 'hello',
      historyCount: 0,
      fabFileIds: [],
      questId: 'quest-1',
    });
    return findAllAccessibleByIds;
  };

  it('drops an attached agent the chatting session owner can no longer read', async () => {
    const lookup = await detectAttached({ 'user-1': [] });
    const results = await Promise.all(lookup.mock.results.map(result => result.value));
    expect(results.flat()).toEqual([]);
  });

  it('keeps an agent the session owner attached for a collaborator who has no share on it', async () => {
    const lookup = await detectAttached({ 'owner-1': ['agent-1'] }, 'owner-1');
    expect(lookup).toHaveBeenCalledWith(expect.objectContaining({ id: 'owner-1' }), ['agent-1']);
    const results = await Promise.all(lookup.mock.results.map(result => result.value));
    expect(results.flat().map(agent => agent.id)).toEqual(['agent-1']);
  });
});

describe('AgentDetectionFeature Space reach', () => {
  it('passes the service spaceReach to the attached-agent lookup', async () => {
    const spaceReach = { spaceIds: ['sp1'], organizationIds: [] };
    const { context } = buildContext([{ id: 'agent-1', name: 'coffee-bot' }]);
    (context as unknown as { spaceReach: unknown }).spaceReach = spaceReach;

    await runDetection(context, { id: 'session-1', userId: 'user-1', agentIds: ['agent-1'] }, 'hello');

    expect(vi.mocked(findUsableAttachedAgents).mock.calls.at(-1)![3]).toBe(spaceReach);
  });
});

describe('AgentDetectionFeature reply attribution', () => {
  const attached = [
    { id: 'agent-1', name: 'mine' },
    { id: 'agent-2', name: 'gone' },
  ];

  const detect = async (readable: string[]) => {
    const { context, attachAgent } = buildContext(attached, { 'user-1': readable });
    const session = { id: 'session-1', userId: 'user-1', agentIds: ['agent-1', 'agent-2'] };
    const quest = { agentIds: ['agent-1', 'agent-2'] };
    await new AgentDetectionFeature(context).beforeDataGathering({
      quest: quest as never,
      session: session as never,
      startParams: {},
      llm: undefined,
      model: 'gpt-4',
      message: 'hello',
      historyCount: 0,
      fabFileIds: [],
      questId: 'quest-1',
    });
    return { quest, session, attachAgent };
  };

  it('records only the attached agents the turn can use, and detaches none', async () => {
    const { quest, session } = await detect(['agent-1']);

    expect(quest.agentIds).toEqual(['agent-1']);
    expect(session.agentIds).toEqual(['agent-1', 'agent-2']);
  });

  it('records no agent when none is usable', async () => {
    const { quest } = await detect([]);

    expect(quest.agentIds).toEqual([]);
  });
});
