// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { SshAliasEntry } from '@shared/hostConnection';
import { useSshAliases } from './useSshAliases';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Reading = ReturnType<typeof useSshAliases>;

let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  vi.restoreAllMocks();
});

function Probe({ onRender }: { onRender(value: Reading): void }) {
  onRender(useSshAliases([]));
  return null;
}

async function mount(sshAliases: () => Promise<SshAliasEntry[]>) {
  Object.assign(window, { b4m: { host: { sshAliases } } });
  const result: { current: Reading } = { current: { aliases: null, error: null } };
  root = createRoot(document.createElement('div'));
  await act(async () => root?.render(<Probe onRender={value => (result.current = value)} />));
  return result;
}

const focus = () => act(async () => void window.dispatchEvent(new Event('focus')));

describe('useSshAliases', () => {
  it('reads the SSH config again on window focus and shows the new aliases', async () => {
    const sshAliases = vi
      .fn<() => Promise<SshAliasEntry[]>>()
      .mockResolvedValueOnce([{ alias: 'gpu', hostId: null }])
      .mockResolvedValueOnce([
        { alias: 'gpu', hostId: null },
        { alias: 'qa-refresh-test', hostId: null },
      ]);
    const result = await mount(sshAliases);
    expect(result.current.aliases?.map(entry => entry.alias)).toEqual(['gpu']);

    await focus();

    expect(sshAliases).toHaveBeenCalledTimes(2);
    expect(result.current.aliases?.map(entry => entry.alias)).toEqual(['gpu', 'qa-refresh-test']);
  });

  it('keeps the last aliases and reports the error when a re-read fails, then clears it on the next good read', async () => {
    const sshAliases = vi
      .fn<() => Promise<SshAliasEntry[]>>()
      .mockResolvedValueOnce([{ alias: 'gpu', hostId: null }])
      .mockRejectedValueOnce(new Error('Bad config line'))
      .mockResolvedValueOnce([]);
    const result = await mount(sshAliases);

    await focus();
    expect(result.current.aliases?.map(entry => entry.alias)).toEqual(['gpu']);
    expect(result.current.error).toBe('Could not read your SSH config. Bad config line');

    await focus();
    expect(result.current.aliases).toEqual([]);
    expect(result.current.error).toBeNull();
  });

  it('stops listening for focus once unmounted', async () => {
    const added = vi.spyOn(window, 'addEventListener');
    const removed = vi.spyOn(window, 'removeEventListener');
    await mount(vi.fn<() => Promise<SshAliasEntry[]>>().mockResolvedValue([]));
    const listener = added.mock.calls.find(([type]) => type === 'focus')?.[1];
    expect(listener).toBeDefined();

    act(() => root?.unmount());
    root = null;

    expect(removed).toHaveBeenCalledWith('focus', listener);
  });
});
