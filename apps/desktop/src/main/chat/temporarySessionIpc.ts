import type { IpcMain } from 'electron';
import { IPC_CHANNELS } from '@shared/ipc';

/** What the temporary-chat handlers need from main; kept apart from the IPC so they can be tested alone. */
export interface TemporarySessions {
  leaveTemporarySession: (sessionId: string) => Promise<boolean>;
  restoreTemporary: (sessionId: string) => boolean;
  commitTemporaryDeletion: (sessionId: string) => Promise<void>;
}

/** The renderer's ids are untrusted: anything but a string names no session. */
const idOf = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);

export function registerTemporarySessionIpc(ipc: Pick<IpcMain, 'handle'>, sessions: TemporarySessions): void {
  ipc.handle(IPC_CHANNELS.chatTemporaryLeave, async (_event, sessionId: unknown): Promise<boolean> => {
    const id = idOf(sessionId);
    return id ? sessions.leaveTemporarySession(id) : false;
  });
  ipc.handle(IPC_CHANNELS.chatTemporaryUndo, (_event, sessionId: unknown): boolean => {
    const id = idOf(sessionId);
    return id ? sessions.restoreTemporary(id) : false;
  });
  ipc.handle(IPC_CHANNELS.chatTemporaryCommit, async (_event, sessionId: unknown): Promise<void> => {
    const id = idOf(sessionId);
    if (id) await sessions.commitTemporaryDeletion(id);
  });
}
