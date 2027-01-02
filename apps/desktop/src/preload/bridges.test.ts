import { beforeEach, describe, expect, it, vi } from 'vitest';
import { IPC_CHANNELS } from '@shared/ipc';

const exposed = vi.hoisted(() => new Map<string, unknown>());
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: (key: string, api: unknown) => exposed.set(key, api) },
  ipcRenderer: { invoke: vi.fn(), on: vi.fn(), removeListener: vi.fn() },
}));

beforeEach(() => {
  exposed.clear();
  vi.resetModules();
});

describe('the mini Tavern preload', () => {
  it('spells each channel exactly as IPC_CHANNELS does', async () => {
    const { MINI_CHANNELS } = await import('./mini');
    for (const [name, channel] of Object.entries(MINI_CHANNELS)) {
      expect(IPC_CHANNELS[name as keyof typeof IPC_CHANNELS]).toBe(channel);
    }
  });

  it('exposes only the narrow b4mMini bridge', async () => {
    await import('./mini');
    expect([...exposed.keys()]).toEqual(['b4mMini']);
    expect(Object.keys(exposed.get('b4mMini') as object).sort()).toEqual([
      'close',
      'focusAgent',
      'getSnapshot',
      'onSnapshot',
      'respond',
    ]);
  });
});

describe('the Orchestrate mini window preload', () => {
  it('spells each channel exactly as IPC_CHANNELS does', async () => {
    const { ORCHESTRATE_MINI_CHANNELS } = await import('./orchestrateMini');
    for (const [name, channel] of Object.entries(ORCHESTRATE_MINI_CHANNELS)) {
      expect(IPC_CHANNELS[name as keyof typeof IPC_CHANNELS]).toBe(channel);
    }
  });

  it('exposes only the narrow b4mOrchestrateMini bridge, with nothing that answers or approves', async () => {
    await import('./orchestrateMini');
    expect([...exposed.keys()]).toEqual(['b4mOrchestrateMini']);
    expect(Object.keys(exposed.get('b4mOrchestrateMini') as object).sort()).toEqual([
      'close',
      'focus',
      'getSnapshot',
      'onSnapshot',
    ]);
  });
});

describe('the local export window preload', () => {
  it('spells each channel exactly as IPC_CHANNELS does', async () => {
    const { PRODUCTION_EXPORT_CHANNELS } = await import('./productionExport');
    for (const [name, channel] of Object.entries(PRODUCTION_EXPORT_CHANNELS)) {
      expect(IPC_CHANNELS[name as keyof typeof IPC_CHANNELS]).toBe(channel);
    }
  });

  it('exposes only the narrow b4mProductionExport bridge', async () => {
    await import('./productionExport');
    expect([...exposed.keys()]).toEqual(['b4mProductionExport']);
    expect(Object.keys(exposed.get('b4mProductionExport') as object).sort()).toEqual([
      'finish',
      'job',
      'progress',
      'read',
      'write',
    ]);
  });
});

describe('the main preload Town bridge', () => {
  it('exposes only the channels the page needs and unsubscribes its pushes', async () => {
    await import('./index');
    const { ipcRenderer } = await import('electron');
    vi.mocked(ipcRenderer.invoke).mockClear();
    const town = (exposed.get('b4m') as { town: Record<string, (...args: unknown[]) => unknown> }).town;
    expect(Object.keys(town).sort()).toEqual([
      'availability',
      'download',
      'onChord',
      'onLive',
      'openExternal',
      'portrait',
      'prepare',
      'request',
      'setVisible',
    ]);
    const request = { method: 'GET', path: '/api/agents' };
    await town.availability();
    await town.prepare();
    await town.download('offer');
    await town.request('view', request);
    await town.portrait('view', 'sam');
    await town.openExternal('view', 'https://example.com/');
    await town.setVisible('view', true);
    expect(vi.mocked(ipcRenderer.invoke).mock.calls).toEqual([
      [IPC_CHANNELS.townAvailability],
      [IPC_CHANNELS.townPrepare],
      [IPC_CHANNELS.townDownload, 'offer'],
      [IPC_CHANNELS.townRequest, 'view', request],
      [IPC_CHANNELS.townPortrait, 'view', 'sam'],
      [IPC_CHANNELS.townOpenExternal, 'view', 'https://example.com/'],
      [IPC_CHANNELS.townSetVisible, 'view', true],
    ]);
    for (const [name, channel] of [
      ['onLive', IPC_CHANNELS.townLive],
      ['onChord', IPC_CHANNELS.townChord],
    ]) {
      const listener = vi.fn();
      const unsubscribe = town[name](listener) as () => void;
      const [subscribed, handler] = vi.mocked(ipcRenderer.on).mock.calls.at(-1)!;
      expect(subscribed).toBe(channel);
      const args = name === 'onLive' ? ['view', 'pushed'] : ['pushed'];
      (handler as (event: unknown, ...payload: unknown[]) => void)({}, ...args);
      expect(listener).toHaveBeenCalledWith(...args);
      unsubscribe();
      expect(ipcRenderer.removeListener).toHaveBeenCalledWith(channel, handler);
    }
  });
});

