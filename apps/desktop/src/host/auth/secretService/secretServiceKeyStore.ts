import { randomBytes, randomUUID } from 'node:crypto';
import {
  KEY_ID_PATTERN,
  WRAPPING_KEY_BYTES,
  type KeyLookup,
  type KeyObtained,
  type KeyUnavailable,
  type WrappingKeyStore,
} from '../wrappingKeyStore';
import { resolveSessionBus } from './busAddress';
import { DBusTransportError, openBusConnection, type DBusClient, type MethodReply } from './connection';
import { createDhOffer, DH_ALGORITHM, type TransferCipher } from './sessionCrypto';
import { isVariant, type DBusValue } from './wire';

/** Whole-operation budget: connect, authenticate, open the session and every call. */
export const SECRET_SERVICE_TIMEOUT_MS = 5_000;

const SERVICE = 'org.freedesktop.secrets';
const SERVICE_PATH = '/org/freedesktop/secrets';
const SERVICE_INTERFACE = 'org.freedesktop.Secret.Service';
const ITEM_INTERFACE = 'org.freedesktop.Secret.Item';
const COLLECTION_INTERFACE = 'org.freedesktop.Secret.Collection';
const PROPERTIES_INTERFACE = 'org.freedesktop.DBus.Properties';
const NO_PROMPT = '/';

const ATTRIBUTE_SCHEMA = 'xdg:schema';
const ATTRIBUTE_APPLICATION = 'application';
const ATTRIBUTE_DATA_DIRECTORY = 'b4m-host-data-dir';
const ATTRIBUTE_KEY_ID = 'b4m-host-key-id';
const SCHEMA = 'com.bike4mind.HostKey';
const APPLICATION = 'b4m-host';
const ITEM_LABEL = 'Bike4Mind host key';

/** Error names that mean nothing serves the Secret Service on this bus. */
const ABSENT_ERRORS = new Set([
  'org.freedesktop.DBus.Error.ServiceUnknown',
  'org.freedesktop.DBus.Error.NameHasNoOwner',
  'org.freedesktop.DBus.Error.Spawn.ServiceNotFound',
  'org.freedesktop.DBus.Error.Spawn.ExecFailed',
  'org.freedesktop.DBus.Error.Spawn.ChildExited',
]);
const LOCKED_ERROR = 'org.freedesktop.Secret.Error.IsLocked';
const NOT_SUPPORTED_ERROR = 'org.freedesktop.DBus.Error.NotSupported';
const NO_SUCH_OBJECT_ERROR = 'org.freedesktop.Secret.Error.NoSuchObject';

export type SecretServiceKeyStoreOptions = {
  /** The data directory the key protects; stored as an item attribute so it can be found again. */
  dataDirectory: string;
  /** The value of DBUS_SESSION_BUS_ADDRESS, read once by the caller. */
  sessionBusAddress: string | undefined;
  uid: number;
  timeoutMs?: number;
};

/** Ends an operation early with a typed result; never escapes the store. */
class Unavailable extends Error {
  constructor(readonly result: KeyUnavailable) {
    super(result.state);
  }
}

/** The service no longer has an item it just listed. */
class RemovedItem extends Error {}

type Context = { client: DBusClient; session: string; transfer: TransferCipher; signal: AbortSignal };

/**
 * The wrapping key in the freedesktop Secret Service (gnome-keyring, KeePassXC, KDE's ksecretd),
 * over the session bus with this package's own D-Bus client. Every secret crosses the bus under
 * the {@link DH_ALGORITHM} session. A locked item or collection is reported, never prompted for.
 */
export function createSecretServiceKeyStore(options: SecretServiceKeyStoreOptions): WrappingKeyStore {
  const timeoutMs = options.timeoutMs ?? SECRET_SERVICE_TIMEOUT_MS;

  const run = async <T extends { state: 'found' } | { state: 'missing' }>(
    signal: AbortSignal,
    work: (context: Context) => Promise<T>
  ): Promise<T | KeyUnavailable> => {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
    const address = await resolveSessionBus(options.sessionBusAddress, options.uid);
    if (!address) return { state: 'absent', detail: 'no session bus' };
    let client: DBusClient;
    try {
      client = await openBusConnection(address, options.uid, deadline);
    } catch (err) {
      return fromThrown(err);
    }
    let transfer: TransferCipher | undefined;
    try {
      const opened = await openSession(client, deadline);
      transfer = opened.transfer;
      return await work({ client, session: opened.session, transfer, signal: deadline });
    } catch (err) {
      return fromThrown(err);
    } finally {
      transfer?.dispose();
      client.close();
    }
  };

  return {
    backend: 'secret-service',
    read(keyId, signal) {
      if (!KEY_ID_PATTERN.test(keyId))
        return Promise.resolve({ state: 'failed', detail: 'the key reference is malformed' });
      return run<Extract<KeyLookup, { state: 'found' | 'missing' }>>(signal, context => readKey(context, keyId));
    },
    obtain(signal) {
      return run<Extract<KeyObtained, { state: 'found' }>>(signal, context =>
        obtainKey(context, options.dataDirectory)
      );
    },
  };
}

