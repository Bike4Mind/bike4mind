/**
 * The Noise Protocol Framework (revision 34) state objects, for the two patterns this channel
 * uses: `XX` and `XXpsk3` over 25519 / ChaChaPoly / SHA256. Section numbers below are the
 * spec's. Deliberately not general: no other pattern, DH, cipher or hash can be configured.
 */
import {
  HASH_BYTES,
  KEY_BYTES,
  MAX_NOISE_MESSAGE_BYTES,
  NOISE_PROTOCOL_XX,
  NOISE_PROTOCOL_XX_PSK3,
  PSK_BYTES,
  TAG_BYTES,
} from './constants';
import { SecureChannelError } from './errors';
import {
  aeadDecrypt,
  aeadEncrypt,
  concatBytes,
  dh,
  generateKeyPair,
  keyPairFromPrivateKey,
  noiseHkdf,
  sha256,
  utf8,
  zeroize,
  type KeyPair,
} from './primitives';

/** 2^64 - 1 is reserved (section 5.1): reaching it means the cipher can send nothing more. */
const MAX_NONCE = 2n ** 64n - 1n;
const EMPTY = new Uint8Array(0);

/** Section 5.1. */
export class CipherState {
  private key: Uint8Array | null = null;
  private nonce = 0n;

  initializeKey(key: Uint8Array | null): void {
    zeroize(this.key);
    this.key = key;
    this.nonce = 0n;
  }

  hasKey(): boolean {
    return this.key !== null;
  }

  /** For tests and vectors that start a cipher mid-stream; the channel itself never calls it. */
  setNonce(nonce: bigint): void {
    this.nonce = nonce;
  }

  getNonce(): bigint {
    return this.nonce;
  }

  encryptWithAd(ad: Uint8Array, plaintext: Uint8Array): Uint8Array {
    if (this.key === null) return Uint8Array.from(plaintext);
    if (this.nonce >= MAX_NONCE) throw new SecureChannelError('nonceExhausted');
    const ciphertext = aeadEncrypt(this.key, this.nonce, ad, plaintext);
    this.nonce += 1n;
    return ciphertext;
  }

  /** On failure the nonce does not advance (section 5.1); callers treat any failure as fatal anyway. */
  decryptWithAd(ad: Uint8Array, ciphertext: Uint8Array): Uint8Array {
    if (this.key === null) return Uint8Array.from(ciphertext);
    if (this.nonce >= MAX_NONCE) throw new SecureChannelError('nonceExhausted');
    const plaintext = aeadDecrypt(this.key, this.nonce, ad, ciphertext);
    this.nonce += 1n;
    return plaintext;
  }

  /** Section 4.2 default `REKEY`: the first 32 bytes of encrypting 32 zero bytes at nonce 2^64-1. The nonce is kept. */
  rekey(): void {
    if (this.key === null) throw new SecureChannelError('closed');
    const block = aeadEncrypt(this.key, MAX_NONCE, EMPTY, new Uint8Array(KEY_BYTES));
    const next = block.slice(0, KEY_BYTES);
    zeroize(block);
    zeroize(this.key);
    this.key = next;
  }

  destroy(): void {
    zeroize(this.key);
    this.key = null;
  }
}

/** Section 5.2. */
export class SymmetricState {
  private readonly cipher = new CipherState();
  private chainingKey: Uint8Array;
  private hash: Uint8Array;

  constructor(protocolName: string) {
    const name = utf8(protocolName);
    this.hash =
      name.byteLength <= HASH_BYTES ? concatBytes(name, new Uint8Array(HASH_BYTES - name.byteLength)) : sha256(name);
    this.chainingKey = Uint8Array.from(this.hash);
  }

  mixKey(inputKeyMaterial: Uint8Array): void {
    const [chainingKey, tempKey] = noiseHkdf(this.chainingKey, inputKeyMaterial, 2);
    zeroize(this.chainingKey);
    this.chainingKey = chainingKey;
    this.cipher.initializeKey(tempKey);
  }

  mixHash(data: Uint8Array): void {
    this.hash = sha256(this.hash, data);
  }

  mixKeyAndHash(inputKeyMaterial: Uint8Array): void {
    const [chainingKey, tempHash, tempKey] = noiseHkdf(this.chainingKey, inputKeyMaterial, 3);
    zeroize(this.chainingKey);
    this.chainingKey = chainingKey;
    this.mixHash(tempHash);
    this.cipher.initializeKey(tempKey);
  }

  hasKey(): boolean {
    return this.cipher.hasKey();
  }

  getHandshakeHash(): Uint8Array {
    return Uint8Array.from(this.hash);
  }

  encryptAndHash(plaintext: Uint8Array): Uint8Array {
    const ciphertext = this.cipher.encryptWithAd(this.hash, plaintext);
    this.mixHash(ciphertext);
    return ciphertext;
  }

  decryptAndHash(ciphertext: Uint8Array): Uint8Array {
    const plaintext = this.cipher.decryptWithAd(this.hash, ciphertext);
    this.mixHash(ciphertext);
    return plaintext;
  }

