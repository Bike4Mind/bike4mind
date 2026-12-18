import type { IpcMain } from 'electron';
import { IPC_CHANNELS } from '@shared/ipc';
import { transcribeRequestSchema, type TranscribeResult } from '@shared/dictation';
import type { AuthService } from '../auth/AuthService';
import { openMicSettings, requestMicAccess } from './micAccess';
import { transcribeAudio } from './transcribeAudio';

/** The composer's dictation: the OS microphone gate, and transcription as the signed-in user. */
export function registerDictation(deps: { ipc: IpcMain; auth: AuthService }): void {
  const { ipc, auth } = deps;
  ipc.handle(IPC_CHANNELS.dictationRequestAccess, () => requestMicAccess());
  ipc.handle(IPC_CHANNELS.dictationOpenSettings, () => openMicSettings());
  ipc.handle(IPC_CHANNELS.dictationTranscribe, async (_event, raw: unknown): Promise<TranscribeResult> => {
    const request = transcribeRequestSchema.safeParse(raw);
    const api = auth.getSessionBoundApiClient();
    if (!request.success || !api) return { ok: false, reason: 'failed' };
    return transcribeAudio(api, request.data.audio);
  });
}
