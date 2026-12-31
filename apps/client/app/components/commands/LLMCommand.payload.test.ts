import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * Guards the CLIENT half of the auto-offer lever. The server side of `skipAutoOffers` has been
 * live and tested since #2546, but no SPA call site ever set it - so a server-only test passed
 * for months while the feature was unreachable. These assertions fail if the field stops
 * reaching the request body, or starts riding `params` instead of the top level.
 */

const { post, get, sendComposerTurn, updateOptimisticQuest } = vi.hoisted(() => ({
  post: vi.fn(),
  sendComposerTurn: vi.fn(),
  get: vi.fn(),
  updateOptimisticQuest: vi.fn((_qc: unknown, _q: unknown, _s: unknown, _d: unknown, cb: () => unknown) => cb()),
}));

vi.mock('@client/app/contexts/ApiContext', () => ({ api: { post, get } }));
vi.mock('@client/app/utils/composerTurns', async importActual => ({
  ...(await importActual<typeof import('@client/app/utils/composerTurns')>()),
  sendComposerTurn,
}));

// The optimistic-cache wrappers just bracket the network call; run the callback straight through
// so the payload assertion sees the real send.
vi.mock('@client/app/utils/llm', () => ({
  createOptimisticQuest: (_qc: unknown, _sid: unknown, _prompt: unknown, cb: () => unknown) => cb(),
  updateOptimisticQuest,
  createOptimisticSessionId: () => 'tmp-session-1',
}));

import { handleLLMCommand } from './LLMCommand';
import { handleCommand } from '@client/app/utils/commands';
import { registerSurfaceChatContextProvider } from '@client/app/utils/surfaceChatContext';

type HandlerArgs = Parameters<typeof handleLLMCommand>[0];

const baseArgs = (): HandlerArgs =>
  ({
    params: 'hello world',
    currentSession: { id: 'session-1' },
    model: 'claude-sonnet-5',
    workBenchFiles: [],
    promptFileIds: [],
    queryClient: {},
    tools: [],
    userId: 'user-1',
    modelConfigurations: [],
    sendJsonMessage: vi.fn(),
  }) as unknown as HandlerArgs;

const llmRequestBody = () => {
  const call = sendComposerTurn.mock.calls[0];
  if (!call) throw new Error('no composer turn was sent');
  return call[0] as Record<string, unknown> & { params?: Record<string, unknown> };
};

describe('handleLLMCommand - skipAutoOffers on the wire', () => {
  beforeEach(() => {
    sendComposerTurn.mockReset();
    sendComposerTurn.mockResolvedValue({ quest: { id: 'quest-1' }, session: { id: 'session-1' } });
  });

  it('sends skipAutoOffers: true at the top level when the toggle is on', async () => {
    await handleLLMCommand({ ...baseArgs(), skipAutoOffers: true });

    expect(llmRequestBody().skipAutoOffers).toBe(true);
  });

  it('omits skipAutoOffers entirely when the toggle is off', async () => {
    await handleLLMCommand({ ...baseArgs(), skipAutoOffers: false });

    expect(llmRequestBody()).not.toHaveProperty('skipAutoOffers');
  });

  it('omits skipAutoOffers when the caller never sets it', async () => {
    await handleLLMCommand(baseArgs());

    expect(llmRequestBody()).not.toHaveProperty('skipAutoOffers');
  });

  // `params` is built by spreading the leftover args, so a field missing from the omit list
  // silently rides along inside it as well - which the server never reads.
  it('does not also nest skipAutoOffers inside params', async () => {
    await handleLLMCommand({ ...baseArgs(), skipAutoOffers: true });

    expect(llmRequestBody().params).not.toHaveProperty('skipAutoOffers');
  });
});

