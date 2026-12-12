import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ipcMain } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IPC_CHANNELS } from '@shared/ipc';
import type { WhatsNewLaunchInfo } from '@shared/whatsNewNotes';
import { registerWhatsNew } from './whatsNew';
import { WhatsNewPreference, type WhatsNewMemory, type WhatsNewRecord } from './WhatsNewPreference';

vi.mock('electron', () => ({
  app: { isPackaged: true, getVersion: () => '1.0.0', getPath: () => '/tmp' },
  ipcMain: { handle: vi.fn() },
}));

vi.mock('electron-updater', () => ({
  autoUpdater: { setFeedURL: vi.fn(), on: vi.fn(), checkForUpdates: vi.fn(), downloadUpdate: vi.fn() },
}));

vi.mock('../windows', () => ({ appWindows: () => [] }));

type Handler = (event: unknown, ...args: unknown[]) => unknown;

function handlerFor(channel: string): Handler {
  const call = vi.mocked(ipcMain.handle).mock.calls.find(([name]) => name === channel);
  if (!call) throw new Error(`no handler registered for ${channel}`);
  return call[1] as Handler;
}

function memoryWith(initial: Partial<WhatsNewRecord> = {}): WhatsNewMemory & { record: WhatsNewRecord } {
  const record: WhatsNewRecord = { lastRunVersion: null, seenVersion: null, ...initial };
  return {
    record,
    read: vi.fn(async () => ({ ...record })),
    recordLastRun: vi.fn(async (version: string) => {
      record.lastRunVersion = version;
    }),
    recordSeen: vi.fn(async (version: string) => {
      record.seenVersion = version;
    }),
  };
}

async function scratchFile(): Promise<string> {
  return join(await mkdtemp(join(tmpdir(), 'b4m-whats-new-')), 'nested', 'last-run-version.json');
}

beforeEach(() => {
  vi.mocked(ipcMain.handle).mockClear();
});

describe('WhatsNewPreference', () => {
  it('reads an empty record before anything was written', async () => {
    expect(await new WhatsNewPreference(await scratchFile()).read()).toEqual({
      lastRunVersion: null,
      seenVersion: null,
    });
  });

  it('round-trips the last-run and seen versions in one file', async () => {
    const path = await scratchFile();
    const preference = new WhatsNewPreference(path);
    await Promise.all([preference.recordLastRun('0.3.0'), preference.recordSeen('0.3.0')]);

    expect(await new WhatsNewPreference(path).read()).toEqual({ lastRunVersion: '0.3.0', seenVersion: '0.3.0' });
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({ lastRunVersion: '0.3.0', seenVersion: '0.3.0' });
  });

  it('keeps the highest seen version', async () => {
    const path = await scratchFile();
    const preference = new WhatsNewPreference(path);
    await preference.recordSeen('0.4.0');
    await preference.recordSeen('0.3.0');
    expect((await preference.read()).seenVersion).toBe('0.4.0');
    await preference.recordSeen('0.5.0');
    expect((await preference.read()).seenVersion).toBe('0.5.0');
  });

  it('treats a corrupt or wrongly shaped file as empty', async () => {
    const path = join(await mkdtemp(join(tmpdir(), 'b4m-whats-new-')), 'last-run-version.json');
    await writeFile(path, '{not json');
    expect(await new WhatsNewPreference(path).read()).toEqual({ lastRunVersion: null, seenVersion: null });
    await writeFile(path, JSON.stringify({ lastRunVersion: 7, seenVersion: ' ' }));
    expect(await new WhatsNewPreference(path).read()).toEqual({ lastRunVersion: null, seenVersion: null });
  });
});

describe('registerWhatsNew', () => {
  const log = vi.fn();

  it('serves the previous launch, then records this one as last run', async () => {
    const memory = memoryWith({ lastRunVersion: '0.2.0', seenVersion: '0.1.0' });
    const launch = await registerWhatsNew({ memory, currentVersion: '0.3.0', log });

    expect(launch).toEqual({ currentVersion: '0.3.0', previousVersion: '0.2.0', seenVersion: '0.1.0' });
    await vi.waitFor(() => expect(memory.recordLastRun).toHaveBeenCalledWith('0.3.0'));
    expect(await handlerFor(IPC_CHANNELS.whatsNewGetLaunchInfo)({})).toEqual(launch);
  });

  it('reports no previous version on the first launch', async () => {
    const launch = await registerWhatsNew({ memory: memoryWith(), currentVersion: '0.3.0', log });
    expect(launch.previousVersion).toBeNull();
  });

  it('treats an unreadable record as a first launch and logs it', async () => {
    const memory = memoryWith();
    vi.mocked(memory.read).mockRejectedValueOnce(new Error('EACCES'));
    const launch = await registerWhatsNew({ memory, currentVersion: '0.3.0', log });
    expect(launch).toEqual({ currentVersion: '0.3.0', previousVersion: null, seenVersion: null });
    expect(log).toHaveBeenCalledWith(expect.stringContaining('EACCES'));
  });

  it('records a seen version and serves it to a later read in the same run', async () => {
    const memory = memoryWith({ lastRunVersion: '0.2.0' });
    await registerWhatsNew({ memory, currentVersion: '0.3.0', log });

    await handlerFor(IPC_CHANNELS.whatsNewMarkSeen)({}, '0.3.0');
    expect(memory.recordSeen).toHaveBeenCalledWith('0.3.0');
    const later = (await handlerFor(IPC_CHANNELS.whatsNewGetLaunchInfo)({})) as WhatsNewLaunchInfo;
    expect(later.seenVersion).toBe('0.3.0');
    expect(later.previousVersion).toBe('0.2.0');
  });

  it('ignores a seen version that is not a string', async () => {
    const memory = memoryWith();
    await registerWhatsNew({ memory, currentVersion: '0.3.0', log });
    await handlerFor(IPC_CHANNELS.whatsNewMarkSeen)({}, { version: '0.3.0' });
    expect(memory.recordSeen).not.toHaveBeenCalled();
  });
});

describe('registerUpdates what is new wiring', () => {
  afterEach(() => {
    vi.resetModules();
  });

  it('registers the launch info and records the running version as last run', async () => {
    const memory = memoryWith({ lastRunVersion: '0.9.0' });
    const { registerUpdates } = await import('./index');
    const { dispose } = registerUpdates({
      busy: () => ({ replying: 0, awaitingApproval: 0, background: 0 }),
      prepareQuit: async () => {},
      whatsNewMemory: memory,
    });
    dispose();

    const launch = (await handlerFor(IPC_CHANNELS.whatsNewGetLaunchInfo)({})) as WhatsNewLaunchInfo;
    expect(launch).toEqual({ currentVersion: '1.0.0', previousVersion: '0.9.0', seenVersion: null });
    await vi.waitFor(() => expect(memory.record.lastRunVersion).toBe('1.0.0'));
  });
});
