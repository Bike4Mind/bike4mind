/**
 * Runs every vector in `apps/desktop/protocol/secure-channel-vectors.json`. The Swift and Kotlin
 * clients run the same file; see `apps/desktop/protocol/README.md` for what each section means.
 */
import { describe, expect, it } from 'vitest';
import {
  bytes,
  envelopeBytes,
  hex,
  rawRelayChannels,
  relayVector,
  sendRekeyRecord,
  streamHasher,
  text,
  vectors,
  type RelayVector,
  type Transport,
} from './__fixtures__/vectorFile';
import type { SecureChannel } from './channel';
import {
  MAX_ENVELOPE_BYTES,
  MAX_KEY_EPOCH,
  MAX_NOISE_MESSAGE_BYTES,
  MAX_RECORD_DATA_BYTES,
  RECORDS_PER_REKEY,
  SECURE_CHANNEL_CLOSE_CODES,
} from './constants';
import { SecureChannelError, type SecureChannelErrorCode } from './errors';
import { computeIntro, verifyIntro } from './intro';
import { CipherState, HandshakeState, type HandshakePattern } from './noise';
import { PairingInitiatorHandshake, PairingResponderHandshake } from './pairingHandshake';
import {
  relayPrologue,
  RelayClientHandshake,
  RelayHostHandshake,
  type HostIntro,
  type HostTrust,
  type PinnedHost,
} from './relayHandshake';
import { openSealedMessage, sealMessage } from './sealed';
import { withFixedEphemeral } from './testing';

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

function identityOf(vector: RelayVector): { deviceId: string; deviceName: string } {
  return JSON.parse(text(vector.messages[2].payload)) as { deviceId: string; deviceName: string };
}

function hostNameOf(vector: RelayVector): string {
  return (JSON.parse(text(vector.messages[1].payload)) as { hostName: string }).hostName;
}

function relayClient(
  vector: RelayVector,
  overrides: { pinnedHost?: PinnedHost | null; versions?: number[] } = {}
): RelayClientHandshake {
  const identity = identityOf(vector);
  const pinned =
    overrides.pinnedHost === undefined
      ? vector.introSecret
        ? undefined
        : { publicKey: bytes(vector.hostStaticPublic), keyEpoch: BigInt(vector.hostKeyEpoch) }
      : (overrides.pinnedHost ?? undefined);
  return withFixedEphemeral(
    bytes(vector.clientEphemeral),
    () =>
      new RelayClientHandshake({
        hostId: vector.hostId,
        staticPrivateKey: bytes(vector.clientStatic),
        deviceId: identity.deviceId,
        deviceName: identity.deviceName,
        pinnedHost: pinned,
        intro:
          vector.introSecretId && vector.introSecret
            ? { introSecretId: vector.introSecretId, introSecret: bytes(vector.introSecret) }
            : undefined,
        versions: overrides.versions ?? vector.clientVersions,
      })
  );
}

function relayHost(vector: RelayVector, hostId = vector.hostId): RelayHostHandshake {
  return withFixedEphemeral(
    bytes(vector.hostEphemeral),
    () =>
      new RelayHostHandshake({
        hostId,
        staticPrivateKey: bytes(vector.hostStatic),
        hostName: hostNameOf(vector),
        versions: vector.hostVersions,
      })
  );
}

function hostIntroFor(vector: RelayVector, introSecretId: string | undefined): HostIntro | undefined {
  if (!introSecretId || !vector.introSecret) return undefined;
  const keyEpoch = BigInt(vector.hostKeyEpoch);
  return {
    intro: computeIntro(bytes(vector.introSecret), vector.hostId, bytes(vector.hostStaticPublic), keyEpoch),
    keyEpoch,
  };
}