  /** Returns `[initiatorToResponder, responderToInitiator]` and wipes the chaining key. */
  split(): [CipherState, CipherState] {
    const [key1, key2] = noiseHkdf(this.chainingKey, EMPTY, 2);
    const first = new CipherState();
    const second = new CipherState();
    first.initializeKey(key1);
    second.initializeKey(key2);
    this.destroy();
    return [first, second];
  }

  destroy(): void {
    zeroize(this.chainingKey);
    this.cipher.destroy();
  }
}

type Token = 'e' | 's' | 'ee' | 'es' | 'se' | 'psk';

/** Section 7.5 `XX`; section 9 adds `psk` at the end of the third message for `XXpsk3`. */
const PATTERNS = {
  XX: [['e'], ['e', 'ee', 's', 'es'], ['s', 'se']],
  XXpsk3: [['e'], ['e', 'ee', 's', 'es'], ['s', 'se', 'psk']],
} as const satisfies Record<string, readonly (readonly Token[])[]>;

export type HandshakePattern = keyof typeof PATTERNS;

const PROTOCOL_NAMES: Record<HandshakePattern, string> = {
  XX: NOISE_PROTOCOL_XX,
  XXpsk3: NOISE_PROTOCOL_XX_PSK3,
};

export type HandshakeOptions = {
  pattern: HandshakePattern;
  initiator: boolean;
  prologue: Uint8Array;
  /** This side's static private key (32 bytes); copied, so the caller may wipe its own. */
  staticPrivateKey: Uint8Array;
  /** Required for, and only accepted with, `XXpsk3`. */
  psk?: Uint8Array;
  /**
   * TESTS AND VECTORS ONLY: a fixed ephemeral private key. A reused ephemeral key breaks every
   * security property of the handshake; production callers never pass it.
   */
  fixedEphemeralPrivateKeyForTesting?: Uint8Array;
};

export type TransportCiphers = {
  /** Encrypts what this side sends. */
  send: CipherState;
  /** Decrypts what this side receives. */
  receive: CipherState;
  /** The final handshake hash (section 11.2), equal on both sides: usable as a channel binding. */
  handshakeHash: Uint8Array;
  /** The peer's static public key, authenticated by the handshake. */
  remoteStaticKey: Uint8Array;
};

/** Section 5.3, for one handshake. Every failure is final: further calls throw `closed`. */
export class HandshakeState {
  private readonly symmetric: SymmetricState;
  private readonly pattern: readonly (readonly Token[])[];
  private readonly initiator: boolean;
  private readonly psk: Uint8Array | null;
  private readonly isPskHandshake: boolean;
  private readonly staticKey: KeyPair;
  private ephemeralKey: KeyPair | null = null;
  private readonly fixedEphemeralPrivateKey: Uint8Array | null;
  private remoteStatic: Uint8Array | null = null;
  private remoteEphemeral: Uint8Array | null = null;
  private messageIndex = 0;
  private failed = false;
  private result: TransportCiphers | null = null;

  constructor(options: HandshakeOptions) {
    const isPskHandshake = options.pattern === 'XXpsk3';
    if (isPskHandshake !== (options.psk !== undefined)) throw new SecureChannelError('handshakeFailed');
    if (options.psk !== undefined && options.psk.byteLength !== PSK_BYTES)
      throw new SecureChannelError('handshakeFailed');
    this.pattern = PATTERNS[options.pattern];
    this.initiator = options.initiator;
    this.isPskHandshake = isPskHandshake;
    this.psk = options.psk ? Uint8Array.from(options.psk) : null;
    this.staticKey = keyPairFromPrivateKey(options.staticPrivateKey);
    this.fixedEphemeralPrivateKey = options.fixedEphemeralPrivateKeyForTesting
      ? Uint8Array.from(options.fixedEphemeralPrivateKeyForTesting)
      : null;
    this.symmetric = new SymmetricState(PROTOCOL_NAMES[options.pattern]);
    this.symmetric.mixHash(options.prologue);
  }

  /** True when the next message is this side's to write. */
  isMyTurn(): boolean {
    return this.messageIndex < this.pattern.length && this.messageIndex % 2 === (this.initiator ? 0 : 1);
  }

  isComplete(): boolean {
    return this.result !== null;
  }

  /** The peer's static key once its `s` token has been read (before the handshake completes). */
  getRemoteStaticKey(): Uint8Array | null {
    return this.remoteStatic ? Uint8Array.from(this.remoteStatic) : null;
  }

  getHandshakeHash(): Uint8Array {
    return this.symmetric.getHandshakeHash();
  }

