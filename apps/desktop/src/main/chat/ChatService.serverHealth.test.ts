import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AuthenticatedApiClient } from '@bike4mind/client-auth';
import type { FetchLike } from '@bike4mind/local-models';
import { ServerTransportError } from '@bike4mind/local-models/servers';
import { SERVER_CREDENTIALS_STOP, THINKING_OFF_SETTING, type ChatStreamEvent } from '@shared/chat';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LocalModels } from '../modelServers/LocalModels';
import { ModelServerRegistry, PICKER_LIST_WAIT_MS } from '../modelServers/ModelServerRegistry';
import { ModelServerStore } from '../modelServers/ModelServerStore';
import { inertLaunchers } from '../modelServers/testLaunchers';
import { ChatService } from './ChatService';
import type { McpManager } from './mcp/McpManager';
import type { StoreFile } from './mcp/McpServerStore';
import type { SecretCipher } from '../../host/ports';
import { MessageQueue } from './MessageQueue';
import { ModelCatalog } from './ModelCatalog';
import type { OllamaLocal } from './OllamaLocal';
import { SessionStore } from './SessionStore';
import type { AccessStore } from './tools/AccessStore';

vi.mock('../git/hostGitArgs', async importOriginal =>
  (await import('./plainFolderGit.testHelper')).skipGitOutsideRepositories(await importOriginal())
);

const ADDRESS = 'http://192.168.1.20:11434';
const OTHER_ADDRESS = 'http://192.168.1.21:11434';
// Saved credentials are refused over plain http to a private address, but not to loopback.
const KEYED_ADDRESS = 'http://127.0.0.2:11434';
const logger = { debug: () => undefined, warn: () => undefined };
const cipher: SecretCipher = {
  isEncryptionAvailable: () => true,
  encryptString: plain => Buffer.from(plain, 'utf8'),
  decryptString: encrypted => encrypted.toString('utf8'),
};
const services: ChatService[] = [];
const directories: string[] = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const service of services.splice(0)) service.dispose();
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});

function memoryFile(): StoreFile {
  let contents: string | null = null;
  return {
    read: () => Promise.resolve(contents),
    write: next => {
      contents = next;
      return Promise.resolve();
    },
  };
}

/**
 * One saved Ollama server ("gpu"), or two with `other`, behind the registry and catalog, wired as registerChat
 * wires them, and a conversation on gpu's model. `credential` saves gpu with a bearer token; `connect` is what
 * the turn's MCP servers take to connect.
 */
