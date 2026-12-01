import type { SecretCipher } from '../ports';
import { createPermissionProtectedCipher } from './permissionProtectedCipher';
import {
  readSecretKeyReference,
  removeSecretKeyReference,
  UnreadableKeyReferenceError,
  writeSecretKeyReference,
} from './secretKeyReference';
import { isWrappedKeyBlob, WrappedKeyCipher } from './wrappedKeyCipher';
import type { KeyUnavailable, WrappingKeyBackend, WrappingKeyStore } from './wrappingKeyStore';

export type SecretProtectionUnavailableReason =
  /** The key's collection or keychain is locked; nothing prompted. */
  | 'locked'
  /** The data directory records a key the store no longer has. Sealed secrets are kept. */
  | 'key-missing'
  /** The data directory records a key, but no store can be reached now. */
  | 'store-missing'
  | 'store-error'
  /** The key reference cannot be read, so which key seals the secrets is unknown. */
  | 'reference-unreadable'
  /** No store, and file modes protect nothing here (Windows). */
  | 'unprotectable';

/**
 * How the host protects stored secrets, as one discriminated union every platform reports.
 * - `os-key`: sealed under a key the OS store holds.
 * - `file-permissions`: owner-only files, as on SSH hosts. `osKeyStore` says why an available
 *   store was not used, when there is one; that store is tried again later and upgraded to.
 * - `unavailable`: secrets stay in memory; stored ones are kept untouched.
 */
export type SecretProtection =
  | { kind: 'os-key'; backend: WrappingKeyBackend }
  | {
      kind: 'file-permissions';
      osKeyStore?: { backend: WrappingKeyBackend; state: KeyUnavailable['state']; detail?: string };
    }
  | {
      kind: 'unavailable';
      backend: WrappingKeyBackend | null;
      reason: SecretProtectionUnavailableReason;
      detail?: string;
    };

export type HostSecretCipherOptions = {
  platform: NodeJS.Platform;
  dataDirectory: string;
  /** Null where no OS store is used. */
  keyStore: WrappingKeyStore | null;
};

type Resolution = { protection: SecretProtection; sealing?: WrappedKeyCipher };

const NOT_OPENED: SecretProtection = {
  kind: 'unavailable',
  backend: null,
  reason: 'store-error',
  detail: 'not opened yet',
};

/**
 * The host's one {@link SecretCipher}. `open()` decides the protection once, asynchronously,
 * before any store reads or writes; after that every call is synchronous, as the port requires.
 *
 * Reading is lenient and writing is strict: a 0600 blob stays readable under an OS key (and is
 * re-sealed through `needsReencrypt`), but nothing is ever written weaker than the protection the
 * data directory records. Once an OS key is in use, a later `open()` never moves away from it;
 * only {@link replaceLostKey} forgets a recorded key, and only one that can no longer be read.
 */
export class HostSecretCipher implements SecretCipher {
  private resolution: Resolution = { protection: NOT_OPENED };
  private opening: Promise<SecretProtection> = Promise.resolve(NOT_OPENED);
  private readonly fileCipher: SecretCipher;

  constructor(private readonly options: HostSecretCipherOptions) {
    this.fileCipher = createPermissionProtectedCipher(options.platform);
  }

  get protection(): SecretProtection {
    return this.resolution.protection;
  }

  get atRestProtection(): 'file-permissions' | undefined {
    return this.resolution.protection.kind === 'file-permissions' ? this.fileCipher.atRestProtection : undefined;
  }

  /**
   * Decides (or re-decides) the protection. Concurrent calls queue. A new key whose reference
   * cannot be written is not used, so nothing is ever sealed without one.
   */
  open(signal: AbortSignal = new AbortController().signal): Promise<SecretProtection> {
    return this.enqueue(() => this.reopen(signal));
  }

  /**
   * For `key-missing` and `reference-unreadable` only: forgets the recorded key and opens again,
   * which finds the store's key for this data directory or creates one. Secrets sealed under a
   * lost key no longer decrypt, so the vault drops them on its next read. Any other protection is
   * returned unchanged.
   */
  replaceLostKey(signal: AbortSignal = new AbortController().signal): Promise<SecretProtection> {
    return this.enqueue(async () => {
      const { protection } = this.resolution;
      if (protection.kind !== 'unavailable' || !isLostKey(protection.reason)) return protection;
      await removeSecretKeyReference(this.options.dataDirectory);
      return this.reopen(signal);
    });
  }

  /** Zero-fills the key in use; nothing can be sealed or unsealed afterwards. */
  dispose(): void {
    this.resolution.sealing?.dispose();
    this.resolution = { protection: NOT_OPENED };
  }

  isEncryptionAvailable(): boolean {
    return this.resolution.sealing !== undefined;
  }

  encryptString(plainText: string): Buffer {
    const { protection, sealing } = this.resolution;
    if (sealing) return sealing.encryptString(plainText);
    if (protection.kind === 'file-permissions') return this.fileCipher.encryptString(plainText);
    throw new Error(`Secrets cannot be stored: ${describeSecretProtection(protection)}.`);
  }

  decryptString(encrypted: Buffer): string {
    const { protection, sealing } = this.resolution;
    if (isWrappedKeyBlob(encrypted)) {
      if (!sealing)
        throw new Error(
          `This secret is sealed under the host key, which is unavailable: ${describeSecretProtection(protection)}.`
        );
      return sealing.decryptString(encrypted);
    }
    if (protection.kind === 'unavailable')
      throw new Error(`Secrets cannot be read: ${describeSecretProtection(protection)}.`);
    return this.fileCipher.decryptString(encrypted);
  }

