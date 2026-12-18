/**
 * The transport half of the secure channel: host protocol envelopes split into records, each
 * record one Noise transport message, one WebSocket binary message per record.
 *
 * Record plaintext: one header byte (`RECORD_HEADER_MORE` or `RECORD_HEADER_LAST`) then data.
 * Every record but an envelope's last carries exactly `MAX_RECORD_DATA_BYTES` of data, and a
 * last record may be empty only when it is the envelope's only record, so an envelope has exactly
 * one encoding; the receiver refuses any other. Each direction rekeys after every `RECORDS_PER_REKEY`
 * records, so its key in use is fixed by the record's position alone.
 */
import {
  MAX_ENVELOPE_BYTES,
  MAX_NOISE_MESSAGE_BYTES,
  MAX_RECORD_DATA_BYTES,
  RECORD_HEADER_LAST,
  RECORD_HEADER_MORE,
  RECORDS_PER_REKEY,
  TAG_BYTES,
} from './constants';
import { SecureChannelError } from './errors';
import type { CipherState, TransportCiphers } from './noise';
import { concatBytes, zeroize } from './primitives';

const EMPTY = new Uint8Array(0);
const REKEY_INTERVAL = BigInt(RECORDS_PER_REKEY);

/** Rekeys a direction when the record about to use it starts a new block of `RECORDS_PER_REKEY`. */
function rekeyIfDue(cipher: CipherState): void {
  const nonce = cipher.getNonce();
  if (nonce !== 0n && nonce % REKEY_INTERVAL === 0n) cipher.rekey();
}

/**
 * One established channel. Not thread-safe by design (JavaScript has one), but strictly ordered:
 * records must be decrypted in the order they were produced. Any receive failure closes the
 * channel for good; the peer is expected to reconnect and resume by cursor.
 */
export class SecureChannel {
  readonly handshakeHash: Uint8Array;
  readonly remoteStaticKey: Uint8Array;
  private readonly send: CipherState;
  private readonly receive: CipherState;
  private pending: Uint8Array[] = [];
  private pendingBytes = 0;
  private closed = false;

  constructor(ciphers: TransportCiphers) {
    this.send = ciphers.send;
    this.receive = ciphers.receive;
    this.handshakeHash = ciphers.handshakeHash;
    this.remoteStaticKey = ciphers.remoteStaticKey;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /**
   * Encrypts one envelope into its records, in sending order. An envelope over
   * `MAX_ENVELOPE_BYTES` throws `envelopeTooLarge` before any record is made, leaving the channel
   * usable; any other failure closes it.
   */
  encryptEnvelope(envelope: Uint8Array): Uint8Array[] {
    this.assertOpen();
    if (envelope.byteLength > MAX_ENVELOPE_BYTES) throw new SecureChannelError('envelopeTooLarge');
    try {
      const records: Uint8Array[] = [];
      let offset = 0;
      do {
        const end = Math.min(offset + MAX_RECORD_DATA_BYTES, envelope.byteLength);
        const header = end === envelope.byteLength ? RECORD_HEADER_LAST : RECORD_HEADER_MORE;
        const plaintext = concatBytes(Uint8Array.of(header), envelope.subarray(offset, end));
        rekeyIfDue(this.send);
        records.push(this.send.encryptWithAd(EMPTY, plaintext));
        offset = end;
      } while (offset < envelope.byteLength);
      return records;
    } catch (error) {
      this.close();
      throw error;
    }
  }

  /**
   * Decrypts one record. Returns the whole envelope when this record completes one, otherwise
   * `null`. Throws, and closes the channel, on any malformed, tampered, replayed or reordered record.
   */
  decryptRecord(record: Uint8Array): Uint8Array | null {
    this.assertOpen();
    try {
      return this.acceptRecord(record);
    } catch (error) {
      this.close();
      throw error;
    }
  }

  /** Wipes both directions' keys and any partly received envelope. Safe to call more than once. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.send.destroy();
    this.receive.destroy();
    zeroize(...this.pending);
    this.pending = [];
    this.pendingBytes = 0;
  }

  private acceptRecord(record: Uint8Array): Uint8Array | null {
    if (record.byteLength > MAX_NOISE_MESSAGE_BYTES || record.byteLength < TAG_BYTES + 1) {
      throw new SecureChannelError('malformedRecord');
    }
    rekeyIfDue(this.receive);
    const plaintext = this.receive.decryptWithAd(EMPTY, record);
    const header = plaintext[0];
    const data = plaintext.subarray(1);
    if (header === RECORD_HEADER_MORE) {
      if (data.byteLength !== MAX_RECORD_DATA_BYTES) throw new SecureChannelError('malformedRecord');
    } else if (header !== RECORD_HEADER_LAST) {
      throw new SecureChannelError('malformedRecord');
    }
    if (this.pendingBytes + data.byteLength > MAX_ENVELOPE_BYTES) throw new SecureChannelError('envelopeTooLarge');
    if (header === RECORD_HEADER_MORE) {
      this.pending.push(data);
      this.pendingBytes += data.byteLength;
      return null;
    }
    // An empty final record after a full one would be a second encoding of the same envelope.
    if (data.byteLength === 0 && this.pending.length > 0) throw new SecureChannelError('malformedRecord');
    if (this.pending.length === 0) return Uint8Array.from(data);
    const envelope = concatBytes(...this.pending, data);
    zeroize(...this.pending);
    this.pending = [];
    this.pendingBytes = 0;
    return envelope;
  }

  private assertOpen(): void {
    if (this.closed) throw new SecureChannelError('closed');
  }
}
