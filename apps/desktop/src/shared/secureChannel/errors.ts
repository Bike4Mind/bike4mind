/**
 * Why a secure channel or sealed message failed. Every failure is terminal for the channel it
 * happened on: there is no resynchronisation, the peer reconnects instead.
 */
export type SecureChannelErrorCode =
  /** A handshake or transport message failed authentication (wrong key, tampered, replayed, reordered). */
  | 'decryptFailed'
  /** A Diffie-Hellman input was invalid or produced the all-zero output. */
  | 'invalidPublicKey'
  /** A handshake message or payload was malformed or arrived out of turn. */
  | 'handshakeFailed'
  /** The peers share no channel version. Close with `SECURE_CHANNEL_CLOSE_CODES.versionMismatch`. */
  | 'versionMismatch'
  /** The host refused the client's static key. Close with `SECURE_CHANNEL_CLOSE_CODES.deviceRefused`. */
  | 'deviceRefused'
  /** The client refused the host's static key: not pinned and no valid intro, or not the key a pairing code named. */
  | 'hostRefused'
  /**
   * The host's key differs from the one pinned for its `hostId` and no valid intro vouches for the
   * new one under a key epoch greater than the pinned one.
   */
  | 'hostKeyChanged'
  /** A record was too large, had an unknown header byte, or a non-final record was not full. */
  | 'malformedRecord'
  /** A reassembled envelope would exceed `MAX_ENVELOPE_BYTES`. */
  | 'envelopeTooLarge'
  /** A cipher's nonce counter reached its maximum. */
  | 'nonceExhausted'
  /** The channel already failed or was closed. */
  | 'closed';

/** Messages are fixed strings: no key material, plaintext or peer-supplied text ever reaches one. */
const MESSAGES: Record<SecureChannelErrorCode, string> = {
  decryptFailed: 'Secure channel message failed authentication',
  invalidPublicKey: 'Secure channel key agreement failed',
  handshakeFailed: 'Secure channel handshake message was invalid',
  versionMismatch: 'No shared secure channel version',
  deviceRefused: 'Device key is not paired with this host',
  hostRefused: 'Host key is not trusted',
  hostKeyChanged: 'Host key differs from the pinned key',
  malformedRecord: 'Secure channel record was malformed',
  envelopeTooLarge: 'Secure channel envelope exceeds the size limit',
  nonceExhausted: 'Secure channel nonce counter exhausted',
  closed: 'Secure channel is closed',
};

export class SecureChannelError extends Error {
  readonly code: SecureChannelErrorCode;

  constructor(code: SecureChannelErrorCode) {
    super(MESSAGES[code]);
    this.name = 'SecureChannelError';
    this.code = code;
  }
}

export function isSecureChannelError(value: unknown): value is SecureChannelError {
  return value instanceof SecureChannelError;
}
