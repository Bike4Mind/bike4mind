// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { LoopState } from '@shared/loop';

const host = vi.hoisted(() => ({ getLoop: vi.fn(), loopCommand: vi.fn() }));
const notifications = vi.hoisted(() => ({
  listener: null as null | ((params: { sessionId: string; state: unknown }, hostId: string) => void),
  unsubscribe: vi.fn(),
}));
const sessionEvents = vi.hoisted(() => ({ resync: null as null | (() => void) }));

vi.mock('../host/hostChat', () => ({ hostChat: host }));
vi.mock('../host/HostClient', () => ({
  hostClient: {
    onNotification: (_name: string, listener: NonNullable<typeof notifications.listener>) => {
      notifications.listener = listener;
      return notifications.unsubscribe;
    },
  },
}));
vi.mock('../host/sessionHost', () => ({
  useSessionHost: (sessionId: string | null) => (sessionId === 'r1' ? 'devbox' : 'local'),
  hostForSession: (sessionId: string) => (sessionId === 'r1' ? 'devbox' : 'local'),
}));
vi.mock('../host/useSessionEvents', () => ({
  useSessionEvents: (_sessionId: string | null, handlers: { resync?: () => void }) => {
    sessionEvents.resync = handlers.resync ?? null;
  },
}));

import { useLoop } from './LoopBar';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const loop = (sessionId: string, phase: LoopState['phase'] = 'scheduled'): LoopState => ({
  sessionId,
  prompt: '/review',
  intervalMs: 300_000,
  phase,
  nextRunAt: null,
});

let root: Root | null = null;

function Probe({ sessionId, onRender }: { sessionId: string | null; onRender(value: LoopState | null): void }) {
  onRender(useLoop(sessionId));
  return null;
}

async function mountHook(initial: string | null) {
  const result: { current: LoopState | null } = { current: null };
  root = createRoot(document.createElement('div'));
  const render = (sessionId: string | null) =>
    act(async () => {
      root?.render(<Probe sessionId={sessionId} onRender={value => (result.current = value)} />);
    });
  await render(initial);
  return { result, rerender: render };
}

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  host.getLoop.mockReset();
  notifications.listener = null;
  notifications.unsubscribe.mockReset();
  sessionEvents.resync = null;
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  vi.restoreAllMocks();
});

describe('useLoop', () => {
  it("reads the loop when the session opens and follows the host's pushes, to null once it stops", async () => {
    host.getLoop.mockResolvedValue(loop('s1'));
    const { result } = await mountHook('s1');
    expect(result.current?.phase).toBe('scheduled');

    act(() => notifications.listener?.({ sessionId: 's1', state: loop('s1', 'running') }, 'local'));
    expect(result.current?.phase).toBe('running');

    act(() => notifications.listener?.({ sessionId: 's1', state: null }, 'local'));
    expect(result.current).toBeNull();
  });

  it('ignores a push for another session or from another host', async () => {
    host.getLoop.mockResolvedValue(loop('s1'));
    const { result } = await mountHook('s1');

    act(() => notifications.listener?.({ sessionId: 's2', state: loop('s2', 'paused') }, 'local'));
    act(() => notifications.listener?.({ sessionId: 's1', state: loop('s1', 'paused') }, 'devbox'));

    expect(result.current?.phase).toBe('scheduled');
  });

  it('keeps a push that arrived while the first read was in flight', async () => {
    let resolveRead: (state: LoopState | null) => void = () => undefined;
    host.getLoop.mockReturnValue(new Promise<LoopState | null>(resolve => (resolveRead = resolve)));
    const { result } = await mountHook('s1');

    act(() => notifications.listener?.({ sessionId: 's1', state: loop('s1', 'running') }, 'local'));
    await act(async () => resolveRead(loop('s1', 'scheduled')));

    expect(result.current?.phase).toBe('running');
  });

  it('keeps what it shows when a read after a resync fails, and corrects it when one succeeds', async () => {
    host.getLoop
      .mockResolvedValueOnce(loop('s1'))
      .mockRejectedValueOnce(new Error('host gone'))
      .mockResolvedValueOnce(null);
    const { result } = await mountHook('s1');

    await act(async () => sessionEvents.resync?.());
    expect(result.current?.phase).toBe('scheduled');

    await act(async () => sessionEvents.resync?.());
    expect(result.current).toBeNull();
  });

  it("never shows another session's loop, whether or not its read succeeds", async () => {
    host.getLoop.mockResolvedValueOnce(loop('s1')).mockRejectedValueOnce(new Error('host gone'));
    const { result, rerender } = await mountHook('s1');
    expect(result.current?.sessionId).toBe('s1');

    await rerender('s2');

    expect(result.current).toBeNull();
  });

  it('reads nothing and listens to nothing without a session', async () => {
    const { result } = await mountHook(null);

    expect(host.getLoop).not.toHaveBeenCalled();
    expect(notifications.listener).toBeNull();
    expect(result.current).toBeNull();
  });

  it('reads from the host the session lives on', async () => {
    host.getLoop.mockResolvedValue(loop('r1'));
    const { result } = await mountHook('r1');

    act(() => notifications.listener?.({ sessionId: 'r1', state: loop('r1', 'waiting') }, 'devbox'));

    expect(result.current?.phase).toBe('waiting');
  });
});
