import { getCiphers, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  MAX_ENVELOPE_BYTES,
  MAX_KEY_EPOCH,
  MAX_NOISE_MESSAGE_BYTES,
  NOISE_PROTOCOL_XX,
  SUPPORTED_CHANNEL_VERSIONS,
} from './constants';
import { SecureChannelError, type SecureChannelErrorCode } from './errors';
import { computeIntro, isHostId, verifyIntro } from './intro';
import { HandshakeState } from './noise';
import { PairingInitiatorHandshake, PairingResponderHandshake } from './pairingHandshake';
import { generateKeyPair } from './primitives';
import { encodePayload, relayPrologue, RelayClientHandshake, RelayHostHandshake } from './relayHandshake';
import { openSealedMessage, sealMessage } from './sealed';
import type { SecureChannel } from './channel';

const random = (length: number): Uint8Array => new Uint8Array(randomBytes(length));
const HOST_ID = '6a1f0c2e-9d8b-4c7a-b5e4-3f2a1b0c9d8e';

function expectError(action: () => unknown, code: SecureChannelErrorCode): void {
  let caught: unknown;
  try {
    action();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(SecureChannelError);
  expect((caught as SecureChannelError).code).toBe(code);
}

function parties() {
  const client = generateKeyPair();
  const host = generateKeyPair();
  return {
    client,
    host,
    newClient: (options: Partial<ConstructorParameters<typeof RelayClientHandshake>[0]> = {}) =>
      new RelayClientHandshake({
        hostId: HOST_ID,
        staticPrivateKey: client.privateKey,
        deviceId: 'device-1',
        deviceName: 'Phone',
        pinnedHost: { publicKey: host.publicKey, keyEpoch: 1n },
        ...options,
      }),
    newHost: (options: Partial<ConstructorParameters<typeof RelayHostHandshake>[0]> = {}) =>
      new RelayHostHandshake({ hostId: HOST_ID, staticPrivateKey: host.privateKey, hostName: 'Desk', ...options }),
  };
}

function connect(): { client: SecureChannel; host: SecureChannel } {
  const { client: clientKeys, newClient, newHost } = parties();
  const client = newClient();
  const host = newHost();
  host.readClientHello(client.writeHello());
  const result = client.readHostHello(host.writeHostHello());
  host.readClientIdentity(result.message);
  return { client: result.channel, host: host.acceptDevice(clientKeys.publicKey) };
}

function deliver(records: Uint8Array[], receiver: SecureChannel): Uint8Array | null {
  let envelope: Uint8Array | null = null;
  for (const record of records) envelope = receiver.decryptRecord(record);
  return envelope;
}

describe('relay handshake', () => {
  it('connects with fresh keys and carries envelopes both ways', () => {
    const { client, host } = connect();
    const request = new TextEncoder().encode('{"jsonrpc":"2.0","id":1,"method":"host/info"}');
    expect(deliver(client.encryptEnvelope(request), host)).toEqual(request);
    const large = random(200_000);
    const received = deliver(host.encryptEnvelope(large), client);
    // Buffer.compare, not toEqual: vitest's deep equality walks 200k elements one by one.
    expect(received && Buffer.compare(received, large)).toBe(0);
    expect(client.handshakeHash).toEqual(host.handshakeHash);
  });

  it('reports the request for an intro and the negotiated version to the host', () => {
    const { newClient, newHost } = parties();
    const host = newHost();
    const hello = host.readClientHello(
      newClient({ intro: { introSecretId: 'intro-9', introSecret: random(32) } }).writeHello()
    );
    expect(hello).toEqual({ version: Math.max(...SUPPORTED_CHANNEL_VERSIONS), introSecretId: 'intro-9' });
  });

  it('introduces an unpinned host through a valid intro and tells the caller to pin', () => {
    const { host: hostKeys, newClient, newHost } = parties();
    const introSecret = random(32);
    const client = newClient({ pinnedHost: undefined, intro: { introSecretId: 'i', introSecret } });
    const host = newHost();
    host.readClientHello(client.writeHello());
    const intro = computeIntro(introSecret, HOST_ID, hostKeys.publicKey, 3n);
    const result = client.readHostHello(host.writeHostHello({ intro, keyEpoch: 3n }));
    expect(result.trust).toBe('introduced');
    expect(result.hostStaticKey).toEqual(hostKeys.publicKey);
    expect(result.hostKeyEpoch).toBe(3n);
  });

  it('refuses to write an intro whose epoch is out of range', () => {
    for (const keyEpoch of [0n, MAX_KEY_EPOCH + 1n]) {
      const { newClient, newHost } = parties();
      const host = newHost();
      host.readClientHello(newClient({ intro: { introSecretId: 'i', introSecret: random(32) } }).writeHello());
      expectError(() => host.writeHostHello({ intro: random(32), keyEpoch }), 'handshakeFailed');
    }
  });

  it('refuses a pinned epoch out of range', () => {
    const { host: hostKeys, newClient } = parties();
    for (const keyEpoch of [0n, MAX_KEY_EPOCH + 1n]) {
      expect(() => newClient({ pinnedHost: { publicKey: hostKeys.publicKey, keyEpoch } })).toThrow(TypeError);
    }
  });

  it('refuses device and host names the peer would reject', () => {
    const { newClient, newHost } = parties();
    expect(() => newClient({ deviceId: '' })).toThrow(TypeError);
    expect(() => newClient({ deviceId: 'd'.repeat(129) })).toThrow(TypeError);
    expect(() => newClient({ deviceName: 'x'.repeat(257) })).toThrow(TypeError);
    expect(() => newHost({ hostName: 'x'.repeat(257) })).toThrow(TypeError);
  });

  it.each([
    ['an intro without keyEpoch', { intro: 'A'.repeat(43) }],
    ['a keyEpoch without intro', { keyEpoch: '1' }],
    ['keyEpoch 0', { intro: 'A'.repeat(43), keyEpoch: '0' }],
    ['keyEpoch 2^64', { intro: 'A'.repeat(43), keyEpoch: (MAX_KEY_EPOCH + 1n).toString() }],
    ['a keyEpoch with a leading zero', { intro: 'A'.repeat(43), keyEpoch: '01' }],
    ['a signed keyEpoch', { intro: 'A'.repeat(43), keyEpoch: '+1' }],
    ['a keyEpoch that is not a number', { intro: 'A'.repeat(43), keyEpoch: 'x1' }],
    ['a numeric keyEpoch', { intro: 'A'.repeat(43), keyEpoch: 1 }],
  ])('refuses a message 2 carrying %s', (_label, fields) => {
    const { host: hostKeys, newClient } = parties();
    const client = newClient({ pinnedHost: undefined, intro: { introSecretId: 'i', introSecret: random(32) } });
    const rogueHost = new HandshakeState({
      pattern: 'XX',
      initiator: false,
      prologue: relayPrologue(HOST_ID),
      staticPrivateKey: hostKeys.privateKey,
    });
    rogueHost.readMessage(client.writeHello());
    const payload = encodePayload({ v: 1, hostName: 'x', introSecretId: 'i', ...fields });
    expectError(() => client.readHostHello(rogueHost.writeMessage(payload)), 'handshakeFailed');
  });

  it('passes a caller error through instead of reporting it as a protocol failure', () => {
    const { host: hostKeys, newClient, newHost } = parties();
    const client = newClient({ pinnedHost: undefined, intro: { introSecretId: 'i', introSecret: random(16) } });
    const host = newHost();
    host.readClientHello(client.writeHello());
    const message2 = host.writeHostHello({
      intro: computeIntro(random(32), HOST_ID, hostKeys.publicKey, 1n),
      keyEpoch: 1n,
    });
    expect(() => client.readHostHello(message2)).toThrow(TypeError);
  });

  it('refuses calls out of order and stays failed afterwards', () => {
    const { newHost } = parties();
    const host = newHost();
    expectError(() => host.writeHostHello(), 'handshakeFailed');
    expectError(() => host.readClientHello(new Uint8Array(40)), 'handshakeFailed');
  });

  it('cannot hand out a channel twice', () => {
    const { client: clientKeys, newClient, newHost } = parties();
    const client = newClient();
    const host = newHost();
    host.readClientHello(client.writeHello());
    host.readClientIdentity(client.readHostHello(host.writeHostHello()).message);
    host.acceptDevice(clientKeys.publicKey);
    expectError(() => host.acceptDevice(clientKeys.publicKey), 'handshakeFailed');
  });

  it('refuses a device after a failed acceptance, even with the right key', () => {
    const { client: clientKeys, newClient, newHost } = parties();
    const client = newClient();
    const host = newHost();
    host.readClientHello(client.writeHello());
    host.readClientIdentity(client.readHostHello(host.writeHostHello()).message);
    expectError(() => host.acceptDevice(generateKeyPair().publicKey), 'deviceRefused');
    expectError(() => host.acceptDevice(clientKeys.publicKey), 'handshakeFailed');
  });

  it('refuses an intro the client did not ask for', () => {
    const { newClient, newHost } = parties();
    const host = newHost();
    host.readClientHello(newClient().writeHello());
    expectError(() => host.writeHostHello({ intro: random(32), keyEpoch: 1n }), 'handshakeFailed');
  });

  it('refuses a host answering a version the client did not offer', () => {
    const { host: hostKeys, newClient } = parties();
    const client = newClient({ versions: [1] });
    const rogueHost = new HandshakeState({
      pattern: 'XX',
      initiator: false,
      prologue: relayPrologue(HOST_ID),
      staticPrivateKey: hostKeys.privateKey,
    });
    rogueHost.readMessage(client.writeHello());
    expectError(
      () => client.readHostHello(rogueHost.writeMessage(encodePayload({ v: 2, hostName: 'x' }))),
      'versionMismatch'
    );
  });

  it('reports an untrusted host key, not a version mismatch, when the host also answers an unsupported version', () => {
    const { newClient } = parties();
    const client = newClient({ versions: [1] });
    const rogueHost = new HandshakeState({
      pattern: 'XX',
      initiator: false,
      prologue: relayPrologue(HOST_ID),
      staticPrivateKey: generateKeyPair().privateKey,
    });
    rogueHost.readMessage(client.writeHello());
    expectError(
      () => client.readHostHello(rogueHost.writeMessage(encodePayload({ v: 2, hostName: 'x' }))),
      'hostKeyChanged'
    );
  });

  it('refuses an intro whose trailing padding bits are not zero', () => {
    const { host: hostKeys, newClient } = parties();
    const client = newClient({ pinnedHost: undefined, intro: { introSecretId: 'i', introSecret: random(32) } });
    const rogueHost = new HandshakeState({
      pattern: 'XX',
      initiator: false,
      prologue: relayPrologue(HOST_ID),
      staticPrivateKey: hostKeys.privateKey,
    });
    rogueHost.readMessage(client.writeHello());
    const payload = { v: 1, hostName: 'x', introSecretId: 'i', intro: 'A'.repeat(42) + 'B', keyEpoch: '1' };
    expectError(() => client.readHostHello(rogueHost.writeMessage(encodePayload(payload))), 'handshakeFailed');
  });

  it('refuses a host name over 256 characters', () => {
    const { host: hostKeys, newClient } = parties();
    const client = newClient();
    const rogueHost = new HandshakeState({
      pattern: 'XX',
      initiator: false,
      prologue: relayPrologue(HOST_ID),
      staticPrivateKey: hostKeys.privateKey,
    });
    rogueHost.readMessage(client.writeHello());
    const payload = { v: 1, hostName: 'x'.repeat(257) };
    expectError(() => client.readHostHello(rogueHost.writeMessage(encodePayload(payload))), 'handshakeFailed');
  });

  it('has the host refuse a client offering more than 16 versions', () => {
    const { client: clientKeys, newHost } = parties();
    const rogueClient = new HandshakeState({
      pattern: 'XX',
      initiator: true,
      prologue: relayPrologue(HOST_ID),
      staticPrivateKey: clientKeys.privateKey,
    });
    const versions = Array.from({ length: 17 }, (_unused, index) => index + 1);
    const message = rogueClient.writeMessage(encodePayload({ v: versions }));
    expectError(() => newHost().readClientHello(message), 'handshakeFailed');
  });

  it('refuses an intro answered under an introSecretId the client did not ask for', () => {
    const { host: hostKeys, newClient } = parties();
    const introSecret = random(32);
    const client = newClient({ pinnedHost: undefined, intro: { introSecretId: 'i', introSecret } });
    const rogueHost = new HandshakeState({
      pattern: 'XX',
      initiator: false,
      prologue: relayPrologue(HOST_ID),
      staticPrivateKey: hostKeys.privateKey,
    });
    rogueHost.readMessage(client.writeHello());
    // A valid intro under the client's own secret, labelled with another id.
    const intro = computeIntro(introSecret, HOST_ID, hostKeys.publicKey, 1n);
    const payload = {
      v: 1,
      hostName: 'x',
      introSecretId: 'j',
      intro: Buffer.from(intro).toString('base64url'),
      keyEpoch: '1',
    };
    expectError(() => client.readHostHello(rogueHost.writeMessage(encodePayload(payload))), 'hostRefused');
  });

  it.each([
    ['not JSON', new TextEncoder().encode('{nope')],
    ['not UTF-8', Uint8Array.of(0xff, 0xfe)],
    ['missing deviceId', encodePayload({ deviceName: 'x' })],
    ['oversized name', encodePayload({ deviceId: 'd', deviceName: 'x'.repeat(257) })],
  ])('refuses a message 3 payload that is %s', (_label, payload) => {
    const { client: clientKeys, host: hostKeys, newHost } = parties();
    const host = newHost();
    const rogueClient = new HandshakeState({
      pattern: 'XX',
      initiator: true,
      prologue: relayPrologue(HOST_ID),
      staticPrivateKey: clientKeys.privateKey,
    });
    host.readClientHello(rogueClient.writeMessage(encodePayload({ v: [1] })));
    rogueClient.readMessage(host.writeHostHello());
    expect(rogueClient.getRemoteStaticKey()).toEqual(hostKeys.publicKey);
    expectError(() => host.readClientIdentity(rogueClient.writeMessage(payload)), 'handshakeFailed');
  });

  it('refuses a handshake message over the Noise limit', () => {
    const { newHost } = parties();
    expectError(() => newHost().readClientHello(new Uint8Array(MAX_NOISE_MESSAGE_BYTES + 1)), 'handshakeFailed');
  });

  it('refuses a short message 2', () => {
    const { newClient } = parties();
    const client = newClient();
    client.writeHello();
    expectError(() => client.readHostHello(generateKeyPair().publicKey), 'handshakeFailed');
  });
});

describe('channel', () => {
  it('refuses to send an envelope over the limit and stays usable', () => {
    const { client, host } = connect();
    expectError(() => client.encryptEnvelope(new Uint8Array(MAX_ENVELOPE_BYTES + 1)), 'envelopeTooLarge');
    const envelope = Uint8Array.of(1, 2, 3);
    expect(deliver(client.encryptEnvelope(envelope), host)).toEqual(envelope);
  });

  it('closes for good on the first bad record', () => {
    const { client, host } = connect();
    const [record] = client.encryptEnvelope(Uint8Array.of(1));
    const tampered = Uint8Array.from(record);
    tampered[0] ^= 0x01;
    expectError(() => host.decryptRecord(tampered), 'decryptFailed');
    expect(host.isClosed).toBe(true);
    expectError(() => host.decryptRecord(record), 'closed');
    expectError(() => host.encryptEnvelope(Uint8Array.of(1)), 'closed');
  });

  it('refuses use after close', () => {
    const { client } = connect();
    client.close();
    client.close();
    expectError(() => client.encryptEnvelope(Uint8Array.of(1)), 'closed');
  });
});

describe('pairing handshake', () => {
  it('pairs with the right code and key, and hands the responder the device key', () => {
    const phone = generateKeyPair();
    const desktop = generateKeyPair();
    const psk = random(32);
    const initiator = new PairingInitiatorHandshake({
      staticPrivateKey: phone.privateKey,
      psk,
      expectedResponderKey: desktop.publicKey,
    });
    const responder = new PairingResponderHandshake({ staticPrivateKey: desktop.privateKey, psk });
    const { message, channel } = initiator.readResponderHello(responder.readHello(initiator.writeHello()));
    const desktopChannel = responder.readFinish(message);
    expect(desktopChannel.remoteStaticKey).toEqual(phone.publicKey);
    const envelope = new TextEncoder().encode('{"deviceId":"d"}');
    expect(deliver(channel.encryptEnvelope(envelope), desktopChannel)).toEqual(envelope);
  });

  it('refuses a psk that is not 32 bytes', () => {
    expect(
      () => new PairingResponderHandshake({ staticPrivateKey: generateKeyPair().privateKey, psk: new Uint8Array(16) })
    ).toThrow(SecureChannelError);
  });
});

describe('noise handshake options', () => {
  it('requires a psk exactly for XXpsk3', () => {
    const { privateKey } = generateKeyPair();
    const prologue = new Uint8Array(0);
    expectError(
      () =>
        new HandshakeState({ pattern: 'XX', initiator: true, prologue, staticPrivateKey: privateKey, psk: random(32) }),
      'handshakeFailed'
    );
    expectError(
      () => new HandshakeState({ pattern: 'XXpsk3', initiator: true, prologue, staticPrivateKey: privateKey }),
      'handshakeFailed'
    );
  });
});

describe('intros', () => {
  const introSecret = random(32);
  const hostKey = generateKeyPair().publicKey;

  it('throws computing an intro for an epoch out of range, and never verifies one', () => {
    const intro = computeIntro(introSecret, HOST_ID, hostKey, MAX_KEY_EPOCH);
    for (const keyEpoch of [0n, -1n, MAX_KEY_EPOCH + 1n]) {
      expect(() => computeIntro(introSecret, HOST_ID, hostKey, keyEpoch)).toThrow(TypeError);
      expect(verifyIntro(introSecret, HOST_ID, hostKey, keyEpoch, intro)).toBe(false);
    }
  });

  it('binds the epoch', () => {
    const intro = computeIntro(introSecret, HOST_ID, hostKey, 1n);
    expect(verifyIntro(introSecret, HOST_ID, hostKey, 1n, intro)).toBe(true);
    expect(verifyIntro(introSecret, HOST_ID, hostKey, 2n, intro)).toBe(false);
  });
});

describe('host ids', () => {
  it('accepts only lowercase canonical UUIDs', () => {
    expect(isHostId(HOST_ID)).toBe(true);
    expect(isHostId(HOST_ID.toUpperCase())).toBe(false);
    expect(isHostId(`${HOST_ID}0`)).toBe(false);
    expect(() => relayPrologue('not-a-uuid')).toThrow(TypeError);
  });
});

describe('sealed messages', () => {
  it('opens only for the recipient, under the pinned host key', () => {
    const host = generateKeyPair();
    const otherHost = generateKeyPair();
    const phone = generateKeyPair();
    const plaintext = new TextEncoder().encode('{"v":1}');
    const sealed = sealMessage({
      hostId: HOST_ID,
      hostStaticPrivateKey: host.privateKey,
      recipientPublicKey: phone.publicKey,
      plaintext,
    });
    const open = (hostPublicKey: Uint8Array) =>
      openSealedMessage({ hostId: HOST_ID, hostPublicKey, recipientPrivateKey: phone.privateKey, sealed });
    expect(open(host.publicKey)).toEqual(plaintext);
    expectError(() => open(otherHost.publicKey), 'decryptFailed');
  });

  it('uses a fresh ephemeral key per message', () => {
    const host = generateKeyPair();
    const phone = generateKeyPair();
    const seal = () =>
      sealMessage({
        hostId: HOST_ID,
        hostStaticPrivateKey: host.privateKey,
        recipientPublicKey: phone.publicKey,
        plaintext: Uint8Array.of(1),
      });
    expect(seal().subarray(0, 32)).not.toEqual(seal().subarray(0, 32));
  });
});

describe('runtime', () => {
  it(`has the ${NOISE_PROTOCOL_XX} AEAD`, () => {
    expect(getCiphers()).toContain('aes-256-gcm');
  });

  // `pnpm test:electron-crypto` sets this so a run that silently fell back to Node fails.
  it.runIf(process.env.SECURE_CHANNEL_EXPECT_ELECTRON === '1')(
    `runs under Electron ${process.versions.electron ?? '(not Electron)'}`,
    () => {
      expect(process.versions.electron).toMatch(/^\d+\./);
    }
  );
});
