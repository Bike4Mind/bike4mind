/**
 * Wire constants of the secure channel. The Swift and Kotlin clients hold the same values and
 * `apps/desktop/protocol/secure-channel-vectors.json` pins them: change one only with a new
 * channel version.
 */

export const NOISE_PROTOCOL_XX = 'Noise_XX_25519_AESGCM_SHA256';
export const NOISE_PROTOCOL_XX_PSK3 = 'Noise_XXpsk3_25519_AESGCM_SHA256';

/** Relay channel prologue is `RELAY_PROLOGUE_LABEL || 0x00 || hostId (ASCII)`. */
export const RELAY_PROLOGUE_LABEL = 'b4m-relay/1';
export const PAIRING_PROLOGUE = 'b4m-pair/1';
export const INTRO_LABEL = 'b4m-intro/2';
/** Host key epochs are unsigned 64-bit counters: the first key is epoch 1, each new key adds 1. */
export const MIN_KEY_EPOCH = 1n;
export const MAX_KEY_EPOCH = 0xffff_ffff_ffff_ffffn;
export const SEALED_LABEL = 'b4m-sealed/1';

/** Channel versions this build speaks, highest last. */
export const SUPPORTED_CHANNEL_VERSIONS: readonly number[] = [1];

/** Handshake payload limits; the same numbers are documented in protocol/README.md. */
export const MAX_NAME_LENGTH = 256;
export const MAX_ID_LENGTH = 128;
export const MAX_CHANNEL_VERSION = 0xffff;
export const MAX_OFFERED_VERSIONS = 16;

export const KEY_BYTES = 32;
export const TAG_BYTES = 16;
export const HASH_BYTES = 32;
export const PSK_BYTES = 32;
export const INTRO_SECRET_BYTES = 32;

/** Noise's limit on any handshake or transport message, ciphertext included. */
export const MAX_NOISE_MESSAGE_BYTES = 65_535;
/** Record plaintext: one header byte plus data. Ciphertext is this plus `TAG_BYTES`. */
export const MAX_RECORD_PLAINTEXT_BYTES = MAX_NOISE_MESSAGE_BYTES - TAG_BYTES;
export const MAX_RECORD_DATA_BYTES = MAX_RECORD_PLAINTEXT_BYTES - 1;
export const RECORD_HEADER_MORE = 0x00;
export const RECORD_HEADER_LAST = 0x01;
/**
 * Same 16 MiB figure as the host frame cap (`shared/hostProtocol/framing.ts`), but counted in UTF-8 bytes
 * here and UTF-16 units there, so a capped frame with multibyte text can exceed it.
 */
export const MAX_ENVELOPE_BYTES = 16 * 1024 * 1024;
/** Each direction calls Noise `Rekey()` after every this many records it has sent or received. */
export const RECORDS_PER_REKEY = 65_536;

/** WebSocket application close codes the channel's failures map to. */
export const SECURE_CHANNEL_CLOSE_CODES = {
  deviceRefused: 4403,
  versionMismatch: 4426,
} as const;

/** Sealed message layout: `ephemeralPublic || ciphertext || tag`. */
export const SEALED_OVERHEAD_BYTES = KEY_BYTES + TAG_BYTES;
