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
vi.mock('../host/useSessionEvents', () => ({ useSessionEvents: () => undefined }));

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

  it('clears the previous session rows when the next session load fails', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    host.listBackgroundProcesses.mockResolvedValueOnce([info('a')]).mockRejectedValueOnce(new Error('unreachable'));
    host.readBackgroundOutput.mockResolvedValue('output of a');

    const { result, rerender } = await mountHook('s1');
    expect(result.current?.processes).toHaveLength(1);

    await rerender('s2');

    expect(result.current?.processes).toEqual([]);
  });
});
