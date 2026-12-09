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
  const save = useCallback(async (enabled: boolean) => {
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
  return setting.enabled
    ? 'Commands run sandboxed inside your shared folders and temp.'
    : 'Off. Commands run with your full access.';
}