  needsReencrypt(encrypted: Buffer): boolean {
    return this.resolution.sealing !== undefined && !isWrappedKeyBlob(encrypted);
  }

  private enqueue(work: () => Promise<SecretProtection>): Promise<SecretProtection> {
    const next = this.opening.then(work, work);
    this.opening = next;
    return next;
  }

  private async reopen(signal: AbortSignal): Promise<SecretProtection> {
    if (this.resolution.sealing) return this.resolution.protection;
    const next = await resolveSecretProtection(this.options, signal);
    this.resolution = next;
    return next.protection;
  }
}

/** The decision table; exported for tests. Never weakens what the data directory records. */
export async function resolveSecretProtection(
  options: HostSecretCipherOptions,
  signal: AbortSignal
): Promise<Resolution> {
  const { keyStore, dataDirectory, platform } = options;
  if (!keyStore) {
    return {
      protection:
        platform === 'win32'
          ? { kind: 'unavailable', backend: null, reason: 'unprotectable' }
          : { kind: 'file-permissions' },
    };
  }
  const backend = keyStore.backend;

  let reference;
  try {
    reference = await readSecretKeyReference(dataDirectory);
  } catch (err) {
    const detail = err instanceof UnreadableKeyReferenceError ? err.message : 'the key reference could not be read';
    return { protection: { kind: 'unavailable', backend, reason: 'reference-unreadable', detail } };
  }

  if (reference) {
    if (reference.backend !== backend) {
      return {
        protection: {
          kind: 'unavailable',
          backend,
          reason: 'store-error',
          detail: `the key is held by ${reference.backend}`,
        },
      };
    }
    const lookup = await keyStore.read(reference.keyId, signal);
    switch (lookup.state) {
      case 'found':
        return { protection: { kind: 'os-key', backend }, sealing: adoptKey(reference.keyId, lookup.key) };
      case 'missing':
        return { protection: { kind: 'unavailable', backend, reason: 'key-missing' } };
      case 'absent':
        return { protection: { kind: 'unavailable', backend, reason: 'store-missing', ...detailOf(lookup) } };
      case 'locked':
        return { protection: { kind: 'unavailable', backend, reason: 'locked', ...detailOf(lookup) } };
      case 'failed':
        return { protection: { kind: 'unavailable', backend, reason: 'store-error', detail: lookup.detail } };
    }
  }

  // Nothing was ever sealed under an OS key here, so 0600 is no weaker than this directory's past.
  const obtained = await keyStore.obtain(signal);
  if (obtained.state !== 'found') {
    return {
      protection: { kind: 'file-permissions', osKeyStore: { backend, state: obtained.state, ...detailOf(obtained) } },
    };
  }
  const sealing = adoptKey(obtained.keyId, obtained.key);
  try {
    await writeSecretKeyReference(dataDirectory, {
      version: 1,
      backend,
      keyId: obtained.keyId,
      createdAt: new Date().toISOString(),
    });
  } catch {
    // Nothing is sealed without a reference; the store's item is found again by data directory.
    sealing.dispose();
    return {
      protection: {
        kind: 'file-permissions',
        osKeyStore: { backend, state: 'failed', detail: 'the key reference could not be written' },
      },
    };
  }
  return { protection: { kind: 'os-key', backend }, sealing };
}

function isLostKey(reason: SecretProtectionUnavailableReason): boolean {
  return reason === 'key-missing' || reason === 'reference-unreadable';
}

/** Wraps a key the store handed over; the store's buffer is copied in and zero-filled. */
function adoptKey(keyId: string, key: Buffer): WrappedKeyCipher {
  const owned = Buffer.from(key);
  key.fill(0);
  return new WrappedKeyCipher(keyId, owned);
}

function detailOf(lookup: KeyUnavailable): { detail?: string } {
  return lookup.detail === undefined ? {} : { detail: lookup.detail };
}

/** A short, user-presentable sentence fragment; carries no secret. */
export function describeSecretProtection(protection: SecretProtection): string {
  switch (protection.kind) {
    case 'os-key':
      return `encrypted with a key held by ${backendName(protection.backend)}`;
    case 'file-permissions':
      return 'stored in files only this account can read';
    case 'unavailable': {
      const store = protection.backend ? backendName(protection.backend) : 'the system';
      switch (protection.reason) {
        case 'locked':
          return `${store} is locked; unlock it, then sign in or restart the host`;
        case 'key-missing':
          return `the host key is missing from ${store}; signing in again replaces it, and secrets sealed under the old key are dropped`;
        case 'store-missing':
          return `${store} is not running; start it, then sign in or restart the host`;
        case 'reference-unreadable':
          return `the record of the host key is unreadable${protection.detail ? ` (${protection.detail})` : ''}; signing in again finds or replaces the key`;
        case 'store-error':
          return `${store} could not be used${protection.detail ? ` (${protection.detail})` : ''}`;
        case 'unprotectable':
          return 'this system offers no protected storage, so sign-ins last until the host stops';
      }
    }
  }
}

function backendName(backend: WrappingKeyBackend): string {
  switch (backend) {
    case 'secret-service':
      return 'the Secret Service';
    case 'keychain':
      return 'the keychain';
    case 'dpapi':
      return 'Windows data protection';
  }
}
