import { describe, it, expect, vi, beforeEach } from 'vitest';

// Keep the Zustand store and bridge as inert mocks - wireAgentEvents only reads
// them at event time, and these tests assert subscription wiring plus the
// usage-tracking store calls, not UI rendering.
const storeState = {
  pendingMessages: [] as Array<{ id: string; role: string; content: string }>,
  updatePendingMessage: vi.fn((index: number, message: { id: string; role: string; content: string }) => {
    storeState.pendingMessages[index] = message;
  }),
  updateLiveSubagentUsage: vi.fn(),
  removeLiveSubagentUsage: vi.fn(),
};
vi.mock('../store', () => ({
  useCliStore: { getState: vi.fn(() => storeState) },
}));
vi.mock('../features/bridgePresence/index.js', () => ({
  bridgePresence: { emitEvent: vi.fn() },
}));

import { bridgePresence } from '../features/bridgePresence/index.js';
import { wireAgentEvents } from './wireAgentEvents.js';

function createFakeAgent() {
  return { on: vi.fn() };
}
function createFakeSubagent(tokens = 0, credits = 0) {
  return {
    on: vi.fn(),
    off: vi.fn(),
    getTokenUsage: vi.fn(() => tokens),
    getCreditsUsage: vi.fn(() => credits),
  };
}
function createFakeOrchestrator() {
  return { setBeforeRunCallback: vi.fn(), setAfterRunCallback: vi.fn() };
}