async function readKey(
  context: Context,
  keyId: string
): Promise<{ state: 'found'; key: Buffer } | { state: 'missing' }> {
  const { unlocked, locked } = await searchItems(context, {
    [ATTRIBUTE_APPLICATION]: APPLICATION,
    [ATTRIBUTE_KEY_ID]: keyId,
  });
  const item = unlocked[0];
  if (item) {
    try {
      return { state: 'found', key: await getKey(context, item) };
    } catch (err) {
      // Deleted between the search and the read.
      if (err instanceof RemovedItem) return { state: 'missing' };
      throw err;
    }
  }
  if (locked.length > 0) throw new Unavailable({ state: 'locked' });
  return { state: 'missing' };
}

async function obtainKey(
  context: Context,
  dataDirectory: string
): Promise<{ state: 'found'; keyId: string; key: Buffer }> {
  const { unlocked, locked } = await searchItems(context, {
    [ATTRIBUTE_APPLICATION]: APPLICATION,
    [ATTRIBUTE_DATA_DIRECTORY]: dataDirectory,
  });
  const existing = unlocked[0];
  if (existing) {
    const keyId = (await getAttributes(context, existing)).get(ATTRIBUTE_KEY_ID);
    if (!keyId || !KEY_ID_PATTERN.test(keyId))
      throw new Unavailable({ state: 'failed', detail: 'a stored key has no valid id' });
    return { state: 'found', keyId, key: await getKey(context, existing) };
  }
  if (locked.length > 0) throw new Unavailable({ state: 'locked' });

  const collection = await defaultCollection(context);
  const keyId = randomUUID();
  const key = randomBytes(WRAPPING_KEY_BYTES);
  let sealed: { iv: Buffer; value: Buffer };
  try {
    sealed = context.transfer.encrypt(key);
  } finally {
    key.fill(0);
  }
  const attributes: DBusValue[] = Object.entries({
    [ATTRIBUTE_SCHEMA]: SCHEMA,
    [ATTRIBUTE_APPLICATION]: APPLICATION,
    [ATTRIBUTE_DATA_DIRECTORY]: dataDirectory,
    [ATTRIBUTE_KEY_ID]: keyId,
  });
  const reply = await callChecked(context, {
    path: collection,
    interface: COLLECTION_INTERFACE,
    member: 'CreateItem',
    signature: 'a{sv}(oayays)b',
    body: [
      [
        [`${ITEM_INTERFACE}.Label`, { signature: 's', value: ITEM_LABEL }],
        [`${ITEM_INTERFACE}.Attributes`, { signature: 'a{ss}', value: attributes }],
      ],
      [context.session, sealed.iv, sealed.value, 'application/octet-stream'],
      false,
    ],
  });
  const [, prompt] = expectBody(reply, 'oo');
  if (prompt !== NO_PROMPT) throw new Unavailable({ state: 'locked', detail: 'storing the key needs a prompt' });

  const readBack = await readKey(context, keyId);
  if (readBack.state !== 'found')
    throw new Unavailable({ state: 'failed', detail: 'the new key could not be read back' });
  return { state: 'found', keyId, key: readBack.key };
}

async function openSession(
  client: DBusClient,
  signal: AbortSignal
): Promise<{ session: string; transfer: TransferCipher }> {
  const offer = createDhOffer();
  const reply = await client.call(
    {
      destination: SERVICE,
      path: SERVICE_PATH,
      interface: SERVICE_INTERFACE,
      member: 'OpenSession',
      signature: 'sv',
      body: [DH_ALGORITHM, { signature: 'ay', value: offer.publicKey }],
    },
    signal
  );
  if (!reply.ok && reply.errorName === NOT_SUPPORTED_ERROR) {
    throw new Unavailable({ state: 'failed', detail: 'the service offers no encrypted transfer' });
  }
  const [output, session] = expectBody(checked(reply), 'vo');
  if (
    !isVariant(output) ||
    output.signature !== 'ay' ||
    !Buffer.isBuffer(output.value) ||
    typeof session !== 'string'
  ) {
    throw new Unavailable({ state: 'failed', detail: 'the service sent an unexpected session reply' });
  }
  try {
    return { session, transfer: offer.complete(output.value) };
  } catch {
    throw new Unavailable({ state: 'failed', detail: 'the service sent an invalid session key' });
  }
}

