import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthenticatedApiClient, DeviceFlowClient } from '@bike4mind/client-auth';
import {
  HOST_ERROR_CODES,
  hostMethods,
  hostRequest,
  KNOWN_HOST_CAPABILITIES,
  type HostResponse,
} from '@shared/hostProtocol';
import type { LocalHistory } from '../main/chat/LocalHistory';
import { composeHost, type ComposedHost, type ComposeHostOptions } from './composeHost';
import { composeHeadlessHost, type HeadlessHost } from './headless/composeHeadlessHost';
import type { HostAuth, HostEventSink, HostMachineTools } from './ports';

// Neither may be loaded by anything composeHost reaches: the host runs without Electron, and a
// headless host ships no native module, so node-pty is only ever resolved by the caller.
vi.mock('electron', () => {
  throw new Error('composeHost loaded electron');
});
vi.mock('node-pty', () => {
  throw new Error('composeHost loaded node-pty');
});

const state = vi.hoisted(() => ({ runtimeOptions: [] as unknown[] }));
vi.mock('./HostRuntime', async importOriginal => {
  const original = await importOriginal<typeof import('./HostRuntime')>();
  class RecordingHostRuntime extends original.HostRuntime {
    constructor(options: ConstructorParameters<typeof original.HostRuntime>[0]) {
      state.runtimeOptions.push(options);
      super(options);
    }
  }
  return { ...original, HostRuntime: RecordingHostRuntime };
});

type RecordedOptions = { machine?: HostMachineTools; collaborators?: object; hooks?: object };
const lastRuntimeOptions = () => state.runtimeOptions.at(-1) as RecordedOptions;
const keys = (value: object | undefined) => Object.keys(value ?? {}).sort();

const silentSink: HostEventSink = {
  streamEvent: () => undefined,
  sessionSummary: () => undefined,
  sessionStatus: () => undefined,
  queueChanged: () => undefined,
  taskDecisions: () => undefined,
  loopChanged: () => undefined,
};

const roots: string[] = [];
const disposers: Array<() => void> = [];

beforeEach(() => {
  state.runtimeOptions.length = 0;
  vi.stubEnv('B4M_DEFAULT_API_URL', 'https://b4m.example.com');
});

afterEach(async () => {
  for (const dispose of disposers.splice(0)) dispose();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

async function root(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'compose-host-'));
  roots.push(directory);
  return directory;
}

async function info(server: ComposedHost['server'] | HeadlessHost['server']) {
  const connection = server.connect(() => undefined);
  const response = await connection.handle(hostRequest(1, 'host/info', undefined));
  connection.close();
  if (!('result' in response)) throw new Error(`host/info failed: ${JSON.stringify(response)}`);
  return response.result as { capabilities: string[] };
}

const auth = {
  getApiClient: () => null,
  getSessionBoundApiClient: () => null,
  getState: () => ({ status: 'signed-out', environment: { url: 'https://b4m.example.com' }, user: null }),
} as unknown as HostAuth;

const simulator = { driver: {}, view: {} } as unknown as NonNullable<HostMachineTools['simulator']>;
const fakeHistory = { close: vi.fn() } as unknown as LocalHistory;

async function compose(overrides: Partial<ComposeHostOptions> & { platform?: NodeJS.Platform } = {}) {
  const directory = await root();
  const { platform = 'darwin', ...rest } = overrides;
  const logger = { debug: vi.fn(), warn: vi.fn() };
  const host = composeHost({
    environment: {
      dataDirectory: join(directory, 'data'),
      homeDirectory: join(directory, 'home'),
      appName: 'Compose Test',
      platform,
    },
    auth,
    logger,
    control: {
      hostId: async () => 'host-1',
      version: '1.2.3',
      homeDirectory: join(directory, 'home'),
      capabilities: KNOWN_HOST_CAPABILITIES,
      account: () => null,
      onAuthStateChanged: () => () => undefined,
    },
    models: { local: { models: async () => [] } },
    events: silentSink,
    optional: { history: () => fakeHistory, simulator, resolvePty: () => true },
    ...rest,
  });
  disposers.push(() => host.dispose());
  return { host, logger };
}

