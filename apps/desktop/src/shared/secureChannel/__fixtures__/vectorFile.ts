/**
 * Loads `apps/desktop/protocol/secure-channel-vectors.json` and the helpers its tests share.
 * Format: `apps/desktop/protocol/README.md`.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { SecureChannel } from '../channel';
import type { SecureChannelErrorCode } from '../errors';
import { CipherState, HandshakeState } from '../noise';
import type { HostTrust } from '../relayHandshake';
import { withFixedEphemeral } from '../testing';

export type Message = { payload: string; ciphertext: string };
export type PublishedVector = {
  source: string;
  protocolName: string;
  initPrologue: string;
  initPsks: string[];
  initStatic: string;
  initEphemeral: string;
  respPrologue: string;
  respPsks: string[];
  respStatic: string;
  respEphemeral: string;
  handshakeHash?: string;
  messages: Message[];
};
export type Transport = { direction: string; envelope: string; records: string[] };
export type RelayVector = {
  id: string;
  hostId: string;
  prologue: string;
  clientStatic: string;
  clientStaticPublic: string;
  clientEphemeral: string;
  hostStatic: string;
  hostStaticPublic: string;
  hostEphemeral: string;
  clientVersions: number[];
  hostVersions: number[];
  /** Decimal. The pinned key's epoch when there is no `introSecret`, else the epoch the host's intro carries. */
  hostKeyEpoch: string;
  introSecretId?: string;
  introSecret?: string;
  messages: Message[];
  handshakeHash: string;
  transport: Transport[];
};
export type PairingVector = {
  id: string;
  prologue: string;
  psk: string;
  initiatorStatic: string;
  initiatorStaticPublic: string;
  initiatorEphemeral: string;
  responderStatic: string;
  responderStaticPublic: string;
  responderEphemeral: string;
  messages: Message[];
  handshakeHash: string;
  transport: Transport[];
};
export type EnvelopeVector = {
  length: number;
  patternIndex: number;
  recordCount: number;
  recordLengths: number[];
  recordsSha256: string;
  records?: string[];
};
export type RecordsVector = {
  id: string;
  handshake: string;
  direction: 'clientToHost' | 'hostToClient';
  envelopes: EnvelopeVector[];
};
export type RekeyVector = {
  id: string;
  handshake: string;
  envelopeCount: number;
  samples: { index: number; ciphertext: string }[];
  recordsSha256: string;
};
export type CipherVector = {
  id: string;
  key: string;
  nonce: string;
  ad: string;
  plaintext: string;
  ciphertext: string;
  rekeyed?: string;
  thenError?: SecureChannelErrorCode;
};
export type IntroVector = {
  id: string;
  introSecret: string;
  hostId: string;
  hostPublicKey: string;
  /** Decimal. */
  keyEpoch: string;
  intro: string;
};
export type SealedVector = {
  id: string;
  hostId: string;
  hostStatic: string;
  hostPublicKey: string;
  recipientStatic: string;
  recipientPublicKey: string;
  ephemeral: string;
  plaintext: string;
  sealed: string;
};
export type HandshakeFailure = {
  id: string;
  handshake: string;
  side: 'client' | 'host' | 'initiator' | 'responder';
  error?: SecureChannelErrorCode;
  closeCode?: number;
  expectTrust?: HostTrust;
  /** Decimal: the `hostKeyEpoch` the client reports with `expectTrust`. */
  expectHostKeyEpoch?: string;
  replaceMessage?: { index: number; ciphertext: string };
  hostIdSeenByHost?: string;
  clientVersions?: number[];
  /** Replaces the vector's pin; null means no pin. Epochs are decimal. */
  pinnedHost?: { publicKey: string; keyEpoch: string } | null;
  /** Replaces the intro the host sends. */
  hostIntro?: { intro: string; keyEpoch: string };
  pairedPublicKey?: string | null;
  responderPsk?: string;
  expectedResponderKey?: string;
};
export type RecordFailure = {
  id: string;
  deliver?: string[];
  deliverZeroBytesOfLength?: number;
  craftFullContinuationRecords?: number;
  /** Data (hex) of one `0x01` record crafted after the continuation records. */
  craftFinalData?: string;
  failsAt: number;
  error: SecureChannelErrorCode;
};
export type SealedFailure = {
  id: string;
  hostId: string;
  hostPublicKey: string;
  recipientStatic: string;
  sealed: string;
  error: SecureChannelErrorCode;
};
export type VectorFile = {
  format: string;
  constants: {
    maxNoiseMessageBytes: number;
    maxRecordDataBytes: number;
    recordsPerRekey: number;
    maxEnvelopeBytes: number;
    closeCodes: { deviceRefused: number; versionMismatch: number };
  };
  noise: PublishedVector[];
  relayHandshakes: RelayVector[];
  pairingHandshakes: PairingVector[];
  records: RecordsVector[];
  rekey: RekeyVector[];
  cipher: CipherVector[];
  intros: IntroVector[];
  sealed: SealedVector[];
  failures: { handshake: HandshakeFailure[]; record: RecordFailure[]; sealed: SealedFailure[] };
};