async function fixture(
  options: { signedIn?: boolean; other?: boolean; credential?: boolean; connect?: () => Promise<void> } = {}
) {
  const address = options.credential ? KEYED_ADDRESS : ADDRESS;
  const failures = new Map<string, Error>();
  const unauthorized = new Set<string>();
  const listingGates = new Map<string, Promise<void>>();
  const tagCalls: string[] = [];
  let computerGate: Promise<void> = Promise.resolve();
  const fetchFor = (): FetchLike => async input => {
    const url = new URL(String(input));
    const failure = failures.get(url.origin);
    if (failure) throw failure;
    if (unauthorized.has(url.origin)) return new Response('', { status: 401 });
    if (url.pathname === '/api/version') return Response.json({ version: '0.12.0' });
    if (url.pathname === '/api/tags') {
      tagCalls.push(url.origin);
      await listingGates.get(url.origin);
      return Response.json({ models: [{ name: 'qwen3:8b' }] });
    }
    if (url.pathname === '/api/show')
      return Response.json({
        capabilities: ['completion', 'tools', 'thinking'],
        model_info: { 'qwen3.context_length': 32768 },
      });
    return new Response('', { status: 404 });
  };
  const holder: { catalog?: ModelCatalog } = {};
  const changed = vi.fn(() => holder.catalog?.expireLocal());
  const servers = new ModelServerRegistry({
    store: new ModelServerStore(cipher, memoryFile(), logger),
    logger,
    launchers: inertLaunchers(),
    changed,
    edited: () => holder.catalog?.forgetLocal(),
    fetchFor,
    localFetch: async () => Response.json({ version: '0.12.0' }),
    resolve: async () => [],
  });
  const computer = {
    models: async () => {
      await computerGate;
      return [];
    },
  };
  const catalog = new ModelCatalog(
    { logger, getApiClient: () => null, getEnvironmentUrl: () => 'https://hosted.example.com' },
    new LocalModels(computer as unknown as OllamaLocal, servers)
  );
  holder.catalog = catalog;
  await servers.add({
    address,
    credential: options.credential ? { type: 'bearer', token: 'saved-token' } : { type: 'none' },
    name: 'gpu',
    kind: 'ollama',
    access: 'chat',
  });
  const id = (await servers.views())[1].id;
  if (options.other) {
    await servers.add({
      address: OTHER_ADDRESS,
      credential: { type: 'none' },
      name: 'other',
      kind: 'ollama',
      access: 'chat',
    });
  }
  const model = `local:srv-${id}:qwen3:8b`;

  const events: ChatStreamEvent[] = [];
  const stream = vi.fn<OllamaLocal['stream']>(async (_request, emit) => {
    emit({ type: 'content', text: 'hi', stopReason: 'end_turn' });
  });
  const api = {
    get: vi.fn(async () => ({})),
    getAxiosInstance: () => ({ post: vi.fn() }),
  } as unknown as AuthenticatedApiClient;
  const directory = await mkdtemp(join(tmpdir(), 'b4m-server-health-'));
  directories.push(directory);
  const service = new ChatService({
    store: new SessionStore(directory, 'claude-hosted-default'),
    queue: new MessageQueue(() => undefined),
    models: catalog,
    ...(options.connect
      ? {
          mcp: {
            ensureConnected: options.connect,
            tools: () => [],
            state: async () => ({ servers: [], secretsPersisted: true }),
            findTool: () => undefined,
          } as unknown as McpManager,
        }
      : {}),
    modelMemory: { read: async () => null, record: vi.fn(async () => {}) },
    local: { stream } as unknown as OllamaLocal,
    access: { list: async () => [] } as unknown as AccessStore,
    logger,
    preferredModel: 'claude-hosted-default',
    getApiClient: () => (options.signedIn ? api : null),
    isDeviceLocal: () => !options.signedIn,
    getEnvironmentUrl: () => 'https://hosted.example.com',
    emit: event => events.push(event),
  });
  services.push(service);
  const session = await service.createSession();
  await service.setSessionModel(session.id, model);
  await service.setSessionReasoningEffort(session.id, THINKING_OFF_SETTING);

  const turnRequest = () => stream.mock.calls.find(([request]) => request.sessionId === session.id)?.[0];
  /** Starts one message; the turn runs on after this returns. */
  const start = async () => expect(await service.send(session.id, 'hello')).toMatchObject({ ok: true });
  /** Waits for the turn to end and returns the request it streamed, if any. */
  const finish = async () => {
    await vi.waitUntil(() => !service.isSessionBusy(session.id), { interval: 5, timeout: 5_000 });
    return turnRequest();
  };
  const sessionEvent = <T extends ChatStreamEvent['type']>(type: T) =>
    events.find((event): event is Extract<ChatStreamEvent, { type: T }> => {
      return event.type === type && event.sessionId === session.id;
    });
  return {
    catalog,
    model,
    setDown: (isDown: boolean) => {
      if (isDown) failures.set(ADDRESS, new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }));
      else failures.delete(ADDRESS);
    },
    /** Every request to gpu fails as refused, with no detail to show. */
    refuse: () => failures.set(ADDRESS, new ServerTransportError('')),
    /** gpu answers 401 to everything. */
    wantCredentials: () => unauthorized.add(address),
    holdComputer: (gate: Promise<void>) => (computerGate = gate),
    /** Holds a server's model listings until `gate` settles; a rejection fails them. */
    holdListing: (gate: Promise<void>, address = ADDRESS) => {
      gate.catch(() => undefined);
      listingGates.set(address, gate);
    },
    listings: (address = ADDRESS) => tagCalls.filter(origin => origin === address).length,
    rename: (name: string) => servers.update(id, { name }),
    /** A health check of gpu, through to its `changed` emit. */
    check: async () => {
      changed.mockClear();
      await servers.check(id);
      await vi.waitFor(() => expect(changed).toHaveBeenCalled(), { interval: 5, timeout: 5_000 });
    },
    start,
    finish,
    send: async () => {
      stream.mockClear();
      await start();
      return finish();
    },
    stop: () => service.stop(session.id),
    busy: () => service.isSessionBusy(session.id),
    sessionModel: async () => (await service.getSession(session.id))?.model,
    turnRequest,
    turnError: () => sessionEvent('error'),
    turnDone: () => sessionEvent('done'),
    lastRow: () => catalog.lastLocal()?.find(option => option.id === model),
  };
}

const FULL_ROW = {
  supportsTools: true,
  supportsVision: false,
  thinkingToggle: true,
  contextWindow: expect.any(Number),
};