/** Runs a relay handshake vector end to end through the public API, checking every byte. */
function establishRelay(vector: RelayVector): {
  client: SecureChannel;
  host: SecureChannel;
  trust: HostTrust;
  hostKeyEpoch: bigint;
} {
  const client = relayClient(vector);
  const host = relayHost(vector);
  const message1 = client.writeHello();
  expect(hex(message1)).toBe(vector.messages[0].ciphertext);
  const hello = host.readClientHello(message1);
  const message2 = host.writeHostHello(hostIntroFor(vector, hello.introSecretId));
  expect(hex(message2)).toBe(vector.messages[1].ciphertext);
  const result = client.readHostHello(message2);
  expect(hex(result.message)).toBe(vector.messages[2].ciphertext);
  expect(hex(result.hostStaticKey)).toBe(vector.hostStaticPublic);
  const identity = host.readClientIdentity(result.message);
  expect(identity).toMatchObject(identityOf(vector));
  expect(hex(identity.deviceStaticKey)).toBe(vector.clientStaticPublic);
  const channel = host.acceptDevice(bytes(vector.clientStaticPublic));
  expect(hex(result.channel.handshakeHash)).toBe(vector.handshakeHash);
  expect(hex(channel.handshakeHash)).toBe(vector.handshakeHash);
  return { client: result.channel, host: channel, trust: result.trust, hostKeyEpoch: result.hostKeyEpoch };
}

function checkTransport(sender: SecureChannel, receiver: SecureChannel, transport: Transport): void {
  const records = sender.encryptEnvelope(bytes(transport.envelope));
  expect(records.map(hex)).toEqual(transport.records);
  let received: Uint8Array | null = null;
  for (const record of records) received = receiver.decryptRecord(record);
  expect(received && hex(received)).toBe(transport.envelope);
}

