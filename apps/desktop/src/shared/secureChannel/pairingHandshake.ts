/**
 * The pairing handshake: Noise XXpsk3 with the pairing code's 32-byte secret as the pre-shared
 * key and prologue `"b4m-pair/1"`. The device scanning the code is the initiator; the Desktop (or
 * headless host) showing it is the responder. All three payloads are empty: what follows travels
 * as envelopes over the returned channel.
 */
import { SecureChannel } from './channel';
import { KEY_BYTES, PAIRING_PROLOGUE } from './constants';
import { SecureChannelError } from './errors';
import { HandshakeState } from './noise';
import { constantTimeEqual, utf8 } from './primitives';

const EMPTY = new Uint8Array(0);

function readEmpty(handshake: HandshakeState, message: Uint8Array): void {
  if (handshake.readMessage(message).byteLength !== 0) throw new SecureChannelError('handshakeFailed');
}

function failClosed<T>(handshake: HandshakeState, step: () => T): T {
  try {
    return step();
  } catch (error) {
    handshake.destroy();
    // Only protocol failures are SecureChannelErrors; a caller's own error (a wrong-length secret) passes through.
    throw error;
  }
}

function pairingHandshake(
  initiator: boolean,
  staticPrivateKey: Uint8Array,
  psk: Uint8Array,
  fixedEphemeralPrivateKeyForTesting: Uint8Array | undefined
): HandshakeState {
  return new HandshakeState({
    pattern: 'XXpsk3',
    initiator,
    prologue: utf8(PAIRING_PROLOGUE),
    staticPrivateKey,
    psk,
    fixedEphemeralPrivateKeyForTesting,
  });
}

export type PairingInitiatorOptions = {
  staticPrivateKey: Uint8Array;
  /** The pairing code's secret. */
  psk: Uint8Array;
  /** The responder's public key as the pairing code states it (`k`). */
  expectedResponderKey: Uint8Array;
  /** TESTS AND VECTORS ONLY. See `HandshakeOptions.fixedEphemeralPrivateKeyForTesting`. */
  fixedEphemeralPrivateKeyForTesting?: Uint8Array;
};

export class PairingInitiatorHandshake {
  private readonly handshake: HandshakeState;
  private readonly expectedResponderKey: Uint8Array;
  private step: 'hello' | 'responderHello' | 'done' = 'hello';

  constructor(options: PairingInitiatorOptions) {
    if (options.expectedResponderKey.byteLength !== KEY_BYTES)
      throw new TypeError('expectedResponderKey must be 32 bytes');
    this.expectedResponderKey = Uint8Array.from(options.expectedResponderKey);
    this.handshake = pairingHandshake(
      true,
      options.staticPrivateKey,
      options.psk,
      options.fixedEphemeralPrivateKeyForTesting
    );
  }

  /** Message 1. */
  writeHello(): Uint8Array {
    this.advance('hello', 'responderHello');
    return failClosed(this.handshake, () => this.handshake.writeMessage(EMPTY));
  }

  /**
   * Reads message 2, refuses (`hostRefused`) a responder whose key is not the one the code named,
   * and returns message 3 with the channel.
   */
  readResponderHello(message: Uint8Array): { message: Uint8Array; channel: SecureChannel } {
    this.advance('responderHello', 'done');
    return failClosed(this.handshake, () => {
      readEmpty(this.handshake, message);
      const responderKey = this.handshake.getRemoteStaticKey();
      if (!responderKey || !constantTimeEqual(responderKey, this.expectedResponderKey)) {
        throw new SecureChannelError('hostRefused');
      }
      const reply = this.handshake.writeMessage(EMPTY);
      return { message: reply, channel: new SecureChannel(this.handshake.takeTransportCiphers()) };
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

export type PairingResponderOptions = {
  staticPrivateKey: Uint8Array;
  psk: Uint8Array;
  /** TESTS AND VECTORS ONLY. See `HandshakeOptions.fixedEphemeralPrivateKeyForTesting`. */
  fixedEphemeralPrivateKeyForTesting?: Uint8Array;
};

/**
 * Responder side. A wrong pre-shared key surfaces as `decryptFailed` on message 3; the channel's
 * `remoteStaticKey` is the device key the initiator proved it holds.
 */
export class PairingResponderHandshake {
  private readonly handshake: HandshakeState;
  private step: 'hello' | 'finish' | 'done' = 'hello';

  constructor(options: PairingResponderOptions) {
    this.handshake = pairingHandshake(
      false,
      options.staticPrivateKey,
      options.psk,
      options.fixedEphemeralPrivateKeyForTesting
    );
  }

  /** Reads message 1 and returns message 2. */
  readHello(message: Uint8Array): Uint8Array {
    this.advance('hello', 'finish');
    return failClosed(this.handshake, () => {
      readEmpty(this.handshake, message);
      return this.handshake.writeMessage(EMPTY);
    });
  }

  /** Reads message 3 and returns the channel. */
  readFinish(message: Uint8Array): SecureChannel {
    this.advance('finish', 'done');
    return failClosed(this.handshake, () => {
      readEmpty(this.handshake, message);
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
