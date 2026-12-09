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
  if (setting.enabled) return 'Commands run sandboxed, so Approve for me asks less often.';
  return setting.explicit
    ? 'Off. Commands run with your full access.'
    : 'On by default in Approve for me; other modes keep it off until you turn it on here.';
}

/** What the switch shows: with no choice made it reads on, the default Approve for me applies. */
export function shellSandboxShownOn(setting: ShellSandboxSetting | null): boolean {
  return setting !== null && (setting.enabled || !setting.explicit);
}
