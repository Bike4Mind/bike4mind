import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { hostRequest, KNOWN_HOST_CAPABILITIES, type HostResponse } from '@shared/hostProtocol';
import type { AuthService } from '../auth/AuthService';

// registerChat as main calls it, with Electron stood in for: every call answers another stand-in,
// so the composition runs end to end and the test reads what reached the host runtime.
const state = vi.hoisted(() => ({ userData: '', runtimeOptions: [] as unknown[] }));

// The version module reads a global that only the electron-vite build defines.
vi.mock('../appVersion', () => ({ currentVersion: () => '0.0.0', currentVersionBasis: () => undefined }));

vi.mock('electron', () => {
  const standIn = (): unknown =>
    new Proxy(function standIn() {}, {
      get: (_target, property) => (property === 'then' ? undefined : standIn()),
      apply: () => standIn(),
    });
  const known: Record<string | symbol, unknown> = {
    getPath: () => state.userData,
    getName: () => 'Bike4Mind Test',
    getVersion: () => '0.0.0',
    isPackaged: false,
    on: () => undefined,
  };
  return {
    app: new Proxy(known, { get: (target, property) => (property in target ? target[property] : standIn()) }),
    ipcMain: { handle: () => undefined, on: () => undefined, removeHandler: () => undefined },
    BrowserWindow: { getAllWindows: () => [], getFocusedWindow: () => null },
    safeStorage: { isEncryptionAvailable: () => false, encryptString: standIn(), decryptString: standIn() },
    protocol: standIn(),
    net: standIn(),
    nativeImage: standIn(),
    shell: standIn(),
    clipboard: standIn(),
    dialog: standIn(),
    screen: standIn(),
    desktopCapturer: standIn(),
    session: standIn(),
    webContents: standIn(),
    WebContentsView: standIn(),
    Menu: standIn(),
    Notification: standIn(),
    powerMonitor: standIn(),
    systemPreferences: standIn(),
    default: standIn(),
  };
});

vi.mock('../../host/HostRuntime', async importOriginal => {
  const original = await importOriginal<typeof import('../../host/HostRuntime')>();
  class RecordingHostRuntime extends original.HostRuntime {
    constructor(options: ConstructorParameters<typeof original.HostRuntime>[0]) {
      state.runtimeOptions.push(options);
      super(options);
    }
  }
  return { ...original, HostRuntime: RecordingHostRuntime };
});

afterAll(async () => {
  if (state.userData) await rm(state.userData, { recursive: true, force: true });
});

const keys = (value: object | undefined) => Object.keys(value ?? {}).sort();

describe('registerChat composes the local host', () => {
  it('passes the runtime what it did before composeHost, and advertises every capability', async () => {
    state.userData = await mkdtemp(join(tmpdir(), 'register-chat-host-'));
    const { registerChat } = await import('./index');
    const auth = {
      getApiClient: () => null,
      getSessionBoundApiClient: () => null,
      getState: () => ({ status: 'signed-out', environment: { url: 'https://b4m.example.com' }, user: null }),
      onStateChanged: () => () => undefined,
    } as unknown as AuthService;

    const chat = registerChat(
      auth,
      { version: '1.2.3', onAuthStateChanged: () => () => undefined },
      {
        sessionClosed: () => undefined,
        releaseSessionTerminals: async () => () => undefined,
      }
    );

    expect(state.runtimeOptions).toHaveLength(1);
    const options = state.runtimeOptions[0] as {
      machine?: object;
      collaborators?: object;
      hooks?: object;
      environment: { appName: string };
    };
    // Recorded from registerChat before composeHost existed (on a Mac; elsewhere without the simulator).
    expect(keys(options.machine)).toEqual(
      [
        'browser',
        'clientTools',
        'model',
        'prepareImage',
        'screen',
        ...(process.platform === 'darwin' ? ['simulator'] : []),
      ].sort()
    );
    expect(keys(options.collaborators)).toEqual([
      'artifacts',
      'attachments',
      'capabilities',
      'composerDrafts',
      'discardUnsentWebNotebook',
      'history',
      'local',
      'marketing',
      'mcp',
      'media',
      'modelServerNames',
      'modelSettings',
      'models',
      'permissions',
      'pullRequests',
      'shareableUnderProtected',
      'sidebarSections',
      'skills',
      'spareWorktrees',
      'spawnLocation',
      'videoJobs',
    ]);
    expect((options.collaborators as { shareableUnderProtected?: string[] }).shareableUnderProtected).toEqual([
      join(state.userData, 'attachments'),
      join(state.userData, 'marketing'),
    ]);
    expect(keys(options.hooks)).toEqual(['releaseSessionTerminals', 'sessionClosed']);
    expect(options.environment.appName).toBe('Bike4Mind Test');

    const connection = chat.host.server.connect(() => undefined);
    const response: HostResponse = await connection.handle(hostRequest(1, 'host/info', undefined));
    if (!('result' in response)) throw new Error(`host/info failed: ${JSON.stringify(response)}`);
    expect((response.result as { capabilities: string[] }).capabilities).toEqual([...KNOWN_HOST_CAPABILITIES]);
    connection.close();
  }, 120_000);
});
