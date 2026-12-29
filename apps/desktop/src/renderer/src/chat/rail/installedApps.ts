import { useCallback, useEffect, useRef, useState } from 'react';
import type { AppCapabilityKind } from '@bike4mind/common';
import type {
  InstalledAppInstallResult,
  InstalledAppOpenResult,
  InstalledAppSummary,
  InstalledAppUninstallResult,
} from '@shared/installedApps';
import type { DesktopApi } from '@shared/ipc';

export type InstalledAppsApi = DesktopApi['installedApps'];

export interface InstalledApps {
  /** Apps still installed; a revoked record is one this device has already removed. */
  apps: InstalledAppSummary[];
  /**
   * The platform setting, for whether to show the Installed switch; one artifact's Install follows
   * useInstallAvailability. Existing apps are listed either way.
   */
  available: boolean;
  /** Changes whenever the server's answers may have: the account, sign-in, or a reload. */
  revision: string;
  api: InstalledAppsApi | undefined;
}

/** The installed apps of the signed-in account, kept current by the main process. */
export function useInstalledApps(
  api: InstalledAppsApi | undefined,
  accountKey: string,
  reload: number,
  signedIn: boolean
): InstalledApps {
  const latestApi = useRef(api);
  latestApi.current = api;
  const [apps, setApps] = useState<InstalledAppSummary[]>([]);
  const [available, setAvailable] = useState(false);
  const account = useRef(accountKey);

  const keep = useCallback((all: InstalledAppSummary[]) => setApps(all.filter(app => app.state !== 'revoked')), []);

  useEffect(() => {
    const current = latestApi.current;
    if (account.current !== accountKey || !signedIn) {
      account.current = accountKey;
      setApps([]);
      setAvailable(false);
    }
    if (!current || !signedIn) return;
    let live = true;
    let updates = 0;
    const unsubscribe = current.onChanged(snapshot => {
      updates += 1;
      if (live) keep(snapshot.apps);
    });
    // The cached list first, so the place is not empty while the server answers.
    const load = async () => {
      const beforeList = updates;
      try {
        const snapshot = await current.list();
        if (live && updates === beforeList) keep(snapshot.apps);
      } catch (error) {
        if (live) console.warn('Could not list cached installed apps', error);
      }
      if (!live) return;
      const beforeRefresh = updates;
      try {
        const snapshot = await current.refresh();
        if (live && updates === beforeRefresh) keep(snapshot.apps);
      } catch (error) {
        if (live) console.warn('Could not refresh installed apps', error);
      }
    };
    void load();
    current.available().then(
      value => live && setAvailable(value),
      () => live && setAvailable(false)
    );
    return () => {
      live = false;
      unsubscribe();
    };
  }, [accountKey, reload, signedIn, keep]);

  return { apps, available, revision: JSON.stringify([accountKey, signedIn, reload]), api };
}

/** Whether the server offers Install for this artifact (null: none to ask about); false until it answers. */
export function useInstallAvailability({ api, revision }: InstalledApps, artifactId: string | null): boolean {
  const latestApi = useRef(api);
  latestApi.current = api;
  const [answer, setAnswer] = useState<{ key: string; available: boolean } | null>(null);
  const key = artifactId === null ? null : JSON.stringify([revision, artifactId]);

  useEffect(() => {
    const current = latestApi.current;
    if (!current || artifactId === null || key === null) return;
    let live = true;
    current.available(artifactId).then(
      available => live && setAnswer({ key, available }),
      () => live && setAnswer({ key, available: false })
    );
    return () => {
      live = false;
    };
  }, [artifactId, key]);

  return answer !== null && answer.key === key && answer.available;
}

/** `html` and `react` are the artifact types the server can build into an app. */
export const isInstallableType = (type: string) => type === 'html' || type === 'react';

const CAPABILITY_LABEL: Record<AppCapabilityKind, string> = {
  notifications: 'Notifications',
  tray: 'Menu bar icon',
  global_shortcuts: 'Global shortcuts',
  always_on_top: 'Stay on top',
  llm: 'Use AI models',
  connectors: 'Use your connectors',
  run_programs: 'Run programs',
  file_system: 'Read and write files',
};

export const capabilityList = (kinds: AppCapabilityKind[]) => kinds.map(kind => CAPABILITY_LABEL[kind]).join(', ');

/** What an app with no grants can do; true of every app installed from this version. */
export const BROWSER_PERMISSIONS = [
  'Runs in its own window, like a web page.',
  'Cannot use the network, other programs or your Bike4Mind account.',
  'Can read only the files you choose or drop into it.',
  'Can save data on this computer (localStorage and IndexedDB; cookies do not work).',
];

/** Opens the app; answers what to tell the user when it did not open, else null. */
export async function openApp(api: InstalledAppsApi, appId: string): Promise<string | null> {
  const unavailable = { status: 'refused', refusal: { reason: 'unavailable', detail: '' } } as const;
  const result = await api.open(appId).catch(() => unavailable);
  return result.status === 'refused' ? openFailureText(result) : null;
}

export function installFailureText(result: Extract<InstalledAppInstallResult, { status: 'failed' }>): string {
  switch (result.reason) {
    case 'signed_out':
      return 'Sign in to install apps.';
    case 'offline':
      return 'Could not reach the server. Check your connection and try again.';
    case 'forbidden':
      return result.detail ?? 'You are not allowed to install this app.';
    case 'conflict':
      return result.detail ?? 'This artifact is already installed.';
    case 'not_found':
      return 'This version of the artifact could not be found.';
    case 'not_installable':
      return result.detail ?? 'This artifact cannot be installed as an app.';
    case 'rate_limited':
      return 'Too many installs in a row. Wait a minute and try again.';
    case 'unavailable':
      return 'Could not install the app. Try again later.';
  }
}

function openFailureText({ refusal }: Extract<InstalledAppOpenResult, { status: 'refused' }>): string {
  switch (refusal.reason) {
    case 'signed_out':
      return 'Sign in to open this app.';
    case 'offline':
      return 'You are offline. Installed apps need a connection to open.';
    case 'not_installed':
      return 'This app is no longer installed.';
    case 'revoked':
      return 'This app was removed and can no longer be opened.';
    case 'disabled':
      return 'This app is turned off.';
    case 'unsupported':
      return 'Update Bike4Mind to open this app.';
    case 'unverifiable':
      return 'This app failed its integrity check, so it was not opened.';
    case 'unavailable':
      return 'Could not open the app. Try again later.';
  }
}

export function uninstallFailureText({ reason }: Extract<InstalledAppUninstallResult, { status: 'failed' }>): string {
  switch (reason) {
    case 'signed_out':
      return 'Sign in to uninstall this app.';
    case 'offline':
      return 'You are offline. Try uninstalling again once connected.';
    case 'not_installed':
      return 'This app is no longer installed.';
    case 'unavailable':
      return 'Could not uninstall the app. Try again later.';
  }
}
