import { ipcMain } from 'electron';
import { z } from 'zod';
import { DesktopEvents } from '@bike4mind/common';
import { IPC_CHANNELS } from '@shared/ipc';
import { AMBIENT_GLOW_CHOICE_SOURCES } from '@shared/appearance';
import type { AuthState } from '@shared/auth';
import type { AuthService } from '../auth';
import { createMainLogger } from '../logger';
import { appWindows } from '../windows';

const choiceSchema = z.strictObject({ enabled: z.boolean(), source: z.enum(AMBIENT_GLOW_CHOICE_SOURCES) });

type ChoiceRecorderDeps = {
  getState: () => Pick<AuthState, 'status' | 'environment'>;
  getApiClient: () => { post(url: string, data?: unknown): Promise<unknown> } | null;
  warn: (message: string) => void;
};

/**
 * Send one Ambient glow choice to the hosted server's analytics. Self-hosted and custom servers,
 * local-model use and signed-out windows record nothing. Never throws: a lost event must not
 * disturb the setting it describes.
 */
export async function recordAmbientGlowChoice(deps: ChoiceRecorderDeps, input: unknown): Promise<void> {
  const choice = choiceSchema.safeParse(input);
  if (!choice.success) return;

  const state = deps.getState();
  if (state.status !== 'signed-in' || state.environment.preset !== 'hosted') return;

  const client = deps.getApiClient();
  if (!client) return;

  try {
    await client.post('/api/analytics/log-event', {
      type: DesktopEvents.AMBIENT_GLOW_CHOICE,
      metadata: choice.data,
    });
  } catch (error) {
    deps.warn(
      `[appearance] ambient glow choice not recorded: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

export function registerAmbientGlowAnalytics(auth: AuthService): void {
  const logger = createMainLogger(process.env.B4M_DESKTOP_VERBOSE === '1');
  ipcMain.handle(IPC_CHANNELS.appearanceRecordAmbientGlowChoice, (event, choice: unknown) => {
    if (!appWindows().some(window => window.webContents === event.sender)) return;
    return recordAmbientGlowChoice(
      {
        getState: () => auth.getState(),
        getApiClient: () => auth.getApiClient(),
        warn: message => logger.warn(message),
      },
      choice
    );
  });
}
