/**
 * The relay channel handshake: Noise XX, client as initiator, host as responder, with prologue
 * `"b4m-relay/1" || 0x00 || hostId`. Payloads are UTF-8 JSON:
 *
 *   1. client -> host  (cleartext, hashed): {v: number[], introSecretId?: string}
 *   2. host -> client  (encrypted):         {v: number, hostName, introSecretId?, intro?: base64url, keyEpoch?: string}
 *   3. client -> host  (encrypted):         {deviceId, deviceName}
 *
 * `intro` and `keyEpoch` travel together or not at all. `keyEpoch` is the host key's epoch, an
 * unsigned 64-bit counter starting at 1, as a canonical decimal string ("1".."18446744073709551615");
 * any other value makes message 2 invalid.
 *
 * The trust checks live here, not with the caller: the client accepts its pinned host key, or a
 * key a valid intro vouches for, replacing a pin only with an intro of a higher epoch than the
 * pinned one. The host hands out a channel only for the key it has paired with `deviceId`. Key
 * comparisons are constant-time. Unknown payload fields are ignored so later versions can add them.
 */
import { z } from 'zod';
import { SecureChannel } from './channel';
import {
  KEY_BYTES,
  MAX_CHANNEL_VERSION,
  MAX_ID_LENGTH,
  MAX_KEY_EPOCH,
  MAX_NAME_LENGTH,
  MAX_OFFERED_VERSIONS,
  RELAY_PROLOGUE_LABEL,
  SUPPORTED_CHANNEL_VERSIONS,
} from './constants';
import { SecureChannelError } from './errors';
import { hostIdBytes, isKeyEpoch, verifyIntro } from './intro';
import { HandshakeState } from './noise';
import { concatBytes, constantTimeEqual, utf8 } from './primitives';

const BASE64URL_32_BYTES = /^[A-Za-z0-9_-]{43}$/;
/** A canonical decimal of at most 20 digits, no sign or leading zero; the range check is separate. */
const CANONICAL_EPOCH = /^[1-9][0-9]{0,19}$/;

const versionSchema = z.number().int().min(1).max(MAX_CHANNEL_VERSION);
const idSchema = z.string().min(1).max(MAX_ID_LENGTH);
const nameSchema = z.string().max(MAX_NAME_LENGTH);

const clientHelloSchema = z.object({
  v: z.array(versionSchema).min(1).max(MAX_OFFERED_VERSIONS),
  introSecretId: idSchema.optional(),
});
// One refine, not regex + refine: zod may run a refine after a failed regex, and BigInt() throws.
const keyEpochSchema = z.string().refine(value => CANONICAL_EPOCH.test(value) && BigInt(value) <= MAX_KEY_EPOCH);
const hostHelloSchema = z
  .object({
    v: versionSchema,
    hostName: nameSchema,
    introSecretId: idSchema.optional(),
    intro: z
      .string()
      .regex(BASE64URL_32_BYTES)
      // The last character carries 2 padding bits; refuse non-zero ones so every platform decodes alike.
      .refine(value => Buffer.from(value, 'base64url').toString('base64url') === value)
      .optional(),
    keyEpoch: keyEpochSchema.optional(),
  })
  .refine(hello => (hello.intro === undefined) === (hello.keyEpoch === undefined));
const clientIdentitySchema = z.object({
  deviceId: idSchema,
  deviceName: nameSchema,
});

export type ClientHelloPayload = z.infer<typeof clientHelloSchema>;
export type HostHelloPayload = z.infer<typeof hostHelloSchema>;
export type ClientIdentityPayload = z.infer<typeof clientIdentitySchema>;

const fatalDecoder = new TextDecoder('utf-8', { fatal: true });

export function encodePayload(payload: object): Uint8Array {
  return utf8(JSON.stringify(payload));
}