// Ordinary composer turns reach handleLLMCommand through the `/llm` entry of the command map,
// not the direct call, so a field missing from CommandArgExtra is dropped on the main path.
describe('handleCommand("/llm") - composer preferences on the wire', () => {
  beforeEach(() => {
    post.mockReset();
    post.mockResolvedValue({ data: { success: true } });
    sendComposerTurn.mockReset();
    sendComposerTurn.mockResolvedValue({ quest: { id: 'quest-1' }, session: { id: 'session-1' } });
  });

  it('carries agentMode and researchMode to the top level of the request body', async () => {
    const agentMode = { enabled: true, source: 'toggle' as const };
    const researchMode = { enabled: true, configurations: [], syncScrolling: false, comparisonView: 'grid' as const };

    await handleCommand({ '/llm': handleLLMCommand }, {
      ...baseArgs(),
      command: '/llm',
      agentMode,
      researchMode,
    } as unknown as Parameters<typeof handleCommand>[1]);

    const body = llmRequestBody();
    expect(body.agentMode).toEqual(agentMode);
    expect(body.researchMode).toEqual(researchMode);
    expect(body.params).not.toHaveProperty('agentMode');
  });
});

describe('handleLLMCommand - custom MCP connectors switched off in the Tools menu', () => {
  beforeEach(() => {
    sendComposerTurn.mockReset();
    sendComposerTurn.mockResolvedValue({ quest: { id: 'quest-1' }, session: { id: 'session-1' } });
  });

  it('sends the opt-out list at the top level, through the /llm command map too', async () => {
    await handleCommand({ '/llm': handleLLMCommand }, {
      ...baseArgs(),
      command: '/llm',
      mcpServers: ['notion'],
      disabledMcpConnections: ['acme'],
    } as unknown as Parameters<typeof handleCommand>[1]);

    const body = llmRequestBody();
    expect(body.disabledMcpConnections).toEqual(['acme']);
    expect(body.mcpServers).toEqual(['notion']);
    expect(body.params).not.toHaveProperty('disabledMcpConnections');
  });

  it('omits an empty list, which means every connector is on', async () => {
    await handleLLMCommand({ ...baseArgs(), disabledMcpConnections: [] });

    expect(llmRequestBody()).not.toHaveProperty('disabledMcpConnections');
  });

  it('sends the platform connectors switched on as a top-level list, and omits an empty one', async () => {
    await handleLLMCommand({ ...baseArgs(), enabledPlatformMcpConnections: ['p1'] });
    const body = llmRequestBody();
    expect(body.enabledPlatformMcpConnections).toEqual(['p1']);
    expect(body.params).not.toHaveProperty('enabledPlatformMcpConnections');

    sendComposerTurn.mockClear();
    await handleLLMCommand({ ...baseArgs(), enabledPlatformMcpConnections: [] });
    expect(llmRequestBody()).not.toHaveProperty('enabledPlatformMcpConnections');
  });
});

// The `/new` composer's Agents panel only updates local `workBenchAgents`; those ids have to ride
// the first turn (the one that creates the session) or the selection is silently dropped. They are
// session-creation inputs, so they must be top-level and must NOT also nest inside `params`.
describe('handleLLMCommand - workbench agentIds on a new-session turn (GH #2600)', () => {
  beforeEach(() => {
    sendComposerTurn.mockReset();
    sendComposerTurn.mockResolvedValue({ quest: { id: 'quest-1' }, session: { id: 'session-1' } });
  });

  it('sends agentIds at the top level when there is no current session', async () => {
    await handleLLMCommand({ ...baseArgs(), currentSession: null, agentIds: ['a1'] });

    const body = llmRequestBody();
    expect(body.agentIds).toEqual(['a1']);
    expect(body.params).not.toHaveProperty('agentIds');
  });

  it('omits agentIds for an existing session (only applies on create)', async () => {
    await handleLLMCommand({ ...baseArgs(), currentSession: { id: 'session-1' }, agentIds: ['a1'] });

    expect(llmRequestBody()).not.toHaveProperty('agentIds');
  });

  it('sends a temporary retentionMode only on the turn that creates the session', async () => {
    await handleLLMCommand({ ...baseArgs(), currentSession: null, retentionMode: 'temporary' });
    expect(llmRequestBody().retentionMode).toBe('temporary');
    expect(llmRequestBody().params).not.toHaveProperty('retentionMode');

    sendComposerTurn.mockClear();
    await handleLLMCommand({ ...baseArgs(), currentSession: { id: 'session-1' }, retentionMode: 'temporary' });
    expect(llmRequestBody()).not.toHaveProperty('retentionMode');
  });

  it('omits an empty agentIds list rather than sending []', async () => {
    await handleLLMCommand({ ...baseArgs(), currentSession: null, agentIds: [] });

    expect(llmRequestBody()).not.toHaveProperty('agentIds');
  });

  it('carries agentIds through handleCommand("/llm") for a new session', async () => {
    await handleCommand({ '/llm': handleLLMCommand }, {
      ...baseArgs(),
      currentSession: null,
      command: '/llm',
      agentIds: ['a1', 'a2'],
    } as unknown as Parameters<typeof handleCommand>[1]);

    const body = llmRequestBody();
    expect(body.agentIds).toEqual(['a1', 'a2']);
    expect(body.params).not.toHaveProperty('agentIds');
  });
});

