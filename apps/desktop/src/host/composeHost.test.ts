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
const fakeHistory = {} as unknown as LocalHistory;

async function compose(overrides: Partial<ComposeHostOptions> & { platform?: NodeJS.Platform } = {}) {
  const directory = await root();
  const { platform = 'darwin', ...rest } = overrides;
  const host = composeHost({
    environment: {
      dataDirectory: join(directory, 'data'),
      homeDirectory: join(directory, 'home'),
      appName: 'Compose Test',
      platform,
    },
    auth,
    logger: { debug: vi.fn(), warn: vi.fn() },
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
  return host;
}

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
      'clientRequests',
    ]);
    const options = lastRuntimeOptions();
    expect(options.machine).toBeUndefined();
    expect(keys(options.collaborators)).toEqual([
      'attachments',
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
    const host = await compose();
    expect((await info(host.server)).capabilities).toEqual([...KNOWN_HOST_CAPABILITIES]);
    expect(lastRuntimeOptions().machine?.simulator).toBe(simulator);
    expect(host.history).toBe(fakeHistory);
  });

  it('without node-pty, starts and leaves out only the terminals capability', async () => {
    const host = await compose({ optional: { history: () => fakeHistory, simulator, resolvePty: () => false } });
    expect((await info(host.server)).capabilities).toEqual(
      KNOWN_HOST_CAPABILITIES.filter(name => name !== 'terminals')
    );
    expect(lastRuntimeOptions().machine?.simulator).toBe(simulator);
    expect(host.history).toBe(fakeHistory);
  });

  it('without a caller that resolves node-pty, does not offer terminals', async () => {
    const host = await compose({ optional: {} });
    expect((await info(host.server)).capabilities).not.toContain('terminals');
  });

  it('without node:sqlite, starts without local history and changes nothing else', async () => {
    const getBuiltinModule = process.getBuiltinModule.bind(process);
    vi.spyOn(process, 'getBuiltinModule').mockImplementation((id: string) =>
      id === 'node:sqlite' ? undefined : getBuiltinModule(id)
    );
    const history = vi.fn(() => fakeHistory);
    const host = await compose({ optional: { history, simulator, resolvePty: () => true } });
    expect(history).not.toHaveBeenCalled();
    expect(host.history).toBeUndefined();
    expect(keys(lastRuntimeOptions().collaborators)).not.toContain('history');
    expect((await info(host.server)).capabilities).toEqual([...KNOWN_HOST_CAPABILITIES]);
    expect(lastRuntimeOptions().machine?.simulator).toBe(simulator);
  });

  it('starts without local history when its store cannot open', async () => {
    const host = await compose({
      optional: {
        history: () => {
          throw new Error('disk I/O error');
        },
      },
    });
    expect(host.history).toBeUndefined();
  });

  it('off a Mac, starts without the simulator tools and changes nothing else', async () => {
    const host = await compose({ platform: 'linux' });
    expect(lastRuntimeOptions().machine).toBeUndefined();
    expect(host.history).toBe(fakeHistory);
    expect((await info(host.server)).capabilities).toEqual([...KNOWN_HOST_CAPABILITIES]);
  });
});
