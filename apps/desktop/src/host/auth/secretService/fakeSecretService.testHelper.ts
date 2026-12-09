import { getDiffieHellman, hkdfSync, randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decodeMessage, encodeMessage, frameLength, type DBusMessage } from './message';
import { createTransferCipher, DH_ALGORITHM, type TransferCipher } from './sessionCrypto';
import { isVariant, type DBusValue } from './wire';

/**
 * A Secret Service test double served over a real Unix socket. It plays both the bus daemon
 * (SASL, Hello) and org.freedesktop.secrets, and records what clients send so tests can assert
 * on the wire. `handleServiceCall` is also used to register it behind a real dbus-daemon.
 */
export type FakeItem = { path: string; attributes: Map<string, string>; secret: Buffer; locked: boolean };

export type FakeBehaviour = {
  /** The default alias; '/' for none. */
  defaultCollection: string;
  collectionLocked: boolean;
  createNeedsPrompt: boolean;
  /** OpenSession refuses the DH algorithm, as a service offering only `plain` would. */
  plainOnly: boolean;
  /** Every Secret Service call fails with ServiceUnknown. */
  serviceMissing: boolean;
  /** After Hello, nothing is ever answered. */
  silentAfterHello: boolean;
  /** The first Secret Service call is answered with these bytes instead of a reply. */
  garbage: Buffer | null;
  /** The first Secret Service call closes the connection. */
  hangUp: boolean;
  /** GetSecret answers NoSuchObject, as for an item deleted after it was listed. */
  itemVanishes: boolean;
};

export const COLLECTION_PATH = '/org/freedesktop/secrets/collection/login';

export class FakeSecretService {
  readonly items: FakeItem[] = [];
  readonly members: string[] = [];
  readonly openSessionAlgorithms: string[] = [];
  readonly received: Buffer[] = [];
  /** The header flags of every call addressed to the service. */
  readonly callFlags: number[] = [];
  behaviour: FakeBehaviour = {
    defaultCollection: COLLECTION_PATH,
    collectionLocked: false,
    createNeedsPrompt: false,
    plainOnly: false,
    serviceMissing: false,
    silentAfterHello: false,
    garbage: null,
    hangUp: false,
    itemVanishes: false,
  };
  private readonly sessions = new Map<string, TransferCipher>();
  private nextId = 1;

  addItem(attributes: Record<string, string>, secret: Buffer, locked = false): FakeItem {
    const item = {
      path: `${COLLECTION_PATH}/${this.nextId++}`,
      attributes: new Map(Object.entries(attributes)),
      secret,
      locked,
    };
    this.items.push(item);
    return item;
  }

  receivedBytes(): Buffer {
    return Buffer.concat(this.received);
  }

  /** The reply to one call addressed to org.freedesktop.secrets. */
  handleServiceCall(call: DBusMessage): Omit<DBusMessage, 'serial' | 'replySerial'> {
    const member = call.member ?? '';
    this.members.push(member);
    const ok = (signature: string, body: DBusValue[]) => ({ type: 'method_return' as const, signature, body });
    const error = (errorName: string) => ({ type: 'error' as const, errorName, signature: '', body: [] });
    if (this.behaviour.serviceMissing) return error('org.freedesktop.DBus.Error.ServiceUnknown');

    switch (member) {
      case 'OpenSession': {
        const [algorithm, input] = call.body as [string, DBusValue];
        this.openSessionAlgorithms.push(algorithm);
        if (this.behaviour.plainOnly || algorithm !== DH_ALGORITHM)
          return error('org.freedesktop.DBus.Error.NotSupported');
        if (!isVariant(input) || !Buffer.isBuffer(input.value)) return error('org.freedesktop.DBus.Error.InvalidArgs');
        const dh = getDiffieHellman('modp2');
        const publicKey = dh.generateKeys();
        const key = Buffer.from(
          hkdfSync('sha256', dh.computeSecret(input.value), Buffer.alloc(0), Buffer.alloc(0), 16)
        );
        const path = `/org/freedesktop/secrets/session/s${this.nextId++}`;
        this.sessions.set(path, createTransferCipher(key));
        return ok('vo', [{ signature: 'ay', value: publicKey }, path]);
      }
      case 'SearchItems': {
        const [pairs] = call.body as [[string, string][]];
        const matches = this.items.filter(item => pairs.every(([key, value]) => item.attributes.get(key) === value));
        return ok('aoao', [
          matches.filter(i => !i.locked).map(i => i.path),
          matches.filter(i => i.locked).map(i => i.path),
        ]);
      }
      case 'GetSecret': {
        const item = this.items.find(i => i.path === call.path);
        const session = this.sessions.get((call.body as [string])[0]);
        if (!item || !session || this.behaviour.itemVanishes) return error('org.freedesktop.Secret.Error.NoSuchObject');
        if (item.locked) return error('org.freedesktop.Secret.Error.IsLocked');
        const sealed = session.encrypt(item.secret);
        return ok('(oayays)', [[(call.body as [string])[0], sealed.iv, sealed.value, 'application/octet-stream']]);
      }
      case 'Get': {
        const [iface, name] = call.body as [string, string];
        if (iface === 'org.freedesktop.Secret.Item' && name === 'Attributes') {
          const item = this.items.find(i => i.path === call.path);
          if (!item) return error('org.freedesktop.Secret.Error.NoSuchObject');
          return ok('v', [{ signature: 'a{ss}', value: [...item.attributes.entries()] }]);
        }
        if (iface === 'org.freedesktop.Secret.Collection' && name === 'Locked') {
          return ok('v', [{ signature: 'b', value: this.behaviour.collectionLocked }]);
        }
        return error('org.freedesktop.DBus.Error.UnknownProperty');
      }
      case 'ReadAlias':
        return ok('o', [this.behaviour.defaultCollection]);
      case 'CreateItem': {
        if (this.behaviour.createNeedsPrompt) return ok('oo', ['/', '/org/freedesktop/secrets/prompt/p1']);
        const [properties, secret, replace] = call.body as [
          [string, DBusValue][],
          [string, Buffer, Buffer, string],
          boolean,
        ];
        if (replace !== false) return error('org.freedesktop.DBus.Error.InvalidArgs');
        const session = this.sessions.get(secret[0]);
        if (!session) return error('org.freedesktop.Secret.Error.NoSession');
        const attributes = properties.find(([key]) => key === 'org.freedesktop.Secret.Item.Attributes')?.[1];
        if (!isVariant(attributes)) return error('org.freedesktop.DBus.Error.InvalidArgs');
        const item = this.addItem(
          Object.fromEntries(attributes.value as [string, string][]),
          session.decrypt(secret[1], secret[2])
        );
        return ok('oo', [item.path, '/']);
      }
      default:
        return error('org.freedesktop.DBus.Error.UnknownMethod');
    }
  }
}