// A programmatic launch's per-send system context rides `extraContextMessages` as one more
// system message. It must never touch the user's message (that is the visible bubble) or
// leak into `params`, and a send without it must not gain an empty system message.
describe('handleLLMCommand - per-send systemContext', () => {
  const systemMessages = (body: Record<string, unknown>) =>
    ((body.extraContextMessages as Array<{ role: string; content: unknown }> | undefined) ?? []).filter(
      m => m.role === 'system'
    );

  beforeEach(() => {
    sendComposerTurn.mockReset();
    sendComposerTurn.mockResolvedValue({ quest: { id: 'quest-1' }, session: { id: 'session-1' } });
  });

  it('appends systemContext as a system message in extraContextMessages', async () => {
    await handleLLMCommand({ ...baseArgs(), systemContext: 'Extra instructions for this send.' });

    const body = llmRequestBody();
    expect(systemMessages(body).at(-1)).toEqual({ role: 'system', content: 'Extra instructions for this send.' });
    expect(body.message).toBe('hello world');
    expect(body).not.toHaveProperty('systemContext');
    expect(body.params).not.toHaveProperty('systemContext');
  });

  it('carries systemContext through handleCommand("/llm")', async () => {
    await handleCommand({ '/llm': handleLLMCommand }, {
      ...baseArgs(),
      command: '/llm',
      systemContext: 'Extra instructions for this send.',
    } as unknown as Parameters<typeof handleCommand>[1]);

    const body = llmRequestBody();
    expect(systemMessages(body).map(m => m.content)).toContain('Extra instructions for this send.');
    expect(body.params).not.toHaveProperty('systemContext');
  });

  it('sends the same extraContextMessages as before when systemContext is absent', async () => {
    await handleLLMCommand(baseArgs());
    const without = llmRequestBody().extraContextMessages;

    sendComposerTurn.mockClear();
    await handleLLMCommand({ ...baseArgs(), systemContext: 'Extra instructions for this send.' });
    const withIt = llmRequestBody().extraContextMessages as unknown[];

    expect(withIt.slice(0, -1)).toEqual((without as unknown[] | undefined) ?? []);
    expect(llmRequestBody().params).not.toHaveProperty('systemContext');
  });
});

// The view description and the surface brief change on every turn, so they are the two context
// messages flagged `perTurn`; the server moves only those into the user turn. Losing the flag puts
// them back in the system prompt, where a change busts the cached prefix for the whole conversation.
// `systemContext` is a caller's guidance, not per-turn data, and must stay in the system prompt.
describe('handleLLMCommand - per-turn context placement', () => {
  const messages = () => (llmRequestBody().extraContextMessages ?? []) as Array<Record<string, unknown>>;
  const viewMessage = () => messages().find(m => String(m.content).startsWith('[Current View Context]'));

  let unregister: (() => void) | undefined;

  beforeEach(() => {
    sendComposerTurn.mockReset();
    sendComposerTurn.mockResolvedValue({ quest: { id: 'quest-1' }, session: { id: 'session-1' } });
  });

  afterEach(() => {
    unregister?.();
    unregister = undefined;
  });

  it('flags the view description', async () => {
    await handleLLMCommand(baseArgs());

    expect(viewMessage()).toEqual(expect.objectContaining({ perTurn: true }));
  });

  it('flags the surface brief', async () => {
    unregister = registerSurfaceChatContextProvider(() => ({ briefContext: 'ACTIVE BRIEF' }));

    await handleLLMCommand(baseArgs());

    expect(messages().find(m => m.content === 'ACTIVE BRIEF')).toEqual(expect.objectContaining({ perTurn: true }));
  });

  it('leaves the caller-supplied systemContext unflagged', async () => {
    unregister = registerSurfaceChatContextProvider(() => ({ briefContext: 'ACTIVE BRIEF' }));

    await handleLLMCommand({ ...baseArgs(), systemContext: 'Extra instructions for this send.' });

    expect(messages().find(m => m.content === 'Extra instructions for this send.')).not.toHaveProperty('perTurn');
  });
});