function decodePayload<T>(schema: z.ZodType<T>, bytes: Uint8Array): T {
  let raw: unknown;
  try {
    raw = JSON.parse(fatalDecoder.decode(bytes));
  } catch {
    throw new SecureChannelError('handshakeFailed');
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new SecureChannelError('handshakeFailed');
  return parsed.data;
}

export function relayPrologue(hostId: string): Uint8Array {
  return concatBytes(utf8(RELAY_PROLOGUE_LABEL), Uint8Array.of(0x00), hostIdBytes(hostId));
}

function highestSharedVersion(offered: readonly number[], supported: readonly number[]): number | null {
  let best: number | null = null;
  for (const version of offered) {
    if (supported.includes(version) && (best === null || version > best)) best = version;
  }
  return best;
}

/** Runs `step`; on any failure wipes the handshake so nothing can continue from a broken state. */
function failClosed<T>(handshake: HandshakeState, step: () => T): T {
  try {
    return step();
  } catch (error) {
    handshake.destroy();
    // Only protocol failures are SecureChannelErrors; a caller's own error (a wrong-length secret) passes through.
    throw error;
  }
}

/**
 * How the client came to trust the host key. `replacedPin`: a valid intro of a higher epoch than
 * the pin vouched for a key other than the pinned one.
 */
export type HostTrust = 'pinned' | 'introduced' | 'replacedPin';

/** A pinned host key and its epoch (1..2^64-1). */
export type PinnedHost = { publicKey: Uint8Array; keyEpoch: bigint };

/** The intro a host stored for a device, with the epoch of the host key it was made for. */
export type HostIntro = { intro: Uint8Array; keyEpoch: bigint };

export type RelayClientOptions = {
  hostId: string;
  staticPrivateKey: Uint8Array;
  deviceId: string;
  deviceName: string;
  /** The host key pinned for `hostId`, with its epoch, if any. */
  pinnedHost?: PinnedHost;
  /**
   * Its id is sent in message 1's cleartext whenever given, and only then. When to pass it is
   * the caller's policy, not this module's.
   */
  intro?: { introSecretId: string; introSecret: Uint8Array };
  versions?: readonly number[];
};

export type RelayClientResult = {
  /** Message 3, to send to the host. */
  message: Uint8Array;
  channel: SecureChannel;
  version: number;
  hostName: string;
  /** The authenticated host key: the caller pins it when `trust` is not `pinned`. */
  hostStaticKey: Uint8Array;
  /** The epoch to pin with `hostStaticKey`: the pinned one for `pinned`, the intro's otherwise. */
  hostKeyEpoch: bigint;
  trust: HostTrust;
};

export class RelayClientHandshake {
  private readonly handshake: HandshakeState;
  private readonly options: RelayClientOptions;
  private readonly versions: readonly number[];
  private step: 'hello' | 'hostHello' | 'done' = 'hello';

  constructor(options: RelayClientOptions) {
    this.options = options;
    this.versions = options.versions ?? SUPPORTED_CHANNEL_VERSIONS;
    // Checked here because the host refuses a bad message 3 only with a generic handshakeFailed.
    if (!clientIdentitySchema.safeParse({ deviceId: options.deviceId, deviceName: options.deviceName }).success) {
      throw new TypeError('deviceId must be 1..128 characters and deviceName at most 256');
    }
    if (options.pinnedHost) {
      if (options.pinnedHost.publicKey.byteLength !== KEY_BYTES) throw new TypeError('pinnedHost key must be 32 bytes');
      if (!isKeyEpoch(options.pinnedHost.keyEpoch)) throw new TypeError('pinnedHost keyEpoch must be in 1..2^64-1');
    }
    this.handshake = new HandshakeState({
      pattern: 'XX',
      initiator: true,
      prologue: relayPrologue(options.hostId),
      staticPrivateKey: options.staticPrivateKey,
    });
  }

  /** Message 1. */
  writeHello(): Uint8Array {
    this.advance('hello', 'hostHello');
    const payload: ClientHelloPayload = { v: [...this.versions] };
    if (this.options.intro) payload.introSecretId = this.options.intro.introSecretId;
    return failClosed(this.handshake, () => this.handshake.writeMessage(encodePayload(payload)));
  }

  /** Reads message 2, decides trust in the host key, and returns message 3 with the channel. */
  readHostHello(message: Uint8Array): RelayClientResult {
    this.advance('hostHello', 'done');
    return failClosed(this.handshake, () => {
      const hello = decodePayload(hostHelloSchema, this.handshake.readMessage(message));
      const hostStaticKey = this.handshake.getRemoteStaticKey();
      if (!hostStaticKey) throw new SecureChannelError('handshakeFailed');
      const { trust, hostKeyEpoch } = this.decideTrust(hostStaticKey, hello);
      if (!this.versions.includes(hello.v)) throw new SecureChannelError('versionMismatch');
      const identity: ClientIdentityPayload = {
        deviceId: this.options.deviceId,
        deviceName: this.options.deviceName,
      };
      const reply = this.handshake.writeMessage(encodePayload(identity));
      const channel = new SecureChannel(this.handshake.takeTransportCiphers());
      return {
        message: reply,
        channel,
        version: hello.v,
        hostName: hello.hostName,
        hostStaticKey,
        hostKeyEpoch,
        trust,
      };
    });
  }

  /** Abandons the handshake and wipes its secrets. */
  destroy(): void {
    this.step = 'done';
    this.handshake.destroy();
  }

  private decideTrust(hostStaticKey: Uint8Array, hello: HostHelloPayload): { trust: HostTrust; hostKeyEpoch: bigint } {
    const { pinnedHost } = this.options;
    if (pinnedHost && constantTimeEqual(pinnedHost.publicKey, hostStaticKey)) {
      return { trust: 'pinned', hostKeyEpoch: pinnedHost.keyEpoch };
    }
    const introEpoch = this.vouchedEpoch(hostStaticKey, hello);
    if (!pinnedHost) {
      if (introEpoch === null) throw new SecureChannelError('hostRefused');
      return { trust: 'introduced', hostKeyEpoch: introEpoch };
    }
    // A pin is replaced only by a strictly newer epoch, so a pin at 2^64-1 is never replaced.
    if (introEpoch === null || introEpoch <= pinnedHost.keyEpoch) throw new SecureChannelError('hostKeyChanged');
    return { trust: 'replacedPin', hostKeyEpoch: introEpoch };
  }

  /** The epoch a valid intro in `hello` vouches for `hostStaticKey` at, or null when there is none. */
  private vouchedEpoch(hostStaticKey: Uint8Array, hello: HostHelloPayload): bigint | null {
    const { intro } = this.options;
    if (intro === undefined || hello.intro === undefined || hello.keyEpoch === undefined) return null;
    if (hello.introSecretId !== intro.introSecretId) return null;
    const keyEpoch = BigInt(hello.keyEpoch);
    const presented = Buffer.from(hello.intro, 'base64url');
    return verifyIntro(intro.introSecret, this.options.hostId, hostStaticKey, keyEpoch, presented) ? keyEpoch : null;
  }

  private advance(expected: typeof this.step, next: typeof this.step): void {
    if (this.step !== expected) {
      this.destroy();
      throw new SecureChannelError('handshakeFailed');
    }
    this.step = next;
  }
}

export type RelayHostOptions = {
  hostId: string;
  staticPrivateKey: Uint8Array;
  hostName: string;
  versions?: readonly number[];
};

export type ClientHello = {
  /** The channel version this handshake will use: the highest both sides speak. */
  version: number;
  /** Present when the client asks for an intro: look it up and pass it to `writeHostHello`. */
  introSecretId?: string;
};

export type ClientIdentity = {
  deviceId: string;
  deviceName: string;
  /** Authenticated by the handshake; compared against the paired key by `acceptDevice`. */
  deviceStaticKey: Uint8Array;
};

/**
 * Host side. Call in order: `readClientHello`, `writeHostHello`, `readClientIdentity`,
 * `acceptDevice`. Only `acceptDevice` returns a channel, and only for the paired key.
 */
export class RelayHostHandshake {
  private readonly handshake: HandshakeState;
  private readonly options: RelayHostOptions;
  private readonly versions: readonly number[];
  private step: 'hello' | 'hostHello' | 'identity' | 'accept' | 'done' = 'hello';
  private version = 0;
  private introSecretId: string | undefined;
  private identity: ClientIdentity | null = null;

  constructor(options: RelayHostOptions) {
    if (!nameSchema.safeParse(options.hostName).success) throw new TypeError('hostName must be at most 256 characters');
    this.options = options;
    this.versions = options.versions ?? SUPPORTED_CHANNEL_VERSIONS;
    this.handshake = new HandshakeState({
      pattern: 'XX',
      initiator: false,
      prologue: relayPrologue(options.hostId),
      staticPrivateKey: options.staticPrivateKey,
    });
  }

  /** Reads message 1. Throws `versionMismatch` (close 4426) when no version is shared. */
  readClientHello(message: Uint8Array): ClientHello {
    this.advance('hello', 'hostHello');
    return failClosed(this.handshake, () => {
      const hello = decodePayload(clientHelloSchema, this.handshake.readMessage(message));
      const version = highestSharedVersion(hello.v, this.versions);
      if (version === null) throw new SecureChannelError('versionMismatch');
      this.version = version;
      this.introSecretId = hello.introSecretId;
      return hello.introSecretId === undefined ? { version } : { version, introSecretId: hello.introSecretId };
    });
  }

  /**
   * Message 2. `intro` is the stored intro for the requested `introSecretId`, with the epoch of the
   * host key it was made for, when the host has one.
   */
  writeHostHello(intro?: HostIntro): Uint8Array {
    this.advance('hostHello', 'identity');
    return failClosed(this.handshake, () => {
      const payload: HostHelloPayload = { v: this.version, hostName: this.options.hostName };
      if (intro !== undefined) {
        if (this.introSecretId === undefined || intro.intro.byteLength !== KEY_BYTES || !isKeyEpoch(intro.keyEpoch)) {
          throw new SecureChannelError('handshakeFailed');
        }
        payload.introSecretId = this.introSecretId;
        payload.intro = Buffer.from(intro.intro).toString('base64url');
        payload.keyEpoch = intro.keyEpoch.toString();
      }
      return this.handshake.writeMessage(encodePayload(payload));
    });
  }

  /** Reads message 3: who the client says it is, with the key it proved it holds. */
  readClientIdentity(message: Uint8Array): ClientIdentity {
    this.advance('identity', 'accept');
    return failClosed(this.handshake, () => {
      const identity = decodePayload(clientIdentitySchema, this.handshake.readMessage(message));
      const deviceStaticKey = this.handshake.getRemoteStaticKey();
      if (!deviceStaticKey) throw new SecureChannelError('handshakeFailed');
      this.identity = { deviceId: identity.deviceId, deviceName: identity.deviceName, deviceStaticKey };
      return { ...this.identity, deviceStaticKey: Uint8Array.from(deviceStaticKey) };
    });
  }

  /**
   * Hands out the channel only when `pairedPublicKey` (the key stored for the identity's
   * `deviceId`, or undefined when there is none) equals the key the client proved. Otherwise
   * throws `deviceRefused` (close 4403).
   */
  acceptDevice(pairedPublicKey: Uint8Array | undefined): SecureChannel {
    this.advance('accept', 'done');
    return failClosed(this.handshake, () => {
      const presented = this.identity?.deviceStaticKey;
      if (!presented || !pairedPublicKey || !constantTimeEqual(pairedPublicKey, presented)) {
        throw new SecureChannelError('deviceRefused');
      }
      return new SecureChannel(this.handshake.takeTransportCiphers());
    });
  }

  destroy(): void {
    this.step = 'done';
    this.handshake.destroy();
  }

  private advance(expected: typeof this.step, next: typeof this.step): void {
    if (this.step !== expected) {
      this.destroy();
      throw new SecureChannelError('handshakeFailed');
    }
    this.step = next;
  }
}
