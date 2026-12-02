import { isAppId, type AppId } from '@bike4mind/common';
import {
  DEFAULT_MAIN_WINDOW_PREFERENCES,
  parseMainWindowPreferences,
  type MainWindowPreferences,
  type WindowStateSink,
} from '../mainWindowState';
import { PreferenceFile } from '../preferenceFile';
import { fitBoundsToDisplays, type WindowBounds, type WindowSize } from '../windowBounds';

export const APP_WINDOW_DEFAULT_SIZE: WindowSize = { width: 1024, height: 768 };
export const APP_WINDOW_MIN_SIZE: WindowSize = { width: 320, height: 240 };

type AppWindowStates = Record<string, MainWindowPreferences>;

function parseAppWindowStates(value: unknown): AppWindowStates {
  if (typeof value !== 'object' || value === null) return {};
  const states: AppWindowStates = {};
  for (const [appId, state] of Object.entries(value)) {
    if (isAppId(appId)) states[appId] = parseMainWindowPreferences(state);
  }
  return states;
}

/** Each app window's last bounds, in one file keyed by app id. */
export class AppWindowStateStore {
  private readonly file: PreferenceFile<AppWindowStates>;

  constructor(filePath: string) {
    this.file = new PreferenceFile(filePath, parseAppWindowStates, 'APP WINDOWS');
  }

  async load(): Promise<void> {
    await this.file.load();
  }

  placement(
    appId: AppId,
    workAreas: readonly WindowBounds[]
  ): { bounds: WindowSize | WindowBounds; maximized: boolean } {
    const saved = this.file.current()[appId] ?? DEFAULT_MAIN_WINDOW_PREFERENCES;
    const fitted = fitBoundsToDisplays(saved.bounds, workAreas, APP_WINDOW_MIN_SIZE);
    return { bounds: fitted ?? APP_WINDOW_DEFAULT_SIZE, maximized: saved.maximized };
  }

  sinkFor(appId: AppId): WindowStateSink {
    return {
      update: patch => {
        const current = this.file.current()[appId] ?? DEFAULT_MAIN_WINDOW_PREFERENCES;
        return this.file.update({ [appId]: { ...current, ...patch } });
      },
    };
  }

  async forget(appId: AppId): Promise<void> {
    const remaining = Object.fromEntries(Object.entries(this.file.current()).filter(([id]) => id !== appId));
    await this.file.replace(remaining);
  }
}