describe('handleLLMCommand - retrying a legacy QuestMaster turn', () => {
  beforeEach(() => {
    sendComposerTurn.mockReset();
    updateOptimisticQuest.mockClear();
    sendComposerTurn.mockResolvedValue({ quest: { id: 'quest-1' }, session: { id: 'session-1' } });
  });

  it('clears the plan fields in the optimistic retry write so the new reply renders', async () => {
    await handleLLMCommand({ ...baseArgs(), questId: 'quest-1' });

    const updates = updateOptimisticQuest.mock.calls[0][3] as Record<string, unknown>;
    expect(Object.keys(updates)).toEqual(expect.arrayContaining(['questMasterPlanId', 'questMasterReply']));
    expect(updates.questMasterPlanId).toBeUndefined();
    expect(updates.questMasterReply).toBeUndefined();
  });
});

describe('handleLLMCommand - composer fields on the turns path', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    post.mockReset();
    get.mockReset();
    fetchMock.mockReset();
    get.mockImplementation(async (url: string) =>
      url.includes('serverConfig') ? { data: { sseTurnsUrl: '' } } : { data: { id: 'quest-1' } }
    );
    fetchMock.mockImplementation(
      async () =>
        new Response('data: {"type":"turn","quest_id":"quest-1","session_id":"session-1"}\n\n', { status: 200 })
    );
    vi.stubGlobal('fetch', fetchMock);
    sendComposerTurn.mockImplementation(
      async (...args: Parameters<typeof import('@client/app/utils/composerTurns').sendComposerTurn>) =>
        (
          await vi.importActual<typeof import('@client/app/utils/composerTurns')>('@client/app/utils/composerTurns')
        ).sendComposerTurn(...args)
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  const turnBody = () => JSON.parse(fetchMock.mock.calls[0][1].body);

  it('carries composer-only fields under composer', async () => {
    await handleLLMCommand({ ...baseArgs(), skipAutoOffers: true, enableMementos: true });

    const body = turnBody();
    expect(body).toMatchObject({ session_id: 'session-1', message: 'hello world', model: 'claude-sonnet-5' });
    expect(body.composer).toMatchObject({ skipAutoOffers: true, enableMementos: true });
    expect(body).not.toHaveProperty('skipAutoOffers');
  });

  it('hands agents, retention mode and project to session creation on a new chat, not to the turn', async () => {
    post.mockResolvedValue({ data: { id: 'session-1' } });

    await handleLLMCommand({
      ...baseArgs(),
      currentSession: null,
      agentIds: ['agent-1'],
      retentionMode: 'temporary',
      projectId: 'project-1',
    });

    expect(post).toHaveBeenCalledWith(
      '/api/sessions/create',
      expect.objectContaining({ agentIds: ['agent-1'], retentionMode: 'temporary', projectId: 'project-1' }),
      expect.anything()
    );
    expect(turnBody().composer).not.toHaveProperty('agentIds');
    expect(turnBody().composer).not.toHaveProperty('retentionMode');
  });
});

describe('handleLLMCommand - a free try', () => {
  beforeEach(() => {
    sendComposerTurn.mockReset();
    sendComposerTurn.mockResolvedValue({ quest: { id: 'quest-1' }, session: { id: 'session-1' } });
  });

  it('asks for it beside the payload, not inside the model parameters', async () => {
    await handleLLMCommand({ ...baseArgs(), modelTrial: true });
    expect(sendComposerTurn.mock.calls[0][3]).toEqual({ modelTrial: true });
    expect(llmRequestBody().params).not.toHaveProperty('modelTrial');
  });
});
