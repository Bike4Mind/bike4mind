import { randomBytes, randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeSecretService, serveFakeSecretService } from './fakeSecretService.testHelper';
import { createSecretServiceKeyStore } from './secretServiceKeyStore';
import { DH_ALGORITHM } from './sessionCrypto';

// The key store must never start a process: no secret-tool, no shell.
const spawned = vi.hoisted(() => ({ calls: 0 }));
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const guard =
    <T extends (...args: never[]) => unknown>(fn: T) =>
    (...args: Parameters<T>) => {
      spawned.calls++;
      return fn(...args);
    };
  return {
    ...actual,
    spawn: guard(actual.spawn),
    spawnSync: guard(actual.spawnSync),
    exec: guard(actual.exec),
    execFile: guard(actual.execFile),
    execFileSync: guard(actual.execFileSync),
    fork: guard(actual.fork),
  };
});

const DATA_DIRECTORY = '/home/rider/.b4m/host';
const uid = process.getuid?.() ?? 1000;
const never = () => new AbortController().signal;

// Linux only, like defaultSecretKeyStore in HeadlessHostAuth.ts. On the macOS release runner the
// fake bus's setup never settled; serveFakeSecretService now fails fast if that recurs.
describe.skipIf(process.platform !== 'linux')('createSecretServiceKeyStore', () => {
  let fake: FakeSecretService;
  let served: Awaited<ReturnType<typeof serveFakeSecretService>>;
  const store = (overrides: { timeoutMs?: number; sessionBusAddress?: string } = {}) =>
    createSecretServiceKeyStore({
      dataDirectory: DATA_DIRECTORY,
      sessionBusAddress: overrides.sessionBusAddress ?? served.address,
      uid,
      timeoutMs: overrides.timeoutMs ?? 2_000,
    });

  beforeEach(async () => {
    fake = new FakeSecretService();
    served = await serveFakeSecretService(fake);
    spawned.calls = 0;
  });

  afterEach(async () => {
    await served.close();
    expect(spawned.calls).toBe(0);
  });

  it('creates one key in the default collection and reads it back by id', async () => {
    const obtained = await store().obtain(never());
    expect(obtained.state).toBe('found');
    if (obtained.state !== 'found') return;
    expect(obtained.key).toHaveLength(32);
    expect(fake.items).toHaveLength(1);
    expect(fake.items[0]?.secret.equals(obtained.key)).toBe(true);
    expect(Object.fromEntries(fake.items[0]?.attributes ?? [])).toEqual({
      'xdg:schema': 'com.bike4mind.HostKey',
      application: 'b4m-host',
      'b4m-host-data-dir': DATA_DIRECTORY,
      'b4m-host-key-id': obtained.keyId,
    });

    const read = await store().read(obtained.keyId, never());
    expect(read).toEqual({ state: 'found', key: obtained.key });
  });

  it('reuses the key already stored for this data directory instead of creating another', async () => {
    const first = await store().obtain(never());
    const second = await store().obtain(never());
    expect(fake.items).toHaveLength(1);
    expect(second).toEqual(first);
  });

  it('reports a key id it cannot find as missing', async () => {
    expect(await store().read(randomUUID(), never())).toEqual({ state: 'missing' });
  });

  it('refuses a malformed key id without touching the bus', async () => {
    expect(await store().read('../../etc', never())).toMatchObject({ state: 'failed' });
    expect(fake.members).toEqual([]);
  });

  it('only ever opens a DH session, never plain', async () => {
    await store().obtain(never());
    expect(fake.openSessionAlgorithms).toEqual([DH_ALGORITHM]);
  });

  it('never sends the key in the clear', async () => {
    const obtained = await store().obtain(never());
    if (obtained.state !== 'found') throw new Error('expected a key');
    await store().read(obtained.keyId, never());
    const wire = fake.receivedBytes();
    const stored = fake.items[0]?.secret ?? Buffer.alloc(0);
    expect(wire.includes(stored)).toBe(false);
    expect(wire.includes(Buffer.from(stored.toString('base64')))).toBe(false);
    expect(wire.includes(Buffer.from(stored.toString('hex')))).toBe(false);
  });

  it('asks the bus never to start a service for its calls', async () => {
    await store().obtain(never());
    expect(fake.callFlags.length).toBeGreaterThan(0);
    for (const flags of fake.callFlags) expect(flags & 0x2).toBe(0x2);
  });

  it('reports a key removed between the search and the read as missing', async () => {
    const obtained = await store().obtain(never());
    if (obtained.state !== 'found') throw new Error('expected a key');
    fake.behaviour.itemVanishes = true;
    expect(await store().read(obtained.keyId, never())).toEqual({ state: 'missing' });
  });

  describe('locked, never prompting', () => {
    afterEach(() => {
      expect(fake.members).not.toContain('Prompt');
      expect(fake.members).not.toContain('Unlock');
    });

    it('reports a key in a locked collection as locked', async () => {
      const keyId = randomUUID();
      fake.addItem(
        { application: 'b4m-host', 'b4m-host-key-id': keyId, 'b4m-host-data-dir': DATA_DIRECTORY },
        randomBytes(32),
        true
      );
      expect(await store().read(keyId, never())).toEqual({ state: 'locked' });
      expect(await store().obtain(never())).toEqual({ state: 'locked' });
      expect(fake.items).toHaveLength(1);
    });

    it('does not create a key in a locked default collection', async () => {
      fake.behaviour.collectionLocked = true;
      expect(await store().obtain(never())).toEqual({ state: 'locked' });
      expect(fake.members).not.toContain('CreateItem');
    });

    it('treats a create that needs a prompt as locked', async () => {
      fake.behaviour.createNeedsPrompt = true;
      expect(await store().obtain(never())).toMatchObject({ state: 'locked' });
    });
  });

  it('fails when the service has no default collection', async () => {
    fake.behaviour.defaultCollection = '/';
    expect(await store().obtain(never())).toEqual({ state: 'failed', detail: 'the service has no default collection' });
  });

  it('fails, with its own reason, when the service offers only plain transfer', async () => {
    fake.behaviour.plainOnly = true;
    expect(await store().obtain(never())).toEqual({
      state: 'failed',
      detail: 'the service offers no encrypted transfer',
    });
    expect(fake.openSessionAlgorithms).toEqual([DH_ALGORITHM]);
  });

  it('reports no Secret Service on the bus as absent', async () => {
    fake.behaviour.serviceMissing = true;
    expect(await store().obtain(never())).toMatchObject({ state: 'absent' });
  });

  it.each([
    ['a socket nobody listens on', () => `unix:path=${served.path}-gone`],
    ['a tcp address', () => 'tcp:host=localhost,port=1'],
    ['disabled', () => 'disabled:'],
  ])('reports %s as absent', async (_name, address) => {
    expect(await store({ sessionBusAddress: address() }).obtain(never())).toMatchObject({ state: 'absent' });
  });

  it('gives up on a silent bus within its budget', async () => {
    fake.behaviour.silentAfterHello = true;
    const started = Date.now();
    expect(await store({ timeoutMs: 300 }).obtain(never())).toEqual({
      state: 'failed',
      detail: 'the Secret Service did not answer in time',
    });
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('stops when the caller aborts', async () => {
    fake.behaviour.silentAfterHello = true;
    const controller = new AbortController();
    const pending = store({ timeoutMs: 10_000 }).obtain(controller.signal);
    setTimeout(() => controller.abort(), 50);
    expect(await pending).toEqual({ state: 'failed', detail: 'cancelled' });
  });

  it('fails on a garbled reply instead of throwing', async () => {
    // A complete frame whose header field array overruns itself.
    fake.behaviour.garbage = Buffer.from('6c020001000000000500000008000000ffffffffffffffff', 'hex');
    expect(await store().obtain(never())).toMatchObject({ state: 'failed' });
  });

  it('fails when the bus hangs up mid-call', async () => {
    fake.behaviour.hangUp = true;
    expect(await store().obtain(never())).toMatchObject({ state: 'failed' });
  });
});
