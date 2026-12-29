import { afterEach, expect, it, vi } from 'vitest';
import { createStudioDiagnostics } from './StudioDiagnostics';
import { StudioJobScheduler } from './StudioJobScheduler';

afterEach(() => vi.useRealTimers());
it('recovers one workspace without a pane and stops at account changes and disposal', async () => {
  vi.useFakeTimers();
  let scope: string | null = 'first';
  const recover = vi.fn(async () => undefined);
  const changed = vi.fn();
  const scheduler = new StudioJobScheduler({
    scope: () => scope,
    cleanup: async () => undefined,
    unsettled: async () => ['family'],
    sessions: async () => [{ id: 'parent' }, { id: 'child' }],
    workspace: async () => ({ workspaceId: 'family' }),
    recover,
    changed,
  });
  scheduler.start();
  await vi.advanceTimersByTimeAsync(1);
  expect(recover).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(5000);
  expect(recover).toHaveBeenCalledTimes(2);
  scope = null;
  await vi.advanceTimersByTimeAsync(30_000);
  expect(recover).toHaveBeenCalledTimes(2);
  scheduler.dispose();
  scope = 'second';
  await vi.advanceTimersByTimeAsync(30_000);
  expect(recover).toHaveBeenCalledTimes(2);
});

it('continues to a healthy workspace when another cannot be resolved, with bounded diagnostics', async () => {
  vi.useFakeTimers();
  const logger = { warn: vi.fn() };
  const recover = vi.fn(async () => undefined);
  const scheduler = new StudioJobScheduler({
    diagnostic: createStudioDiagnostics(logger),
    scope: () => 'account',
    cleanup: async () => undefined,
    unsettled: async () => ['healthy-family'],
    sessions: async () => [{ id: 'broken-session' }, { id: 'healthy-session' }],
    workspace: async id => {
      if (id === 'broken-session') throw new Error('private prompt TOKEN https://signed.test/secret');
      return { workspaceId: 'healthy-family' };
    },
    recover,
    changed: vi.fn(),
  });
  try {
    await scheduler.tick();
    expect(recover).toHaveBeenCalledExactlyOnceWith('healthy-session');
    const diagnostics = JSON.stringify(logger.warn.mock.calls);
    expect(diagnostics).toContain('scheduler-workspace');
    for (const secret of ['broken-session', 'private prompt', 'TOKEN', 'signed.test'])
      expect(diagnostics).not.toContain(secret);
  } finally {
    scheduler.dispose();
  }
});

function setup(unsettled: () => string[]) {
  vi.useFakeTimers();
  const deps = {
    scope: () => 'account',
    cleanup: vi.fn(async () => undefined),
    unsettled: vi.fn(async () => unsettled()),
    sessions: vi.fn(async () => [{ id: 'plain-chat' }, { id: 'studio-chat' }, { id: 'older-chat' }]),
    workspace: vi.fn(async (id: string) => ({ workspaceId: id })),
    recover: vi.fn(async () => undefined),
    changed: vi.fn(),
  };
  return { deps, scheduler: new StudioJobScheduler(deps) };
}

it('never lists or resolves chats while no workspace has an unsettled job, but still cleans up', async () => {
  const { deps, scheduler } = setup(() => []);
  scheduler.start();
  await vi.advanceTimersByTimeAsync(60_000);
  scheduler.dispose();
  expect(deps.unsettled.mock.calls.length).toBeGreaterThan(10);
  expect(deps.cleanup).toHaveBeenCalledTimes(deps.unsettled.mock.calls.length);
  for (const idle of [deps.sessions, deps.workspace, deps.recover, deps.changed]) expect(idle).not.toHaveBeenCalled();
});

it('recovers only the unsettled workspace and stops resolving chats once it is found', async () => {
  const { deps, scheduler } = setup(() => ['studio-chat']);
  await scheduler.tick();
  scheduler.dispose();
  expect(deps.recover).toHaveBeenCalledExactlyOnceWith('studio-chat');
  expect(deps.changed).toHaveBeenCalledExactlyOnceWith('studio-chat', 'studio-chat');
  expect(deps.workspace.mock.calls.map(([id]) => id)).toEqual(['plain-chat', 'studio-chat']);
});

it('recovers a new job promptly after the earlier ones in its workspace settled', async () => {
  let unsettled = ['studio-chat'];
  const { deps, scheduler } = setup(() => unsettled);
  scheduler.start();
  await vi.advanceTimersByTimeAsync(120_000);
  unsettled = [];
  await vi.advanceTimersByTimeAsync(5_000);
  const before = deps.recover.mock.calls.length;
  unsettled = ['studio-chat'];
  await vi.advanceTimersByTimeAsync(5_000);
  scheduler.dispose();
  expect(deps.recover).toHaveBeenCalledTimes(before + 1);
});

it('backs off when no remaining chat owns the unsettled workspace', async () => {
  const { deps, scheduler } = setup(() => ['orphan']);
  scheduler.start();
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  scheduler.dispose();
  expect(deps.recover).not.toHaveBeenCalled();
  expect(deps.sessions.mock.calls.length).toBeLessThan(10);
});