describe('secure channel vectors', () => {
  it('is the format this code reads, with matching constants', () => {
    expect(vectors.format).toBe('b4m-secure-channel-vectors/1');
    expect(vectors.constants).toEqual({
      maxNoiseMessageBytes: MAX_NOISE_MESSAGE_BYTES,
      maxRecordDataBytes: MAX_RECORD_DATA_BYTES,
      recordsPerRekey: RECORDS_PER_REKEY,
      maxEnvelopeBytes: MAX_ENVELOPE_BYTES,
      closeCodes: SECURE_CHANNEL_CLOSE_CODES,
    });
    expect(relayPrologue(vectors.relayHandshakes[0].hostId)).toEqual(bytes(vectors.relayHandshakes[0].prologue));
  });

  describe('published Noise vectors', () => {
    it.each(vectors.noise.map(vector => [`${vector.source} ${vector.protocolName}`, vector] as const))(
      '%s',
      (_name, vector) => {
        const pattern: HandshakePattern = vector.protocolName.includes('XXpsk3') ? 'XXpsk3' : 'XX';
        const make = (initiator: boolean): HandshakeState => {
          const psks = initiator ? vector.initPsks : vector.respPsks;
          return withFixedEphemeral(
            bytes(initiator ? vector.initEphemeral : vector.respEphemeral),
            () =>
              new HandshakeState({
                pattern,
                initiator,
                prologue: bytes(initiator ? vector.initPrologue : vector.respPrologue),
                staticPrivateKey: bytes(initiator ? vector.initStatic : vector.respStatic),
                psk: psks.length > 0 ? bytes(psks[0]) : undefined,
              })
          );
        };
        const initiator = make(true);
        const responder = make(false);
        vector.messages.slice(0, 3).forEach((message, index) => {
          const [writer, reader] = index % 2 === 0 ? [initiator, responder] : [responder, initiator];
          const ciphertext = writer.writeMessage(bytes(message.payload));
          expect(hex(ciphertext)).toBe(message.ciphertext);
          expect(hex(reader.readMessage(ciphertext))).toBe(message.payload);
        });
        if (vector.handshakeHash) expect(hex(initiator.getHandshakeHash())).toBe(vector.handshakeHash);
        const initiatorCiphers = initiator.takeTransportCiphers();
        const responderCiphers = responder.takeTransportCiphers();
        vector.messages.slice(3).forEach((message, offset) => {
          const fromInitiator = (offset + 3) % 2 === 0;
          const send = fromInitiator ? initiatorCiphers.send : responderCiphers.send;
          const receive = fromInitiator ? responderCiphers.receive : initiatorCiphers.receive;
          const ciphertext = send.encryptWithAd(new Uint8Array(0), bytes(message.payload));
          expect(hex(ciphertext)).toBe(message.ciphertext);
          expect(hex(receive.decryptWithAd(new Uint8Array(0), ciphertext))).toBe(message.payload);
        });
      }
    );
  });

  describe('relay handshakes', () => {
    it.each(vectors.relayHandshakes.map(vector => [vector.id, vector] as const))('%s', (_id, vector) => {
      const { client, host, trust, hostKeyEpoch } = establishRelay(vector);
      expect(trust).toBe(vector.introSecret ? 'introduced' : 'pinned');
      expect(hostKeyEpoch).toBe(BigInt(vector.hostKeyEpoch));
      for (const transport of vector.transport) {
        if (transport.direction === 'clientToHost') checkTransport(client, host, transport);
        else checkTransport(host, client, transport);
      }
    });
  });

  describe('pairing handshakes', () => {
    it.each(vectors.pairingHandshakes.map(vector => [vector.id, vector] as const))('%s', (_id, vector) => {
      expect(text(vector.prologue)).toBe('b4m-pair/1');
      const initiator = withFixedEphemeral(
        bytes(vector.initiatorEphemeral),
        () =>
          new PairingInitiatorHandshake({
            staticPrivateKey: bytes(vector.initiatorStatic),
            psk: bytes(vector.psk),
            expectedResponderKey: bytes(vector.responderStaticPublic),
          })
      );
      const responder = withFixedEphemeral(
        bytes(vector.responderEphemeral),
        () =>
          new PairingResponderHandshake({
            staticPrivateKey: bytes(vector.responderStatic),
            psk: bytes(vector.psk),
          })
      );
      const message1 = initiator.writeHello();
      expect(hex(message1)).toBe(vector.messages[0].ciphertext);
      const message2 = responder.readHello(message1);
      expect(hex(message2)).toBe(vector.messages[1].ciphertext);
      const { message: message3, channel: initiatorChannel } = initiator.readResponderHello(message2);
      expect(hex(message3)).toBe(vector.messages[2].ciphertext);
      const responderChannel = responder.readFinish(message3);
      expect(hex(responderChannel.remoteStaticKey)).toBe(vector.initiatorStaticPublic);
      expect(hex(responderChannel.handshakeHash)).toBe(vector.handshakeHash);
      for (const transport of vector.transport) checkTransport(initiatorChannel, responderChannel, transport);
    });
  });

  describe('records', () => {
    it.each(vectors.records.map(vector => [vector.id, vector] as const))('%s', (_id, vector) => {
      const { client, host } = establishRelay(relayVector(vector.handshake));
      const [sender, receiver] = vector.direction === 'clientToHost' ? [client, host] : [host, client];
      for (const envelope of vector.envelopes) {
        const plaintext = envelopeBytes(envelope.length, envelope.patternIndex);
        const records = sender.encryptEnvelope(plaintext);
        const hasher = streamHasher();
        records.forEach(record => hasher.add(record));
        expect(records.map(record => record.byteLength)).toEqual(envelope.recordLengths);
        expect(records).toHaveLength(envelope.recordCount);
        expect(hasher.digest()).toBe(envelope.recordsSha256);
        if (envelope.records) expect(records.map(hex)).toEqual(envelope.records);
        records.slice(0, -1).forEach(record => expect(receiver.decryptRecord(record)).toBeNull());
        const received = receiver.decryptRecord(records[records.length - 1]);
        expect(received && Buffer.compare(received, plaintext)).toBe(0);
      }
    });
  });

  describe('rekey', () => {
    // Fast-forwards both ends to just before each boundary: a record's key depends only on how
    // many boundaries precede it, so this checks every sample without the 131k-record run, which
    // `vectors.rekey.repo.test.ts` does in full (with the stream hash).
    it.each(vectors.rekey.map(vector => [vector.id, vector] as const))('%s at each boundary', (_id, vector) => {
      const { clientSend, hostReceive, client, host } = rawRelayChannels(relayVector(vector.handshake));
      const samples = vector.samples.map(sample => sample.index);
      const windows = [
        [0, 2],
        [RECORDS_PER_REKEY - 2, RECORDS_PER_REKEY + 2],
        [2 * RECORDS_PER_REKEY - 2, 2 * RECORDS_PER_REKEY + 2],
      ];
      expect(Math.max(...samples)).toBeLessThan(2 * RECORDS_PER_REKEY + 2);
      const checked = new Set<number>();
      for (const [from, to] of windows) {
        clientSend.setNonce(BigInt(from));
        hostReceive.setNonce(BigInt(from));
        for (let index = from; index < to; index++) {
          const record = sendRekeyRecord(client, host, index);
          const sample = vector.samples.find(candidate => candidate.index === index);
          if (sample) {
            expect(hex(record)).toBe(sample.ciphertext);
            checked.add(index);
          }
        }
      }
      expect([...checked].sort((a, b) => a - b)).toEqual(samples);
    });
  });

  describe('cipher', () => {
    it.each(vectors.cipher.map(vector => [vector.id, vector] as const))('%s', (_id, vector) => {
      const ad = bytes(vector.ad);
      const sender = new CipherState();
      const receiver = new CipherState();
      sender.initializeKey(bytes(vector.key));
      receiver.initializeKey(bytes(vector.key));
      if (vector.rekeyed) {
        sender.rekey();
        receiver.rekey();
        const direct = new CipherState();
        direct.initializeKey(bytes(vector.rekeyed));
        direct.setNonce(BigInt(vector.nonce));
        expect(hex(direct.encryptWithAd(ad, bytes(vector.plaintext)))).toBe(vector.ciphertext);
      }
      sender.setNonce(BigInt(vector.nonce));
      receiver.setNonce(BigInt(vector.nonce));
      const ciphertext = sender.encryptWithAd(ad, bytes(vector.plaintext));
      expect(hex(ciphertext)).toBe(vector.ciphertext);
      expect(hex(receiver.decryptWithAd(ad, ciphertext))).toBe(vector.plaintext);
      if (vector.thenError) {
        const code = vector.thenError;
        expectError(() => sender.encryptWithAd(ad, bytes(vector.plaintext)), code);
        expectError(() => receiver.decryptWithAd(ad, ciphertext), code);
      }
    });
  });

  describe('intros', () => {
    it.each(vectors.intros.map(vector => [vector.id, vector] as const))('%s', (_id, vector) => {
      const secret = bytes(vector.introSecret);
      const hostKey = bytes(vector.hostPublicKey);
      const keyEpoch = BigInt(vector.keyEpoch);
      expect(hex(computeIntro(secret, vector.hostId, hostKey, keyEpoch))).toBe(vector.intro);
      expect(verifyIntro(secret, vector.hostId, hostKey, keyEpoch, bytes(vector.intro))).toBe(true);
      const altered = bytes(vector.intro);
      altered[0] ^= 0x01;
      expect(verifyIntro(secret, vector.hostId, hostKey, keyEpoch, altered)).toBe(false);
      const otherEpoch = keyEpoch === MAX_KEY_EPOCH ? keyEpoch - 1n : keyEpoch + 1n;
      expect(verifyIntro(secret, vector.hostId, hostKey, otherEpoch, bytes(vector.intro))).toBe(false);
    });
  });

  describe('sealed messages', () => {
    it.each(vectors.sealed.map(vector => [vector.id, vector] as const))('%s', (_id, vector) => {
      const sealed = withFixedEphemeral(bytes(vector.ephemeral), () =>
        sealMessage({
          hostId: vector.hostId,
          hostStaticPrivateKey: bytes(vector.hostStatic),
          recipientPublicKey: bytes(vector.recipientPublicKey),
          plaintext: bytes(vector.plaintext),
        })
      );
      expect(hex(sealed)).toBe(vector.sealed);
      const opened = openSealedMessage({
        hostId: vector.hostId,
        hostPublicKey: bytes(vector.hostPublicKey),
        recipientPrivateKey: bytes(vector.recipientStatic),
        sealed,
      });
      expect(hex(opened)).toBe(vector.plaintext);
    });
  });

  describe('handshake failures', () => {
    const pairingVector = vectors.pairingHandshakes[0];

    it.each(vectors.failures.handshake.map(vector => [vector.id, vector] as const))('%s', (_id, failure) => {
      if (failure.handshake === 'pairing') {
        const initiator = withFixedEphemeral(
          bytes(pairingVector.initiatorEphemeral),
          () =>
            new PairingInitiatorHandshake({
              staticPrivateKey: bytes(pairingVector.initiatorStatic),
              psk: bytes(pairingVector.psk),
              expectedResponderKey: bytes(failure.expectedResponderKey ?? pairingVector.responderStaticPublic),
            })
        );
        const responder = withFixedEphemeral(
          bytes(pairingVector.responderEphemeral),
          () =>
            new PairingResponderHandshake({
              staticPrivateKey: bytes(pairingVector.responderStatic),
              psk: bytes(failure.responderPsk ?? pairingVector.psk),
            })
        );
        const message2 = responder.readHello(initiator.writeHello());
        if (failure.side === 'initiator') {
          expectError(() => initiator.readResponderHello(message2), failure.error!);
          return;
        }
        const { message } = initiator.readResponderHello(message2);
        expectError(() => responder.readFinish(message), failure.error!);
        return;
      }

      const vector = relayVector(failure.handshake);
      const client = relayClient(vector, {
        pinnedHost:
          failure.pinnedHost === undefined
            ? undefined
            : failure.pinnedHost === null
              ? null
              : { publicKey: bytes(failure.pinnedHost.publicKey), keyEpoch: BigInt(failure.pinnedHost.keyEpoch) },
        versions: failure.clientVersions,
      });
      const host = relayHost(vector, failure.hostIdSeenByHost);
      const replace = (index: number, message: Uint8Array): Uint8Array =>
        failure.replaceMessage?.index === index ? bytes(failure.replaceMessage.ciphertext) : message;

      const message1 = replace(0, client.writeHello());
      if (failure.side === 'host' && failure.clientVersions) {
        expectError(() => host.readClientHello(message1), failure.error!);
        expect(failure.closeCode).toBe(SECURE_CHANNEL_CLOSE_CODES.versionMismatch);
        return;
      }
      const hello = host.readClientHello(message1);
      if (failure.side === 'host' && failure.replaceMessage?.index === 0) {
        expectError(() => host.writeHostHello(hostIntroFor(vector, hello.introSecretId)), failure.error!);
        return;
      }
      const intro = failure.hostIntro
        ? { intro: bytes(failure.hostIntro.intro), keyEpoch: BigInt(failure.hostIntro.keyEpoch) }
        : hostIntroFor(vector, hello.introSecretId);
      const message2 = replace(1, host.writeHostHello(intro));
      if (failure.side === 'client') {
        if (failure.expectTrust) {
          const result = client.readHostHello(message2);
          expect(result.trust).toBe(failure.expectTrust);
          expect(result.hostKeyEpoch).toBe(BigInt(failure.expectHostKeyEpoch!));
        } else {
          expectError(() => client.readHostHello(message2), failure.error!);
        }
        return;
      }
      const { message: message3 } = client.readHostHello(message2);
      host.readClientIdentity(message3);
      const paired = failure.pairedPublicKey ? bytes(failure.pairedPublicKey) : undefined;
      expectError(() => host.acceptDevice(paired), failure.error!);
      expect(failure.closeCode).toBe(SECURE_CHANNEL_CLOSE_CODES.deviceRefused);
    });
  });

  describe('record failures', () => {
    it.each(vectors.failures.record.map(vector => [vector.id, vector] as const))('%s', (_id, failure) => {
      const { clientSend, host } = rawRelayChannels(relayVector('relay-pinned'));
      let deliver: Uint8Array[];
      if (failure.deliver) {
        deliver = failure.deliver.map(bytes);
      } else if (failure.deliverZeroBytesOfLength !== undefined) {
        deliver = [new Uint8Array(failure.deliverZeroBytesOfLength)];
      } else {
        const data = envelopeBytes(MAX_RECORD_DATA_BYTES, 0);
        const plaintext = new Uint8Array(1 + data.byteLength);
        plaintext.set(data, 1);
        deliver = Array.from({ length: failure.craftFullContinuationRecords ?? 0 }, () =>
          clientSend.encryptWithAd(new Uint8Array(0), plaintext)
        );
        if (failure.craftFinalData !== undefined) {
          const final = Uint8Array.of(0x01, ...bytes(failure.craftFinalData));
          deliver.push(clientSend.encryptWithAd(new Uint8Array(0), final));
        }
      }
      expect(deliver.length).toBeGreaterThan(failure.failsAt);
      deliver.forEach((record, index) => {
        if (index < failure.failsAt) {
          host.decryptRecord(record);
        } else if (index === failure.failsAt) {
          expectError(() => host.decryptRecord(record), failure.error);
          expect(host.isClosed).toBe(true);
        }
      });
    });
  });

  describe('sealed failures', () => {
    it.each(vectors.failures.sealed.map(vector => [vector.id, vector] as const))('%s', (_id, failure) => {
      expectError(
        () =>
          openSealedMessage({
            hostId: failure.hostId,
            hostPublicKey: bytes(failure.hostPublicKey),
            recipientPrivateKey: bytes(failure.recipientStatic),
            sealed: bytes(failure.sealed),
          }),
        failure.error
      );
    });
  });
});