describe('composeHost and the Slack connection', () => {
  it('asks for the Slack status once sign-in finishes after launch, so the first turn has it', async () => {
    const get = vi.fn().mockResolvedValue({ status: 'connected', workspaceName: 'Acme', toolCount: 4 });
    const environment = { url: 'https://b4m.example.com' };
    let state: unknown = { status: 'initializing', environment, user: null };
    let authChanged: () => void = () => undefined;
    const { host } = await compose({
      auth: { ...auth, getApiClient: () => ({ get }), getState: () => state } as unknown as HostAuth,
      control: {
        hostId: async () => 'host-1',
        version: '1.2.3',
        homeDirectory: '/home/test',
        capabilities: KNOWN_HOST_CAPABILITIES,
        account: () => null,
        onAuthStateChanged: listener => {
          // The host server listens too; keep every listener.
          const previous = authChanged;
          authChanged = () => {
            previous();
            listener(state as never);
          };
          return () => undefined;
        },
      },
    });
    const slackCalls = () => get.mock.calls.filter(([url]) => url === '/api/slack/connection-status');
    expect(slackCalls()).toHaveLength(0);

    state = { status: 'signed-in', environment, user: { id: 'u1' } };
    authChanged();
    expect(slackCalls()).toHaveLength(1);
    await vi.waitFor(() => expect(host.runtime.slackConnection.connected()).toBe(true));
  });
});

describe('composeHost with headless dependencies', () => {
  it('advertises, serves and composes what the headless host did before composeHost', async () => {
    const directory = await root();
    const host = await composeHeadlessHost({
      dataDirectory: join(directory, 'host'),
      homeDirectory: join(dirname(directory), 'home'),
      version: '9.9.9-test',
      logger: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
      auth: {
        createDeviceFlowClient: () => ({}) as unknown as DeviceFlowClient,
        createApiClient: () => ({}) as unknown as AuthenticatedApiClient,
      },
    });
    disposers.push(() => host.dispose());

    // Recorded from composeHeadlessHost before composeHost existed.
    expect((await info(host.server)).capabilities).toEqual([
      'queue',
      'backgroundProcesses',
      'attachments',
      'sessionSettings',
      'turnRevision',
      'sessionActions',
      'clientRequests',
      'localUsage',
      'turnCursor',
      'skills',
      'folderCreate',
      'history',
      'backgroundControl',
      'loops',
    ]);
    const options = lastRuntimeOptions();
    // Only the screen, which is reached through a connected app window.
    expect(keys(options.machine)).toEqual(['clientTools', 'screen']);
    expect(options.machine?.clientTools).toBe(host.server.clientRequests);
    expect(keys(options.collaborators)).toEqual([
      'attachments',
      'history',
      'messageSearch',
      'models',
      'permissions',
      'shareableUnderProtected',
      'skills',
    ]);
    expect(options.hooks).toBeUndefined();

    // Every protocol method has a handler; a bad or missing argument is the most any of these gets back.
    const connection = host.server.connect(() => undefined);
    const notFound: string[] = [];
    let id = 0;
    for (const method of Object.keys(hostMethods)) {
      if (method === 'host/auth/start') continue; // would start the device flow
      const response: HostResponse = await connection.handle(hostRequest(++id, method, undefined));
      if ('error' in response && response.error.code === HOST_ERROR_CODES.methodNotFound) notFound.push(method);
    }
    connection.close();
    expect(notFound).toEqual([]);
  }, 120_000);
});

