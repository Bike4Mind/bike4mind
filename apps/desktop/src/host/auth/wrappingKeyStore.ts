/**
 * The seam every OS-backed host cipher implements: Linux's Secret Service
 * (secretService/secretServiceKeyStore.ts) now, and a macOS keychain and a Windows DPAPI store
 * later. A store keeps one 32-byte wrapping key per host data directory; hostSecretCipher.ts
 * does the encryption, the blob format and the state rules once for all of them.
 */

export const WRAPPING_KEY_BACKENDS = ['secret-service', 'keychain', 'dpapi'] as const;
export type WrappingKeyBackend = (typeof WRAPPING_KEY_BACKENDS)[number];

/** A key id is a lowercase UUID; it names the key in the store and in the key reference. */
export const KEY_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const WRAPPING_KEY_BYTES = 32;

/** Why a store could not hand back a key. `detail` is a short fixed phrase or an error name, never secret. */
export type KeyUnavailable =
  /** No store can be reached at all: no session bus, or no service on it. */
  | { state: 'absent'; detail?: string }
  /** The store answered, but the key sits in a locked collection or keychain. Nothing prompted. */
  | { state: 'locked'; detail?: string }
  | { state: 'failed'; detail: string };

export type KeyLookup = { state: 'found'; key: Buffer } | { state: 'missing' } | KeyUnavailable;

export type KeyObtained = { state: 'found'; keyId: string; key: Buffer } | KeyUnavailable;

export type WrappingKeyStore = {
  readonly backend: WrappingKeyBackend;
  /** The key recorded as `keyId`. Never prompts and never throws; the caller owns `key` and zero-fills it. */
  read(keyId: string, signal: AbortSignal): Promise<KeyLookup>;
  /**
   * The key for this data directory: one already stored for it (so a crash between creating a
   * key and recording it leaves nothing behind), else a new one, read back before it is returned.
   * Never prompts, never replaces an item, never throws.
   */
  obtain(signal: AbortSignal): Promise<KeyObtained>;
};
