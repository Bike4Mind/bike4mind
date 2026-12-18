import { useCallback, useEffect, useState } from 'react';
import type { ShellSandboxSetting } from '@shared/chat';

/** Loaded from main, which owns the value; null while loading or when this machine has no sandbox. */
export function useShellSandbox() {
  const [setting, setSetting] = useState<ShellSandboxSetting | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void window.b4m.chat
      .getShellSandbox()
      .then(next => {
        if (live) setSetting(next);
      })
      .catch(err => {
        if (live) setError(`Could not load this setting. ${String(err)}`);
      });
    return () => {
      live = false;
    };
  }, []);
  const save = useCallback(async (enabled: boolean | null) => {
    setError(null);
    try {
      setSetting(await window.b4m.chat.setShellSandbox(enabled));
    } catch (err) {
      setError(`Could not save this setting. ${String(err)}`);
    }
  }, []);
  return [setting, save, error] as const;
}

export function shellSandboxSummary(setting: ShellSandboxSetting | null): string {
  if (setting === null) return 'Loading';
  if (!setting.available) return 'Not available on this computer.';
  if (setting.enabled) return 'On. Commands run sandboxed, so Approve for me asks less often.';
  return setting.explicit
    ? 'Off. Commands run with your full access.'
    : 'Default: on in Approve for me, off in other modes.';
}

export type ShellSandboxChoice = 'default' | 'on' | 'off';

export const SHELL_SANDBOX_CHOICES: readonly { value: ShellSandboxChoice; label: string }[] = [
  { value: 'default', label: 'Default (on in Approve for me)' },
  { value: 'on', label: 'On' },
  { value: 'off', label: 'Off' },
];

export function shellSandboxChoice(setting: ShellSandboxSetting | null): ShellSandboxChoice {
  if (setting === null || !setting.explicit) return 'default';
  return setting.enabled ? 'on' : 'off';
}

/** What a choice stores: `null` clears the stored value so the default applies. */
export function shellSandboxStored(choice: ShellSandboxChoice): boolean | null {
  return choice === 'default' ? null : choice === 'on';
}