const VECTOR_PATH = resolve(__dirname, '../../../../protocol/secure-channel-vectors.json');
export const vectors = JSON.parse(readFileSync(VECTOR_PATH, 'utf8')) as VectorFile;

export const bytes = (hex: string): Uint8Array => new Uint8Array(Buffer.from(hex, 'hex'));
export const hex = (value: Uint8Array): string => Buffer.from(value).toString('hex');
export const text = (value: string): string => Buffer.from(value, 'hex').toString('utf8');

/** Envelope `index`'s bytes: byte `i` is `(i + 7 * index) mod 251`. */
export function envelopeBytes(length: number, index: number): Uint8Array {
  const cycle = Buffer.alloc(251);
  for (let i = 0; i < cycle.length; i++) cycle[i] = (i + 7 * index) % 251;
  // fill() repeats the 251-byte cycle natively; a per-byte loop over 16 MiB is slow.
  return new Uint8Array(Buffer.alloc(length).fill(cycle));
}

/** SHA-256 over each record as `u32 big-endian length || record`. */
export function streamHasher(): { add(record: Uint8Array): void; digest(): string } {
  const hash = createHash('sha256');
  const length = Buffer.alloc(4);
  return {
    add(record) {
      length.writeUInt32BE(record.byteLength);
      hash.update(length);
      hash.update(record);
    },
    digest: () => hash.digest('hex'),
  };
}

export function relayVector(id: string): RelayVector {
  const vector = vectors.relayHandshakes.find(candidate => candidate.id === id);
  if (!vector) throw new Error(`no relay handshake vector ${id}`);
  return vector;
}

/**
 * A relay vector's channels with their raw ciphers exposed, for crafting records the public API
 * refuses to make and for moving nonces.
 */
export function rawRelayChannels(vector: RelayVector): {
  client: SecureChannel;
  host: SecureChannel;
  clientSend: CipherState;
  hostReceive: CipherState;
} {
  const make = (initiator: boolean): HandshakeState =>
    withFixedEphemeral(
      bytes(initiator ? vector.clientEphemeral : vector.hostEphemeral),
      () =>
        new HandshakeState({
          pattern: 'XX',
          initiator,
          prologue: bytes(vector.prologue),
          staticPrivateKey: bytes(initiator ? vector.clientStatic : vector.hostStatic),
        })
    );
  const client = make(true);
  const host = make(false);
  host.readMessage(client.writeMessage(bytes(vector.messages[0].payload)));
  client.readMessage(host.writeMessage(bytes(vector.messages[1].payload)));
  host.readMessage(client.writeMessage(bytes(vector.messages[2].payload)));
  const clientCiphers = client.takeTransportCiphers();
  const hostCiphers = host.takeTransportCiphers();
  return {
    client: new SecureChannel(clientCiphers),
    host: new SecureChannel(hostCiphers),
    clientSend: clientCiphers.send,
    hostReceive: hostCiphers.receive,
  };
}

/** Sends rekey-vector envelope `index` (its u64 big-endian) client to host and returns its one record. */
export function sendRekeyRecord(client: SecureChannel, host: SecureChannel, index: number): Uint8Array {
  const envelope = Buffer.alloc(8);
  envelope.writeBigUInt64BE(BigInt(index));
  const records = client.encryptEnvelope(envelope);
  const received = host.decryptRecord(records[0]);
  // A plain throw, not expect(): this runs 131k times in the full rekey test.
  if (records.length !== 1 || !received || Buffer.compare(received, envelope) !== 0) {
    throw new Error(`rekey envelope ${index} did not round-trip as one record`);
  }
  return records[0];
}
