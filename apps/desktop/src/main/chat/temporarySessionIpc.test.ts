import { IPC_CHANNELS } from '@shared/ipc';
import { describe, expect, it, vi } from 'vitest';
import { registerTemporarySessionIpc, type TemporarySessions } from './temporarySessionIpc';

type Handler = (event: unknown, sessionId: unknown) => unknown;

function register() {
  const handlers = new Map<string, Handler>();
  const sessions: TemporarySessions = {
    leaveTemporarySession: vi.fn(async () => true),
    restoreTemporary: vi.fn(() => true),
    commitTemporaryDeletion: vi.fn(async () => undefined),
  };
  registerTemporarySessionIpc(
    { handle: (channel: string, handler: Handler) => handlers.set(channel, handler) } as never,
    sessions
  );
  const call = (channel: string, id: unknown) => handlers.get(channel)?.(undefined, id);
  return { sessions, call };
}

describe('temporary session IPC', () => {
  it('passes a session id through to leave, undo and commit', async () => {
    const { sessions, call } = register();
    await expect(call(IPC_CHANNELS.chatTemporaryLeave, 's1')).resolves.toBe(true);
    expect(call(IPC_CHANNELS.chatTemporaryUndo, 's1')).toBe(true);
    await call(IPC_CHANNELS.chatTemporaryCommit, 's1');
    expect(sessions.leaveTemporarySession).toHaveBeenCalledWith('s1');
    expect(sessions.restoreTemporary).toHaveBeenCalledWith('s1');
    expect(sessions.commitTemporaryDeletion).toHaveBeenCalledWith('s1');
  });

  it('treats anything but a non-empty string as naming no session', async () => {
    const { sessions, call } = register();
    for (const bad of [undefined, null, 7, '', {}]) {
      await expect(call(IPC_CHANNELS.chatTemporaryLeave, bad)).resolves.toBe(false);
      expect(call(IPC_CHANNELS.chatTemporaryUndo, bad)).toBe(false);
      await call(IPC_CHANNELS.chatTemporaryCommit, bad);
    }
    expect(sessions.leaveTemporarySession).not.toHaveBeenCalled();
    expect(sessions.restoreTemporary).not.toHaveBeenCalled();
    expect(sessions.commitTemporaryDeletion).not.toHaveBeenCalled();
  });
});