describe('composeHost feature detection', () => {
  it('composes every optional piece when all are present', async () => {
    const { host, logger } = await compose();
    expect((await info(host.server)).capabilities).toEqual([...KNOWN_HOST_CAPABILITIES]);
    expect(lastRuntimeOptions().machine?.simulator).toBe(simulator);
    expect(host.history).toBe(fakeHistory);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('without node-pty, starts and leaves out only the terminals capability', async () => {
    const { host, logger } = await compose({
      optional: { history: () => fakeHistory, simulator, resolvePty: () => false },
    });
    expect((await info(host.server)).capabilities).toEqual(
      KNOWN_HOST_CAPABILITIES.filter(name => name !== 'terminals')
    );
    expect(logger.warn).toHaveBeenCalledWith('HOST: not offering terminals, pty is missing');
    expect(lastRuntimeOptions().machine?.simulator).toBe(simulator);
    expect(host.history).toBe(fakeHistory);
  });

  it('without a caller that resolves node-pty, does not offer terminals', async () => {
    const { host } = await compose({ optional: {} });
    expect((await info(host.server)).capabilities).not.toContain('terminals');
  });

  it('starts without local history when its store cannot open', async () => {
    const { host, logger } = await compose({
      optional: {
        history: () => {
          throw new Error('disk I/O error');
        },
      },
    });
    expect(host.history).toBeUndefined();
    expect(keys(lastRuntimeOptions().collaborators)).not.toContain('history');
    expect(logger.warn).toHaveBeenCalledWith('CHAT: local history is unavailable: disk I/O error');
    expect((await info(host.server)).capabilities).toEqual(
      KNOWN_HOST_CAPABILITIES.filter(name => name !== 'history' && name !== 'terminals')
    );
  });

  it("hands the index's change signal to the shell's own sink as well as to the clients", async () => {
    const historyChanged = vi.fn();
    let signal: (() => void) | undefined;
    await compose({
      events: { ...silentSink, historyChanged },
      optional: {
        history: changed => {
          signal = changed;
          return fakeHistory;
        },
      },
    });
    signal?.();
    expect(historyChanged).toHaveBeenCalledOnce();
  });

  it('off a Mac, starts without the simulator tools and changes nothing else', async () => {
    const { host } = await compose({ platform: 'linux' });
    expect(keys(lastRuntimeOptions().machine)).toEqual(['clientTools', 'screen']);
    expect(host.history).toBe(fakeHistory);
    expect((await info(host.server)).capabilities).toEqual([...KNOWN_HOST_CAPABILITIES]);
  });
});

describe('composeHost wiring', () => {
  it('hands the runtime and the shared collaborators exactly what the shell passed in', async () => {
    const shrinkImage = vi.fn(() => null);
    const changed = vi.fn();
    const machine = { browser: {} } as unknown as ComposeHostOptions['machine'];
    const collaborators = { media: {}, mcp: {} } as unknown as ComposeHostOptions['collaborators'];
    const hooks = { sessionClosed: vi.fn() };
    const { host } = await compose({
      shrinkImage,
      models: { local: { models: async () => [] }, changed },
      machine,
      collaborators,
      hooks,
    });
    const options = lastRuntimeOptions() as RecordedOptions & {
      machine: Record<string, unknown>;
      collaborators: Record<string, unknown>;
    };
    expect(options.machine.browser).toBe(machine?.browser);
    expect(options.collaborators.media).toBe(collaborators?.media);
    expect(options.collaborators.mcp).toBe(collaborators?.mcp);
    expect(options.collaborators.attachments).toBe(host.attachments);
    expect(options.collaborators.models).toBe(host.models);
    expect(options.hooks).toBe(hooks);
    // Private, read only to prove the shell's pieces reached the stores built here.
    expect((host.attachments as unknown as { shrink?: unknown }).shrink).toBe(shrinkImage);
    expect((host.models as unknown as { deps: { changed?: unknown } }).deps.changed).toBe(changed);
  });

  it('disposes the server, the runtime, the uploads and the permission stack, in that order', async () => {
    const { host } = await compose();
    const calls = [
      vi.spyOn(host.server, 'dispose'),
      vi.spyOn(host.runtime.service, 'dispose'),
      ...(host.runtime.uploads ? [vi.spyOn(host.runtime.uploads, 'dispose')] : []),
      vi.spyOn(host.skills, 'dispose'),
      vi.spyOn(host.permissions, 'dispose'),
    ];
    expect(host.runtime.uploads).not.toBeNull();
    host.dispose();
    // The runtime's own dispose also reaches the stack, so each piece's last call is composeHost's.
    const order = calls.map(spy => spy.mock.invocationCallOrder.at(-1) ?? 0);
    expect(order).not.toContain(0);
    expect([...order].sort((left, right) => left - right)).toEqual(order);
  });
});