const NEXT_STEP = 'Pick another model, or check the server under Settings, Model servers.';

function held() {
  let release = () => {};
  let fail = (_err: Error) => {};
  const gate = new Promise<void>((resolve, reject) => {
    release = resolve;
    fail = reject;
  });
  return { gate, release: () => release(), fail: (err: Error) => fail(err) };
}

describe('a turn on a saved server whose health changed', () => {
  it('lists again when the last list was read while the server was down, then runs on its full row', async () => {
    const harness = await fixture();
    harness.setDown(true);
    await harness.check();
    await harness.catalog.listLocal(true);
    harness.setDown(false);
    await harness.check();
    expect(harness.lastRow()?.unavailable).toMatch(/gpu is unreachable/);

    expect((await harness.send())?.thinking).toBe(false);
    expect(harness.lastRow()).toMatchObject(FULL_ROW);
    expect(harness.lastRow()).not.toHaveProperty('unavailable');
  });

  it('lists again when the server came back during the read that listed it down', async () => {
    const harness = await fixture();
    harness.setDown(true);
    await harness.check();
    let release = () => {};
    harness.holdComputer(new Promise<void>(resolve => (release = resolve)));
    const read = harness.catalog.listLocal(true);
    harness.setDown(false);
    await harness.check();
    release();
    await read;
    expect(harness.lastRow()?.unavailable).toMatch(/gpu is unreachable/);

    expect((await harness.send())?.thinking).toBe(false);
    expect(harness.lastRow()).toMatchObject(FULL_ROW);
  });

  it('runs on the last list without listing again after a check of a healthy server', async () => {
    const harness = await fixture();
    await harness.catalog.listLocal(true);
    await harness.check();
    const listLocal = vi.spyOn(harness.catalog, 'listLocal');

    expect((await harness.send())?.thinking).toBe(false);
    expect(listLocal).not.toHaveBeenCalled();
  });

  it('ends with the credentials stop, without streaming, when the server wants credentials', async () => {
    const harness = await fixture({ signedIn: true });
    harness.wantCredentials();
    await harness.check();
    harness.catalog.forgetLocal();

    await harness.start();
    expect(await harness.finish()).toBeUndefined();
    expect(harness.turnError()).toMatchObject({
      stopReason: SERVER_CREDENTIALS_STOP,
      message: expect.stringMatching(/^gpu asks for credentials\./),
    });
  });

  it('ends with the credentials stop, saying the saved credential was rejected, when the server refuses it', async () => {
    const harness = await fixture({ signedIn: true, credential: true });
    harness.wantCredentials();
    await harness.check();
    harness.catalog.forgetLocal();

    await harness.start();
    expect(await harness.finish()).toBeUndefined();
    expect(harness.turnError()).toMatchObject({
      stopReason: SERVER_CREDENTIALS_STOP,
      message: expect.stringMatching(/^gpu rejected the credentials Desktop sent\./),
    });
  });

  it('names the refusal once when the server refused without saying why', async () => {
    const harness = await fixture({ signedIn: true });
    harness.refuse();
    await harness.check();
    harness.catalog.forgetLocal();

    await harness.start();
    expect(await harness.finish()).toBeUndefined();
    expect(harness.turnError()?.message).toBe(`gpu was refused. ${NEXT_STEP}`);
  });
});