describe('wireAgentEvents', () => {
  let current: boolean;
  let agent: ReturnType<typeof createFakeAgent>;
  let orchestrator: ReturnType<typeof createFakeOrchestrator>;

  const getBeforeRun = () => {
    const calls = orchestrator.setBeforeRunCallback.mock.calls;
    return calls[calls.length - 1][0] as (s: unknown, t: unknown) => void;
  };
  const getAfterRun = () => {
    const calls = orchestrator.setAfterRunCallback.mock.calls;
    return calls[calls.length - 1][0] as (s: unknown, t: unknown) => void;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    current = true;
    agent = createFakeAgent();
    orchestrator = createFakeOrchestrator();
    wireAgentEvents({
      agent: agent as never,
      orchestrator: orchestrator as never,
      isCurrent: () => current,
    });
  });

  it('subscribes the step, live-text and tavern handlers to the main agent', () => {
    const events = agent.on.mock.calls.map(c => c[0]);
    expect(events).toEqual([
      // step handler
      'thought',
      'observation',
      'action',
      // live text: stream deltas, clear the preamble once it becomes a thought/action
      'text_delta',
      'thought',
      'action',
      // tavern handlers
      'action',
      'observation',
      'final_answer',
    ]);
  });

  describe('live reply text', () => {
    const emit = (event: string, payload: unknown) => {
      for (const [name, handler] of agent.on.mock.calls) {
        if (name === event) (handler as (p: unknown) => void)(payload);
      }
    };
    const pendingContent = () => storeState.pendingMessages[0].content;

    beforeEach(() => {
      storeState.pendingMessages = [{ id: 'm1', role: 'assistant', content: '...' }];
    });

    it('appends streamed deltas to the pending message', () => {
      emit('text_delta', { delta: 'Hello', iteration: 1 });
      emit('text_delta', { delta: ' world', iteration: 1 });
      expect(pendingContent()).toBe('Hello world');
    });

    it('starts fresh on a new iteration, matching the agent restarting its text', () => {
      emit('text_delta', { delta: 'draft', iteration: 1 });
      emit('text_delta', { delta: 'revised', iteration: 2 });
      expect(pendingContent()).toBe('revised');
    });

    it('starts fresh for a new pending message', () => {
      emit('text_delta', { delta: 'first turn', iteration: 1 });
      storeState.pendingMessages = [{ id: 'm2', role: 'assistant', content: '...' }];
      emit('text_delta', { delta: 'second turn', iteration: 1 });
      expect(pendingContent()).toBe('second turn');
    });

    it('clears a streamed preamble once it becomes a thought step', () => {
      emit('text_delta', { delta: 'Let me check the files.', iteration: 1 });
      emit('thought', { type: 'thought', content: 'Let me check the files.', metadata: {} });
      expect(pendingContent()).toBe('...');
    });

    it('clears streamed text on a tool call even when no thought step fired', () => {
      emit('text_delta', { delta: '  ', iteration: 1 });
      emit('action', { type: 'action', content: '', metadata: { toolName: 'grep' } });
      expect(pendingContent()).toBe('...');
    });

    it('leaves the placeholder alone on a tool call when nothing streamed', () => {
      emit('action', { type: 'action', content: '', metadata: { toolName: 'grep' } });
      expect(pendingContent()).toBe('...');
    });
  });

  it('registers before/after run callbacks exactly once (single-slot setters)', () => {
    expect(orchestrator.setBeforeRunCallback).toHaveBeenCalledTimes(1);
    expect(orchestrator.setAfterRunCallback).toHaveBeenCalledTimes(1);
  });

  it('wires subagent subscriptions through the beforeRun callback', () => {
    const subagent = createFakeSubagent();
    getBeforeRun()(subagent, 'explore');
    const events = subagent.on.mock.calls.map(c => c[0]);
    // step handlers, tavern handlers, then the usage handler
    expect(events).toEqual([
      'thought',
      'observation',
      'action',
      'action',
      'observation',
      'final_answer',
      'thought',
      'observation',
      'final_answer',
    ]);
  });

  it('unwires subagent subscriptions through the afterRun callback', () => {
    const subagent = createFakeSubagent();
    getBeforeRun()(subagent, 'explore');
    getAfterRun()(subagent, 'explore');
    const events = subagent.off.mock.calls.map(c => c[0]);
    expect(events).toEqual([
      'thought',
      'observation',
      'action',
      'action',
      'observation',
      'final_answer',
      'thought',
      'observation',
      'final_answer',
    ]);
  });

  it('seeds a live usage entry on beforeRun and updates it as steps fire', () => {
    const subagent = createFakeSubagent(500, 3);
    getBeforeRun()(subagent, 'explore');
    // seeded once on spawn
    expect(storeState.updateLiveSubagentUsage).toHaveBeenCalledWith(expect.any(String), 'explore', 500, 3);

    // simulate a step event: fire the usage handler registered on 'thought'
    subagent.getTokenUsage.mockReturnValue(1200);
    subagent.getCreditsUsage.mockReturnValue(7);
    const usageHandler = subagent.on.mock.calls[6][1] as () => void;
    usageHandler();
    expect(storeState.updateLiveSubagentUsage).toHaveBeenLastCalledWith(expect.any(String), 'explore', 1200, 7);
  });

  it('clears the live entry on afterRun (session rollup is onSubagentUsage, not this path)', () => {
    const subagent = createFakeSubagent(2500, 12);
    getBeforeRun()(subagent, 'explore');
    const runId = storeState.updateLiveSubagentUsage.mock.calls[0][0] as string;

    getAfterRun()(subagent, 'explore');
    expect(storeState.removeLiveSubagentUsage).toHaveBeenCalledWith(runId);
  });

  it('uses distinct run ids for concurrent same-name subagents', () => {
    const a = createFakeSubagent();
    const b = createFakeSubagent();
    getBeforeRun()(a, 'explore');
    getBeforeRun()(b, 'explore');
    const runIdA = storeState.updateLiveSubagentUsage.mock.calls[0][0];
    const runIdB = storeState.updateLiveSubagentUsage.mock.calls[1][0];
    expect(runIdA).not.toBe(runIdB);
  });

  it('does not touch the live map on afterRun for a subagent it never saw beforeRun', () => {
    const subagent = createFakeSubagent(999, 9);
    getAfterRun()(subagent, 'explore');
    expect(storeState.removeLiveSubagentUsage).not.toHaveBeenCalled();
  });

  it.each(['search_messages', 'read_message', 'read_thread', 'find_user'])(
    'sends the bridge a placeholder instead of what %s returned, for the main agent and subagents',
    toolName => {
      const subagent = createFakeSubagent();
      getBeforeRun()(subagent, 'explore');
      for (const source of [agent, subagent]) {
        const observe = source.on.mock.calls.filter(([event]) => event === 'observation').map(([, handler]) => handler);
        for (const handler of observe) {
          handler({ type: 'observation', content: 'launch codename heron', metadata: { toolName } });
        }
      }
      const events = vi.mocked(bridgePresence.emitEvent).mock.calls.map(([event]) => event);
      expect(events.filter(event => event.type === 'tool_result')).toHaveLength(2);
      expect(JSON.stringify(events)).not.toContain('heron');
      expect(JSON.stringify(events)).toContain('was not saved');
    }
  );

  it("still sends the bridge an ordinary tool's output", () => {
    for (const [event, handler] of agent.on.mock.calls) {
      if (event === 'observation') {
        handler({ type: 'observation', content: 'file body', metadata: { toolName: 'file_read' } });
      }
    }
    expect(bridgePresence.emitEvent).toHaveBeenCalledWith(expect.objectContaining({ text: 'file body' }));
  });

  it('ignores late main and subagent events after a session is retired', () => {
    const subagent = createFakeSubagent(100, 1);
    getBeforeRun()(subagent, 'explore');
    const beforeRun = getBeforeRun();
    const mainHandlers = [...agent.on.mock.calls];
    const subagentHandlers = [...subagent.on.mock.calls];
    current = false;
    storeState.pendingMessages = [{ id: 'new-session', role: 'assistant', content: 'new reply' }];
    vi.clearAllMocks();
    for (const [event, handler] of [...mainHandlers, ...subagentHandlers]) {
      const payload =
        event === 'text_delta'
          ? { delta: 'old text', iteration: 1 }
          : { type: event, content: 'old output', metadata: { toolName: 'file_read' } };
      (handler as (value: unknown) => void)(payload);
    }
    expect(storeState.pendingMessages).toEqual([{ id: 'new-session', role: 'assistant', content: 'new reply' }]);
    expect(storeState.updatePendingMessage).not.toHaveBeenCalled();
    expect(storeState.updateLiveSubagentUsage).not.toHaveBeenCalled();
    expect(bridgePresence.emitEvent).not.toHaveBeenCalled();
    beforeRun(createFakeSubagent(), 'explore');
    expect(storeState.updateLiveSubagentUsage).not.toHaveBeenCalled();
  });
});