async function searchItems(
  context: Context,
  attributes: Record<string, string>
): Promise<{ unlocked: string[]; locked: string[] }> {
  const reply = await callChecked(context, {
    path: SERVICE_PATH,
    interface: SERVICE_INTERFACE,
    member: 'SearchItems',
    signature: 'a{ss}',
    body: [Object.entries(attributes)],
  });
  const [unlocked, locked] = expectBody(reply, 'aoao');
  return { unlocked: unlocked as string[], locked: locked as string[] };
}

async function getKey(context: Context, item: string): Promise<Buffer> {
  const reply = await callChecked(context, {
    path: item,
    interface: ITEM_INTERFACE,
    member: 'GetSecret',
    signature: 'o',
    body: [context.session],
  });
  const [secret] = expectBody(reply, '(oayays)');
  const [, parameters, value] = secret as readonly [string, Buffer, Buffer, string];
  let key: Buffer;
  try {
    key = context.transfer.decrypt(parameters, value);
  } catch {
    throw new Unavailable({ state: 'failed', detail: 'a stored key could not be decrypted in transfer' });
  }
  if (key.length !== WRAPPING_KEY_BYTES) {
    key.fill(0);
    throw new Unavailable({ state: 'failed', detail: 'a stored key has the wrong length' });
  }
  return key;
}

async function getAttributes(context: Context, item: string): Promise<Map<string, string>> {
  const value = await getProperty(context, item, ITEM_INTERFACE, 'Attributes', 'a{ss}');
  return new Map(value as readonly (readonly [string, string])[]);
}

async function defaultCollection(context: Context): Promise<string> {
  const reply = await callChecked(context, {
    path: SERVICE_PATH,
    interface: SERVICE_INTERFACE,
    member: 'ReadAlias',
    signature: 's',
    body: ['default'],
  });
  const [collection] = expectBody(reply, 'o');
  if (collection === NO_PROMPT)
    throw new Unavailable({ state: 'failed', detail: 'the service has no default collection' });
  if (await getProperty(context, collection as string, COLLECTION_INTERFACE, 'Locked', 'b')) {
    throw new Unavailable({ state: 'locked' });
  }
  return collection as string;
}

async function getProperty(
  context: Context,
  path: string,
  iface: string,
  name: string,
  signature: string
): Promise<DBusValue> {
  const reply = await callChecked(context, {
    path,
    interface: PROPERTIES_INTERFACE,
    member: 'Get',
    signature: 'ss',
    body: [iface, name],
  });
  const [variant] = expectBody(reply, 'v');
  if (!isVariant(variant) || variant.signature !== signature) {
    throw new Unavailable({ state: 'failed', detail: `the service sent an unexpected ${name} property` });
  }
  return variant.value;
}

function callChecked(
  context: Context,
  call: { path: string; interface: string; member: string; signature: string; body: DBusValue[] }
) {
  return context.client.call({ destination: SERVICE, ...call }, context.signal).then(checked);
}

/** Maps an error reply to its typed result. */
function checked(reply: MethodReply): Extract<MethodReply, { ok: true }> {
  if (reply.ok) return reply;
  if (ABSENT_ERRORS.has(reply.errorName))
    throw new Unavailable({ state: 'absent', detail: 'no Secret Service on the session bus' });
  if (reply.errorName === LOCKED_ERROR) throw new Unavailable({ state: 'locked' });
  if (reply.errorName === NO_SUCH_OBJECT_ERROR) throw new RemovedItem();
  throw new Unavailable({ state: 'failed', detail: `the service answered ${safeErrorName(reply.errorName)}` });
}

function expectBody(reply: Extract<MethodReply, { ok: true }>, signature: string): readonly DBusValue[] {
  if (reply.signature !== signature) {
    throw new Unavailable({ state: 'failed', detail: 'the service sent a reply of an unexpected type' });
  }
  return reply.body;
}

/** An error name is the peer's text: kept only when it is a plain dotted name, and capped. */
function safeErrorName(name: string): string {
  return /^[A-Za-z0-9_.]{1,120}$/.test(name) ? name : 'an unnamed error';
}

function fromThrown(err: unknown): KeyUnavailable {
  if (err instanceof Unavailable) return err.result;
  if (err instanceof RemovedItem) return { state: 'failed', detail: 'a stored key was removed while it was read' };
  if (err instanceof DBusTransportError) {
    switch (err.kind) {
      case 'connect-failed':
        return { state: 'absent', detail: 'the session bus is not reachable' };
      case 'timeout':
        return { state: 'failed', detail: 'the Secret Service did not answer in time' };
      case 'aborted':
        return { state: 'failed', detail: 'cancelled' };
      default:
        return { state: 'failed', detail: err.message };
    }
  }
  return { state: 'failed', detail: 'an unexpected error in the Secret Service client' };
}