describe('the main preload Bob bridge', () => {
  it('sends each Bob method on its own channel and unsubscribes run changes', async () => {
    await import('./index');
    const { ipcRenderer } = await import('electron');
    const bob = (exposed.get('b4m') as { bob: Record<string, (...args: unknown[]) => unknown> }).bob;
    expect(Object.keys(bob).sort()).toEqual([
      'availability',
      'classify',
      'compareCandidates',
      'compareRead',
      'compareStart',
      'compareUnwatch',
      'compareWatch',
      'cookies',
      'deletePanel',
      'deleteReader',
      'deleteRun',
      'downloadReport',
      'history',
      'onComparisonChanged',
      'onRunChanged',
      'panels',
      'publishComparison',
      'publishReport',
      'quota',
      'read',
      'readers',
      'recheck',
      'rechecks',
      'report',
      'savePanel',
      'saveReader',
      'screenshot',
      'start',
      'unwatch',
      'updateRun',
      'watch',
    ]);

    const invoke = vi.mocked(ipcRenderer.invoke);
    invoke.mockClear();
    const request = { url: 'acme.io' };
    const shot = { runId: 'r', view: 'phone' };
    await bob.availability();
    await bob.start(request);
    await bob.read('r');
    await bob.quota({ customReaders: true });
    await bob.screenshot(shot);
    const recheck = { runId: 'r', checkId: 't1.robots' };
    await bob.report('r');
    await bob.rechecks('r');
    await bob.recheck(recheck);
    await bob.publishReport('r');
    await bob.publishComparison('c');
    await bob.downloadReport('r');
    await bob.watch('r');
    await bob.unwatch('r');
    const panel = { name: 'Mine', basedOn: 'panel-v2', readers: ['dex', 'raj', 'iris'] };
    const reader = { copiedFrom: 'esi', fields: { name: 'Ezra' } };
    await bob.panels();
    await bob.savePanel(panel);
    await bob.deletePanel({ id: 'p' });
    await bob.readers();
    await bob.saveReader(reader);
    await bob.deleteReader({ id: 'c' });
    await bob.classify({ url: 'acme.io' });
    const pair = { you: 'acme.io', them: 'rival.io' };
    await bob.compareStart(pair);
    await bob.compareRead('c');
    await bob.compareCandidates('r');
    await bob.compareWatch('c');
    await bob.compareUnwatch('c');
    const history = { list: 'recent' };
    const update = { id: 'r', favorite: true };
    await bob.history(history);
    await bob.updateRun(update);
    await bob.deleteRun('r');
    expect(invoke.mock.calls).toEqual([
      [IPC_CHANNELS.bobAvailability],
      [IPC_CHANNELS.bobStart, request],
      [IPC_CHANNELS.bobRead, 'r'],
      [IPC_CHANNELS.bobQuota, { customReaders: true }],
      [IPC_CHANNELS.bobScreenshot, shot],
      [IPC_CHANNELS.bobReport, 'r'],
      [IPC_CHANNELS.bobRechecks, 'r'],
      [IPC_CHANNELS.bobRecheck, recheck],
      [IPC_CHANNELS.bobPublishReport, 'r'],
      [IPC_CHANNELS.bobPublishComparison, 'c'],
      [IPC_CHANNELS.bobDownloadReport, 'r'],
      [IPC_CHANNELS.bobWatch, 'r'],
      [IPC_CHANNELS.bobUnwatch, 'r'],
      [IPC_CHANNELS.bobPanels],
      [IPC_CHANNELS.bobSavePanel, panel],
      [IPC_CHANNELS.bobDeletePanel, { id: 'p' }],
      [IPC_CHANNELS.bobReaders],
      [IPC_CHANNELS.bobSaveReader, reader],
      [IPC_CHANNELS.bobDeleteReader, { id: 'c' }],
      [IPC_CHANNELS.bobClassify, { url: 'acme.io' }],
      [IPC_CHANNELS.bobCompareStart, pair],
      [IPC_CHANNELS.bobCompareRead, 'c'],
      [IPC_CHANNELS.bobCompareCandidates, 'r'],
      [IPC_CHANNELS.bobCompareWatch, 'c'],
      [IPC_CHANNELS.bobCompareUnwatch, 'c'],
      [IPC_CHANNELS.bobHistory, history],
      [IPC_CHANNELS.bobUpdateRun, update],
      [IPC_CHANNELS.bobDeleteRun, 'r'],
    ]);

    invoke.mockClear();
    const cookies = (bob as unknown as { cookies: Record<string, (...args: unknown[]) => unknown> }).cookies;
    expect(Object.keys(cookies).sort()).toEqual([
      'clear',
      'forget',
      'hosts',
      'importSites',
      'profiles',
      'state',
      'usesImportedCookies',
    ]);
    const importRequest = { profileDir: 'Default', hosts: ['acme.io'] };
    await cookies.state();
    await cookies.profiles();
    await cookies.hosts({ profileDir: 'Default' });
    await cookies.importSites(importRequest);
    await cookies.forget({ host: 'acme.io' });
    await cookies.clear();
    await cookies.usesImportedCookies({ url: 'acme.io' });
    expect(invoke.mock.calls).toEqual([
      [IPC_CHANNELS.bobCookiesState],
      [IPC_CHANNELS.bobCookiesProfiles],
      [IPC_CHANNELS.bobCookiesHosts, { profileDir: 'Default' }],
      [IPC_CHANNELS.bobCookiesImport, importRequest],
      [IPC_CHANNELS.bobCookiesForget, { host: 'acme.io' }],
      [IPC_CHANNELS.bobCookiesClear],
      [IPC_CHANNELS.bobCookiesUsesImported, { url: 'acme.io' }],
    ]);

    const listener = vi.fn();
    const unsubscribe = bob.onRunChanged(listener) as () => void;
    const on = vi.mocked(ipcRenderer.on);
    const [channel, handler] = on.mock.calls.at(-1)!;
    expect(channel).toBe(IPC_CHANNELS.bobRunChanged);
    const event = { runId: 'r', stopped: { reason: 'settled' } };
    (handler as (sender: unknown, payload: unknown) => void)({ sender: 'x' }, event);
    expect(listener).toHaveBeenCalledExactlyOnceWith(event);
    unsubscribe();
    expect(ipcRenderer.removeListener).toHaveBeenCalledWith(IPC_CHANNELS.bobRunChanged, handler);

    const onCompare = vi.fn();
    const unsubscribeCompare = bob.onComparisonChanged(onCompare) as () => void;
    const [compareChannel, compareHandler] = on.mock.calls.at(-1)!;
    expect(compareChannel).toBe(IPC_CHANNELS.bobComparisonChanged);
    const compareEvent = { comparisonId: 'c', stopped: { reason: 'settled' } };
    (compareHandler as (sender: unknown, payload: unknown) => void)({ sender: 'x' }, compareEvent);
    expect(onCompare).toHaveBeenCalledExactlyOnceWith(compareEvent);
    unsubscribeCompare();
    expect(ipcRenderer.removeListener).toHaveBeenCalledWith(IPC_CHANNELS.bobComparisonChanged, compareHandler);
  });
});