describe('a turn on a saved server that is still listing', () => {
  it('waits for the listing the picker showed as pending, then runs on its full row', async () => {
    const harness = await fixture({ signedIn: true });
    const listing = held();
    harness.holdListing(listing.gate);
    vi.useFakeTimers();
    try {
      const read = harness.catalog.listLocal(true);
      await vi.advanceTimersByTimeAsync(PICKER_LIST_WAIT_MS);
      await read;
    } finally {
      vi.useRealTimers();
    }
    expect(harness.lastRow()?.pending).toBe(true);

    await harness.start();
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(harness.turnRequest()).toBeUndefined();
    listing.release();
    expect((await harness.finish())?.thinking).toBe(false);
    expect(harness.lastRow()).toMatchObject(FULL_ROW);
  });

  it('waits past the picker wait for a listing a cold cache has to read', async () => {
    const harness = await fixture({ signedIn: true });
    harness.catalog.forgetLocal();
    const listing = held();
    harness.holdListing(listing.gate);
    vi.useFakeTimers({ shouldAdvanceTime: true });

    await harness.start();
    await vi.advanceTimersByTimeAsync(PICKER_LIST_WAIT_MS * 2);
    expect(harness.turnRequest()).toBeUndefined();
    listing.release();
    expect((await harness.finish())?.thinking).toBe(false);
    expect(harness.lastRow()).toMatchObject(FULL_ROW);
  });

  it('in device-local mode, sends once the picker wait runs out and runs the turn once the listing lands', async () => {
    const harness = await fixture();
    harness.catalog.forgetLocal();
    const listing = held();
    harness.holdListing(listing.gate);
    vi.useFakeTimers({ shouldAdvanceTime: true });

    const before = harness.listings();
    const sent = harness.start();
    await vi.waitUntil(() => harness.listings() > before, { interval: 5, timeout: 5_000 });
    await vi.advanceTimersByTimeAsync(PICKER_LIST_WAIT_MS);
    await sent;
    await vi.advanceTimersByTimeAsync(PICKER_LIST_WAIT_MS);
    expect(harness.turnRequest()).toBeUndefined();
    listing.release();
    expect((await harness.finish())?.thinking).toBe(false);
    expect(await harness.sessionModel()).toBe(harness.model);
  });

  it('runs without waiting out a slow listing on another server', async () => {
    const harness = await fixture({ signedIn: true, other: true });
    harness.catalog.forgetLocal();
    const other = held();
    harness.holdListing(other.gate, OTHER_ADDRESS);
    vi.useFakeTimers({ shouldAdvanceTime: true });

    await harness.start();
    // The picker wait starts only after the turn's real file I/O, so step the clock until the turn ends.
    await vi.waitUntil(
      async () => {
        await vi.advanceTimersByTimeAsync(PICKER_LIST_WAIT_MS);
        return !harness.busy();
      },
      { interval: 5, timeout: 5_000 }
    );
    expect((await harness.finish())?.thinking).toBe(false);
    other.release();
  });

  it('fails with the server named when its listing fails, without streaming', async () => {
    const harness = await fixture({ signedIn: true });
    harness.catalog.forgetLocal();
    harness.holdListing(Promise.reject(new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } })));

    await harness.start();
    expect(await harness.finish()).toBeUndefined();
    expect(harness.turnError()?.message).toBe(`gpu is unreachable. ${NEXT_STEP}`);
  });

  it('ends as stopped at once on Stop, and a listing that fails after it changes nothing', async () => {
    const harness = await fixture({ signedIn: true });
    harness.catalog.forgetLocal();
    const listing = held();
    harness.holdListing(listing.gate);

    const before = harness.listings();
    await harness.start();
    await vi.waitFor(() => expect(harness.listings()).toBeGreaterThan(before), { interval: 5, timeout: 5_000 });
    harness.stop();
    await vi.waitUntil(() => !harness.busy(), { interval: 5, timeout: 5_000 });
    listing.fail(new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }));
    await new Promise(resolve => setTimeout(resolve, 50));

    expect(harness.turnDone()?.stopReason).toBe('aborted');
    expect(harness.turnError()).toBeUndefined();
    expect(harness.turnRequest()).toBeUndefined();
  });

  it('asks the server for nothing when Stop came while the MCP servers were connecting', async () => {
    const connecting = held();
    const connect = vi.fn(() => connecting.gate);
    const harness = await fixture({ signedIn: true, connect });
    harness.catalog.forgetLocal();

    const before = harness.listings();
    await harness.start();
    await vi.waitFor(() => expect(connect).toHaveBeenCalled(), { interval: 5, timeout: 5_000 });
    harness.stop();
    connecting.release();
    await vi.waitUntil(() => !harness.busy(), { interval: 5, timeout: 5_000 });
    await new Promise(resolve => setTimeout(resolve, 50));

    expect(harness.listings()).toBe(before);
    expect(harness.turnDone()?.stopReason).toBe('aborted');
    expect(harness.turnRequest()).toBeUndefined();
  });

  it('in device-local mode, keeps the conversation on a server saved during the send', async () => {
    const harness = await fixture({ other: true });
    harness.catalog.forgetLocal();
    const listing = held();
    harness.holdListing(listing.gate);
    vi.useFakeTimers({ shouldAdvanceTime: true });

    const before = harness.listings();
    const sent = harness.start();
    await vi.waitFor(() => expect(harness.listings()).toBeGreaterThan(before), { interval: 5, timeout: 5_000 });
    await harness.rename('gpu renamed');
    await vi.advanceTimersByTimeAsync(PICKER_LIST_WAIT_MS * 2);
    await sent;
    expect(await harness.sessionModel()).toBe(harness.model);
    listing.release();
    expect((await harness.finish())?.thinking).toBe(false);
  });
});
