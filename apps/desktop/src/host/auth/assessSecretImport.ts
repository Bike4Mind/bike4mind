import type { SecretProtection } from './hostSecretCipher';

export type SecretImportRefusal =
  /** The desktop app's store is OS-backed and the host's would be weaker. */
  | 'would-downgrade'
  /** The app used Plasma 5's KWallet API, and no Secret Service answers on this host. */
  | 'kwallet-without-secret-service'
  /** The host's OS store is locked; the import can run once it is unlocked. */
  | 'secrets-locked'
  /** The host cannot store secrets at all right now. */
  | 'secrets-unavailable';

export type SecretImportAssessment = { ok: true } | { ok: false; reason: SecretImportRefusal };

/** Electron's name for its Linux fallback, which encrypts with a hardcoded password. */
const ELECTRON_PLAINTEXT_BACKEND = 'basic_text';
const KWALLET_API_BACKENDS = new Set(['kwallet', 'kwallet5']);

/**
 * Whether the desktop app's secrets may move into the host without getting weaker on this
 * machine. `sourceBackend` is the app's `safeStorage.getSelectedStorageBackend()`; any value
 * other than `basic_text`, including one this code does not know, counts as OS-backed.
 */
export function assessSecretImport(sourceBackend: string, protection: SecretProtection): SecretImportAssessment {
  if (protection.kind === 'os-key') return { ok: true };
  if (protection.kind === 'unavailable') {
    return { ok: false, reason: protection.reason === 'locked' ? 'secrets-locked' : 'secrets-unavailable' };
  }
  if (sourceBackend === ELECTRON_PLAINTEXT_BACKEND) return { ok: true };
  if (protection.osKeyStore?.state === 'locked') return { ok: false, reason: 'secrets-locked' };
  if (KWALLET_API_BACKENDS.has(sourceBackend)) return { ok: false, reason: 'kwallet-without-secret-service' };
  return { ok: false, reason: 'would-downgrade' };
}
