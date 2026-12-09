/**
 * End-to-end secure channel between a remote client and a host, and sealed messages for push.
 * Node-only (built on `node:crypto`); the renderer must not import it. Wire format and test
 * vectors: `apps/desktop/protocol/secure-channel-vectors.json` and its README.
 */
export { SecureChannel } from './channel';
export {
  INTRO_SECRET_BYTES,
  KEY_BYTES,
  MAX_ENVELOPE_BYTES,
  MAX_KEY_EPOCH,
  MAX_NOISE_MESSAGE_BYTES,
  MIN_KEY_EPOCH,
  PSK_BYTES,
  SECURE_CHANNEL_CLOSE_CODES,
  SUPPORTED_CHANNEL_VERSIONS,
} from './constants';
export { isSecureChannelError, SecureChannelError, type SecureChannelErrorCode } from './errors';
export { computeIntro, isHostId, isKeyEpoch, verifyIntro } from './intro';
export {
  PairingInitiatorHandshake,
  PairingResponderHandshake,
  type PairingInitiatorOptions,
  type PairingResponderOptions,
} from './pairingHandshake';
export { generateKeyPair, keyPairFromPrivateKey, zeroize, type KeyPair } from './primitives';
export {
  RelayClientHandshake,
  RelayHostHandshake,
  type ClientHello,
  type ClientIdentity,
  type HostIntro,
  type HostTrust,
  type PinnedHost,
  type RelayClientOptions,
  type RelayClientResult,
  type RelayHostOptions,
} from './relayHandshake';
export { openSealedMessage, sealMessage, type OpenSealedOptions, type SealOptions } from './sealed';
