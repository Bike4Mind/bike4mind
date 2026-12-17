// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { agentFixture, snapshotFixture, viewAgentFixture, createThemedMount, el, query } from './testUtils';
import { Transit } from './Transit';
import { transitPhase } from './transitPhase';
import { toViewSnapshot } from './viewSnapshot';

const themed = createThemedMount();
const onAction = vi.fn();

afterEach(() => {
  themed.unmount();
  onAction.mockReset();
});

const stopOf = (id: string) =>
  el(`orchestrator-transit-agent-${id}`).closest<HTMLElement>('[data-testid^="orchestrator-transit-stop-"]');
const render = (agents: Parameters<typeof snapshotFixture>[0], root?: Parameters<typeof snapshotFixture>[1]) =>
  themed.render(<Transit snapshot={snapshotFixture(agents, root)} onAction={onAction} />);

describe('Transit', () => {
  it('draws the five stops in order', async () => {
    await render([]);
    const stops = Array.from(document.querySelectorAll<HTMLElement>('[data-testid^="orchestrator-transit-stop-"]')).map(
      stop => stop.dataset.testid?.replace('orchestrator-transit-stop-', '')
    );
    expect(stops).toEqual(['waiting', 'planning', 'working', 'reviewing', 'done']);
  });

  it('places each state at its stop', async () => {
    await render([
      viewAgentFixture('ask', 'needs-you'),
      viewAgentFixture('idle', 'idle'),
      viewAgentFixture('plan', 'working', { now: 'Thinking' }),
      viewAgentFixture('work', 'working', { now: 'Editing a.ts' }),
      viewAgentFixture('rev', 'working', { now: 'Running pnpm', verifying: true }),
      viewAgentFixture('unknown', 'working', { now: 'Frobnicating' }),
      viewAgentFixture('fin', 'done'),
    ]);
    expect(stopOf('ask')?.dataset.testid).toBe('orchestrator-transit-stop-waiting');
    expect(stopOf('idle')?.dataset.testid).toBe('orchestrator-transit-stop-waiting');
    expect(stopOf('unknown')?.dataset.testid).toBe('orchestrator-transit-stop-waiting');
    expect(stopOf('plan')?.dataset.testid).toBe('orchestrator-transit-stop-planning');
    expect(stopOf('work')?.dataset.testid).toBe('orchestrator-transit-stop-working');
    expect(stopOf('rev')?.dataset.testid).toBe('orchestrator-transit-stop-reviewing');
    expect(stopOf('fin')?.dataset.testid).toBe('orchestrator-transit-stop-done');
  });

  it('puts failed and stopped agents off the line, in their state colour', async () => {
    await render([viewAgentFixture('bad', 'failed', { now: 'Hit the limit' }), viewAgentFixture('halt', 'stopped')]);
    const off = el('orchestrator-transit-off-line');
    expect(off.contains(el('orchestrator-transit-agent-bad'))).toBe(true);
    expect(off.contains(el('orchestrator-transit-agent-halt'))).toBe(true);
    expect(stopOf('bad')).toBeNull();
    const dot = (id: string) =>
      el(`orchestrator-transit-agent-${id}`).querySelector('[data-testid="orchestrator-transit-dot"]');
    expect(dot('bad')?.getAttribute('data-color')).toBe('danger');
    expect(dot('halt')?.getAttribute('data-color')).toBe('neutral');
  });

  it('shows the pending question for an agent that needs the user, and opens agents', async () => {
    await render([viewAgentFixture('ask', 'needs-you')], 'needs-you');
    expect(el('orchestrator-transit-agent-ask').textContent).toContain('Question from ask?');
    act(() => el('orchestrator-transit-agent-ask').click());
    expect(onAction).toHaveBeenCalledWith({ kind: 'open-agent', agentId: 'ask' });
    act(() => el('orchestrator-transit-agent-root').click());
    expect(onAction).toHaveBeenCalledWith({ kind: 'open-root' });
  });

  it('has no off-line area when everyone is on the line', async () => {
    await render([viewAgentFixture('a', 'done')], 'working');
    expect(query('orchestrator-transit-off-line')).toBeNull();
    expect(query('orchestrator-transit-agent-root')).toBeNull();
  });

  it('says so when there are no agents', async () => {
    await render([], 'idle');
    expect(el('orchestrator-transit-empty').textContent).toBe('No agents yet');
  });
});

describe('transitPhase', () => {
  describe('transitPhase', () => {
    it.each([
      ['done', 'done'],
      ['failed', 'off-line'],
      ['stopped', 'off-line'],
      ['needs-you', 'waiting'],
      ['idle', 'waiting'],
    ] as const)('puts a %s agent at %s whatever its text says', (state, expected) => {
      expect(transitPhase(state)).toBe(expected);
      expect(transitPhase(state, 'file_edit a.ts')).toBe(expected);
    });

    it.each([
      ['Thinking', 'planning'],
      ['Planning the change', 'planning'],
      ['Editing app.ts', 'working'],
      ['Writing app.ts', 'working'],
      ['Reading README.md', 'working'],
      ['Running pnpm build', 'working'],
      ['Searching for useState', 'working'],
      ['Writing a reply', 'working'],
      ['Preparing to edit a file', 'working'],
      ['Running pnpm test', 'working'],
      ['Editing check.ts', 'working'],
      ['Reading lint.config.ts', 'working'],
      ['Writing test.ts', 'working'],
      ['Suggesting a session', 'working'],
      ['Running an agent: Run the tests', 'working'],
    ] as const)('reads a working agent doing "%s" as %s', (text, expected) => {
      expect(transitPhase('working', text)).toBe(expected);
    });

    it('puts a verifying agent at Reviewing whatever its shortened text says', () => {
      expect(transitPhase('working', 'Running pnpm', true)).toBe('reviewing');
      expect(transitPhase('needs-you', 'Running pnpm', true)).toBe('waiting');
    });

    it.each([
      ['bash_execute', 'pnpm --filter api test', 'reviewing'],
      ['bash_execute', 'cd /repo && pnpm exec tsc --noEmit', 'reviewing'],
      ['bash_background', 'pnpm --filter web lint', 'reviewing'],
      ['bash_execute', 'pnpm --filter api build', 'working'],
      ['file_read', 'check.ts', 'working'],
      ['file_edit', 'test.ts', 'working'],
    ] as const)('places a %s of %j at %s from the raw call', (tool, detail, expected) => {
      const [view] = toViewSnapshot(
        'root',
        [agentFixture('a', 'working', { activity: { kind: 'tool', tool, detail } })],
        {}
      ).agents;
      expect(transitPhase(view.state, view.now, view.verifying)).toBe(expected);
    });

    it.each([undefined, '', '   ', 'Waiting on the model', 'Starting up', 'Frobnicating'])(
      'sends a working agent with unknown activity %j to Waiting',
      text => {
        expect(transitPhase('working', text)).toBe('waiting');
      }
    );
  });
});