  writeMessage(payload: Uint8Array): Uint8Array {
    this.assertTurn(true);
    return this.guard(() => {
      const parts: Uint8Array[] = [];
      for (const token of this.pattern[this.messageIndex]) {
        if (token === 'e') {
          this.ephemeralKey = this.fixedEphemeralPrivateKey
            ? keyPairFromPrivateKey(this.fixedEphemeralPrivateKey)
            : generateKeyPair();
          parts.push(this.ephemeralKey.publicKey);
          this.symmetric.mixHash(this.ephemeralKey.publicKey);
          if (this.isPskHandshake) this.symmetric.mixKey(this.ephemeralKey.publicKey);
        } else if (token === 's') {
          parts.push(this.symmetric.encryptAndHash(this.staticKey.publicKey));
        } else {
          this.mixToken(token);
        }
      }
      parts.push(this.symmetric.encryptAndHash(payload));
      const message = concatBytes(...parts);
      if (message.byteLength > MAX_NOISE_MESSAGE_BYTES) throw new SecureChannelError('handshakeFailed');
      this.advance();
      return message;
    });
  }

  readMessage(message: Uint8Array): Uint8Array {
    this.assertTurn(false);
    return this.guard(() => {
      if (message.byteLength > MAX_NOISE_MESSAGE_BYTES) throw new SecureChannelError('handshakeFailed');
      let offset = 0;
      const take = (length: number): Uint8Array => {
        if (offset + length > message.byteLength) throw new SecureChannelError('handshakeFailed');
        const slice = message.subarray(offset, offset + length);
        offset += length;
        return slice;
      };
      for (const token of this.pattern[this.messageIndex]) {
        if (token === 'e') {
          this.remoteEphemeral = Uint8Array.from(take(KEY_BYTES));
          this.symmetric.mixHash(this.remoteEphemeral);
          if (this.isPskHandshake) this.symmetric.mixKey(this.remoteEphemeral);
        } else if (token === 's') {
          const length = this.symmetric.hasKey() ? KEY_BYTES + TAG_BYTES : KEY_BYTES;
          this.remoteStatic = this.symmetric.decryptAndHash(take(length));
        } else {
          this.mixToken(token);
        }
      }
      const payload = this.symmetric.decryptAndHash(message.subarray(offset));
      this.advance();
      return payload;
    });
  }

  /** The transport ciphers; available once, after the last message. */
  takeTransportCiphers(): TransportCiphers {
    if (this.result === null) throw new SecureChannelError(this.failed ? 'closed' : 'handshakeFailed');
    const result = this.result;
    this.result = null;
    this.failed = true;
    return result;
  }

  /** Wipes every secret this handshake still holds. Safe to call more than once. */
  destroy(): void {
    this.failed = true;
    this.symmetric.destroy();
    zeroize(this.staticKey.privateKey, this.ephemeralKey?.privateKey, this.psk, this.fixedEphemeralPrivateKey);
    this.ephemeralKey = null;
    if (this.result) {
      this.result.send.destroy();
      this.result.receive.destroy();
      this.result = null;
    }
  }

  private mixToken(token: 'ee' | 'es' | 'se' | 'psk'): void {
    if (token === 'psk') {
      if (!this.psk) throw new SecureChannelError('handshakeFailed');
      this.symmetric.mixKeyAndHash(this.psk);
      return;
    }
    // `es`: initiator's ephemeral with responder's static; `se`: initiator's static with responder's ephemeral.
    const local =
      token === 'ee' || (token === 'es' && this.initiator) || (token === 'se' && !this.initiator)
        ? this.ephemeralKey?.privateKey
        : this.staticKey.privateKey;
    const remote =
      token === 'ee' || (token === 'es' && !this.initiator) || (token === 'se' && this.initiator)
        ? this.remoteEphemeral
        : this.remoteStatic;
    if (!local || !remote) throw new SecureChannelError('handshakeFailed');
    const shared = dh(local, remote);
    this.symmetric.mixKey(shared);
    zeroize(shared);
  }

  private advance(): void {
    this.messageIndex += 1;
    if (this.messageIndex < this.pattern.length) return;
    const handshakeHash = this.symmetric.getHandshakeHash();
    const [initiatorToResponder, responderToInitiator] = this.symmetric.split();
    if (!this.remoteStatic) throw new SecureChannelError('handshakeFailed');
    this.result = {
      send: this.initiator ? initiatorToResponder : responderToInitiator,
      receive: this.initiator ? responderToInitiator : initiatorToResponder,
      handshakeHash,
      remoteStaticKey: Uint8Array.from(this.remoteStatic),
    };
    zeroize(this.staticKey.privateKey, this.ephemeralKey?.privateKey, this.psk, this.fixedEphemeralPrivateKey);
    this.ephemeralKey = null;
  }

  private assertTurn(writing: boolean): void {
    if (this.failed) throw new SecureChannelError('closed');
    if (this.isMyTurn() !== writing || this.messageIndex >= this.pattern.length) {
      this.destroy();
      throw new SecureChannelError('handshakeFailed');
    }
  }

  private guard<T>(step: () => T): T {
    try {
      return step();
    } catch (error) {
      this.destroy();
      throw error instanceof SecureChannelError ? error : new SecureChannelError('handshakeFailed');
    }
  }
}
