import { shell, systemPreferences } from 'electron';
import type { MicAccess } from '@shared/dictation';

/**
 * Where the OS stands on this app using the microphone, asking on macOS when it has not been
 * asked yet (the system prompt shows once; the usage string is in electron-builder.yml). Windows
 * has no prompt for a desktop app and only reports a switch the user turned off; Linux has no
 * gate. Read on every call: the user can change it in system settings at any time.
 */
export async function requestMicAccess(): Promise<MicAccess> {
  try {
    if (process.platform === 'darwin') {
      const status = systemPreferences.getMediaAccessStatus('microphone');
      if (status === 'granted') return 'granted';
      if (status !== 'not-determined') return 'denied';
      return (await systemPreferences.askForMediaAccess('microphone')) ? 'granted' : 'denied';
    }
    if (process.platform === 'win32') {
      return systemPreferences.getMediaAccessStatus('microphone') === 'denied' ? 'denied' : 'granted';
    }
    return 'granted';
  } catch {
    return 'denied';
  }
}

const SETTINGS_PAGES: Partial<Record<NodeJS.Platform, string>> = {
  darwin: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone',
  win32: 'ms-settings:privacy-microphone',
};

export async function openMicSettings(): Promise<void> {
  const page = SETTINGS_PAGES[process.platform];
  if (!page) return;
  try {
    await shell.openExternal(page);
  } catch {
    // The page is a convenience; the message beside the button names where to go.
  }
}
