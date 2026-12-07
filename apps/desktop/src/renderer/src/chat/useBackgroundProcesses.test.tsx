// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { BackgroundProcessInfo } from '@shared/chat';

const host = vi.hoisted(() => ({
  listBackgroundProcesses: vi.fn(),
  readBackgroundOutput: vi.fn(),
}));

vi.mock('../host/hostChat', () => ({ hostChat: host }));
const events = vi.hoisted(() => ({
  handler: null as null | ((event: unknown) => void),
  resync: null as null | (() => void),
  emit(event: unknown) {
    events.handler?.(event);
  },
}));

vi.mock('../host/useSessionEvents', () => ({
  useSessionEvents: (
    _sessionId: string | null,
    handlers: { event?: (event: unknown) => void; resync?: () => void }
  ) => {
    events.handler = handlers.event ?? null;
    events.resync = handlers.resync ?? null;
  },
}));

import { useBackgroundProcesses, type BackgroundProcessesController } from './useBackgroundProcesses';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;

const info = (id: string): BackgroundProcessInfo =>
  ({ id, command: `cmd-${id}`, status: 'running' }) as BackgroundProcessInfo;

function Probe({ sessionId, onRender }: { sessionId: string; onRender(value: BackgroundProcessesController): void }) {
  onRender(useBackgroundProcesses(sessionId));
  return null;
}

async function mountHook(initialSessionId: string) {
  const result: { current: BackgroundProcessesController | null } = { current: null };
  root = createRoot(document.createElement('div'));
  const render = (sessionId: string) =>
    act(async () => {
      root?.render(<Probe sessionId={sessionId} onRender={value => (result.current = value)} />);
    });
  await render(initialSessionId);
  return { result, rerender: render };
}

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  vi.restoreAllMocks();
  host.listBackgroundProcesses.mockReset();
  host.readBackgroundOutput.mockReset();
});

describe('useBackgroundProcesses', () => {
  it('keeps the other rows when one output read fails', async () => {
    host.listBackgroundProcesses.mockResolvedValue([info('a'), info('b')]);
    host.readBackgroundOutput.mockImplementation(async (_session: string, id: string) => {
      if (id === 'a') throw new Error('processNotFound');
      return 'tail';
    });

    const { result } = await mountHook('s1');

    expect(result.current?.processes.map(entry => [entry.id, entry.output])).toEqual([
      ['a', ''],
      ['b', 'tail'],
    ]);
  });

  it('ignores a slow load for a session the panel has since left', async () => {
    let resolveFirst: (rows: BackgroundProcessInfo[]) => void = () => undefined;
    host.listBackgroundProcesses
      .mockReturnValueOnce(new Promise<BackgroundProcessInfo[]>(resolve => (resolveFirst = resolve)))
      .mockResolvedValueOnce([]);
    host.readBackgroundOutput.mockResolvedValue('output of a');

    const { result, rerender } = await mountHook('s1');
    await rerender('s2');
    await act(async () => resolveFirst([info('a')]));

    expect(result.current?.processes).toEqual([]);
  });

  it('keeps a row a live status event added while the load was in flight', async () => {
    let resolveList: (rows: BackgroundProcessInfo[]) => void = () => undefined;
    host.listBackgroundProcesses.mockReturnValueOnce(
      new Promise<BackgroundProcessInfo[]>(resolve => (resolveList = resolve))
    );
    host.readBackgroundOutput.mockResolvedValue('tail');

    const { result } = await mountHook('s1');
    act(() => events.emit({ type: 'background-status', sessionId: 's1', process: info('live') }));
    await act(async () => resolveList([info('a')]));

    expect(result.current?.processes.map(entry => entry.id).sort()).toEqual(['a', 'live']);
  });

  it('drops a row the host no longer lists after a resync', async () => {
    host.listBackgroundProcesses.mockResolvedValueOnce([info('a'), info('b')]).mockResolvedValueOnce([info('a')]);
    host.readBackgroundOutput.mockResolvedValue('tail');

    const { result } = await mountHook('s1');
    expect(result.current?.processes.map(entry => entry.id)).toEqual(['a', 'b']);

    await act(async () => events.resync?.());

    expect(result.current?.processes.map(entry => entry.id)).toEqual(['a']);
  });
});