/** Serves `fake` on a fresh socket; `address` is a DBUS_SESSION_BUS_ADDRESS value. */
export async function serveFakeSecretService(
  fake: FakeSecretService
): Promise<{ address: string; path: string; close(): Promise<void> }> {
  // A Unix socket path is capped near 104 bytes on macOS; a CI runner's tmpdir can be long.
  const base = tmpdir().length > 60 ? '/tmp' : tmpdir();
  const directory = await mkdtemp(join(base, 'b4m-ss-'));
  const path = join(directory, 'bus');
  const sockets = new Set<Socket>();
  const server: Server = createServer(socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
    serveConnection(fake, socket);
  });
  try {
    await withinBudget(
      new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(path, () => {
          server.off('error', reject);
          resolve();
        });
      }),
      `listen on ${path}`
    );
  } catch (error) {
    server.close();
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
  return {
    address: `unix:path=${path}`,
    path,
    async close() {
      for (const socket of sockets) socket.destroy();
      await withinBudget(new Promise<void>(resolve => server.close(() => resolve())), `close ${path}`);
      await rm(directory, { recursive: true, force: true });
    },
  };
}

const SETUP_BUDGET_MS = 5_000;

/** Fails fast with a named step instead of letting a stuck socket run into the 30 s hook timeout. */
async function withinBudget<T>(work: Promise<T>, step: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`fake Secret Service: ${step} did not settle within ${SETUP_BUDGET_MS} ms`)),
      SETUP_BUDGET_MS
    );
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function serveConnection(fake: FakeSecretService, socket: Socket): void {
  let phase: 'auth' | 'begin' | 'messages' = 'auth';
  let pending = Buffer.alloc(0);
  let serial = 1;
  let serviceCalls = 0;

  socket.on('data', (chunk: Buffer) => {
    fake.received.push(Buffer.from(chunk));
    pending = Buffer.concat([pending, chunk]);
    if (phase === 'auth') {
      const end = pending.indexOf('\r\n');
      if (end < 0) return;
      const line = pending.subarray(0, end).toString('latin1');
      pending = pending.subarray(end + 2);
      if (!/^\0AUTH EXTERNAL [0-9a-f]+$/.test(line)) {
        socket.write('REJECTED EXTERNAL\r\n');
        return;
      }
      socket.write(`OK ${randomBytes(16).toString('hex')}\r\n`);
      phase = 'begin';
    }
    if (phase === 'begin') {
      if (pending.length < 7) return;
      if (pending.subarray(0, 7).toString('latin1') !== 'BEGIN\r\n') {
        socket.destroy();
        return;
      }
      pending = pending.subarray(7);
      phase = 'messages';
    }
    for (;;) {
      const length = frameLength(pending);
      if (length === null || pending.length < length) return;
      const call = decodeMessage(pending.subarray(0, length));
      pending = pending.subarray(length);
      if (call.type !== 'method_call') continue;
      if (call.member === 'Hello') {
        socket.write(
          encodeMessage({
            type: 'method_return',
            serial: serial++,
            replySerial: call.serial,
            signature: 's',
            body: [':1.7'],
          })
        );
        continue;
      }
      if (fake.behaviour.silentAfterHello) continue;
      fake.callFlags.push(call.flags ?? 0);
      serviceCalls++;
      if (serviceCalls === 1 && fake.behaviour.hangUp) {
        socket.destroy();
        return;
      }
      if (serviceCalls === 1 && fake.behaviour.garbage) {
        socket.write(fake.behaviour.garbage);
        continue;
      }
      socket.write(encodeMessage({ ...fake.handleServiceCall(call), serial: serial++, replySerial: call.serial }));
    }
  });
}
