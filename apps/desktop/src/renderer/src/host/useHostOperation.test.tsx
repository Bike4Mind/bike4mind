// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { HostInstallFailure } from '@shared/hostConnection';
import { createHostOperations, useHostOperation, type HostOperation, type HostOperations } from './hostOperations';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let status = 'disconnected';
vi.mock('./hostRegistry', () => ({
  hostRegistry: {},
  useHostEntries: () => [{ hostId: 'h', state: { status } }],
}));

const failure: HostInstallFailure = { kind: 'installFailed', detail: 'busy', stderrTail: '' };
let root: Root | null = null;

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  status = 'disconnected';
});

function mount(operations: HostOperations) {
  const seen: { current: HostOperation } = { current: { status: 'idle' } };
  const Probe = () => {
    seen.current = useHostOperation('h', operations);
    return null;
  };
  root = createRoot(document.createElement('div'));
  const render = () => act(() => root?.render(<Probe />));
  render();
  return { seen, render };
}

async function failedOperations(kind: 'uninstall' | 'install') {
  const failed = { status: 'failed', failure } as const;
  const operations = createHostOperations(() => ({
    install: async () => failed,
    update: async () => failed,
    uninstall: async () => failed,
    onInstallProgress: () => () => undefined,
  }));
  await (kind === 'uninstall' ? operations.uninstall('h', false) : operations.install('h'));
  return operations;
}

describe('useHostOperation', () => {
  it('keeps a failed uninstall on screen when the host connects', async () => {
    const { seen, render } = mount(await failedOperations('uninstall'));
    expect(seen.current).toMatchObject({ status: 'failed', kind: 'uninstall' });
    status = 'connected';
    render();
    expect(seen.current).toMatchObject({ status: 'failed', kind: 'uninstall' });
  });

  it('drops a failed install once the host connects', async () => {
    const { seen, render } = mount(await failedOperations('install'));
    expect(seen.current).toMatchObject({ status: 'failed', kind: 'install' });
    status = 'connected';
    render();
    expect(seen.current).toEqual({ status: 'idle' });
  });
});