describe('the installed-app preload', () => {
  it('spells its channel exactly as IPC_CHANNELS does', async () => {
    const { INSTALLED_APP_CHANNELS } = await import('./installedApp');
    for (const [name, channel] of Object.entries(INSTALLED_APP_CHANNELS)) {
      expect(IPC_CHANNELS[name as keyof typeof IPC_CHANNELS]).toBe(channel);
    }
  });

  it('exposes only window.b4m.request, frozen', async () => {
    await import('./installedApp');
    expect([...exposed.keys()]).toEqual(['b4m']);
    const api = exposed.get('b4m') as object;
    expect(Object.keys(api)).toEqual(['request']);
    expect(Object.isFrozen(api)).toBe(true);
  });
});

describe('the main preload connectors bridge', () => {
  it('passes no argument on, and unsubscribes its pushes', async () => {
    await import('./index');
    const { ipcRenderer } = await import('electron');
    vi.mocked(ipcRenderer.invoke).mockClear();
    vi.mocked(ipcRenderer.on).mockClear();
    const { slack } = (exposed.get('b4m') as { connectors: { slack: Record<string, (...args: unknown[]) => unknown> } })
      .connectors;
    for (const name of ['getState', 'refresh', 'connect', 'reopen', 'cancel', 'disconnect', 'removeLink'])
      await slack[name]('https://example.com/');
    expect(vi.mocked(ipcRenderer.invoke).mock.calls).toEqual([
      [IPC_CHANNELS.slackConnectorGetState],
      [IPC_CHANNELS.slackConnectorRefresh],
      [IPC_CHANNELS.slackConnectorConnect],
      [IPC_CHANNELS.slackConnectorReopen],
      [IPC_CHANNELS.slackConnectorCancel],
      [IPC_CHANNELS.slackConnectorDisconnect],
      [IPC_CHANNELS.slackConnectorRemoveLink],
    ]);
    const listener = vi.fn();
    const unsubscribe = slack.onChanged(listener) as () => void;
    const [channel, handler] = vi.mocked(ipcRenderer.on).mock.calls[0];
    handler({} as never, { status: 'connected' });
    expect(listener).toHaveBeenCalledWith({ status: 'connected' });
    unsubscribe();
    expect(ipcRenderer.removeListener).toHaveBeenCalledWith(channel, handler);
  });
});
