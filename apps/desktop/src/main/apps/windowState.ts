import {
  DEFAULT_MAIN_WINDOW_PREFERENCES,
  parseMainWindowPreferences,
  type MainWindowPreferences,
  type WindowStateSink,
} from '../mainWindowState';
import { PreferenceFile } from '../preferenceFile';
import { parseAppSlotKey, type AppSlot } from './appSlot';
import { fitBoundsToDisplays, type WindowBounds, type WindowSize } from '../windowBounds';

export const APP_WINDOW_DEFAULT_SIZE: WindowSize = { width: 1024, height: 768 };
export const APP_WINDOW_MIN_SIZE: WindowSize = { width: 320, height: 240 };

type AppWindowStates = Record<string, MainWindowPreferences>;

function parseAppWindowStates(value: unknown): AppWindowStates {
  if (typeof value !== 'object' || value === null) return {};
  const states: AppWindowStates = {};
  for (const [key, state] of Object.entries(value)) {
    if (parseAppSlotKey(key)) states[key] = parseMainWindowPreferences(state);
  }
  return states;
}

/** Each app window's last bounds, in one file keyed by app slot (appSlot.ts). */
export class AppWindowStateStore {
  private readonly file: PreferenceFile<AppWindowStates>;

  constructor(filePath: string) {
    this.file = new PreferenceFile(filePath, parseAppWindowStates, 'APP WINDOWS');
  }

  async load(): Promise<void> {
    await this.file.load();
  }

  placement(
    slot: AppSlot,
    workAreas: readonly WindowBounds[]
  ): { bounds: WindowSize | WindowBounds; maximized: boolean } {
    const saved = this.file.current()[slot.key] ?? DEFAULT_MAIN_WINDOW_PREFERENCES;
    const fitted = fitBoundsToDisplays(saved.bounds, workAreas, APP_WINDOW_MIN_SIZE);
    return { bounds: fitted ?? APP_WINDOW_DEFAULT_SIZE, maximized: saved.maximized };
  }

  sinkFor(slot: AppSlot): WindowStateSink {
    return {
      update: patch => {
        const current = this.file.current()[slot.key] ?? DEFAULT_MAIN_WINDOW_PREFERENCES;
        return this.file.update({ [slot.key]: { ...current, ...patch } });
      },
    };
  }

  async forget(slot: AppSlot): Promise<void> {
    const remaining = Object.fromEntries(Object.entries(this.file.current()).filter(([key]) => key !== slot.key));
    await this.file.replace(remaining);
  }
}
