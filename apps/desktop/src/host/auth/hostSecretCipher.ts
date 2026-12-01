import type { SecretCipher } from '../ports';
import { createPermissionProtectedCipher } from './permissionProtectedCipher';
import { readSecretKeyReference, UnreadableKeyReferenceError, writeSecretKeyReference } from './secretKeyReference';
import { isWrappedKeyBlob, WrappedKeyCipher } from './wrappedKeyCipher';
import type { KeyUnavailable, WrappingKeyBackend, WrappingKeyStore } from './wrappingKeyStore';

export type SecretProtectionUnavailableReason =
  /** The key's collection or keychain is locked; nothing prompted. */
  | 'locked'
  /** The store answered that it no longer has the key the secrets are sealed under. They are kept. */
  | 'key-missing'
  /** The data directory records a key, but no store can be reached now. */
  | 'store-missing'
  | 'store-error'
  /** The key reference cannot be read, and no sealed secret names a key. */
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

/**
 * Told to the caller when {@link HostSecretCipher.replaceLostKey} dropped stored secrets: the
 * store answered that it no longer has the key they were sealed under. Carries no secret; the key
 * ids are the opaque UUIDs the key reference records.
 */
export type CredentialReset = {
  kind: 'credentials-reset';
  reason: 'key-missing';
  backend: WrappingKeyBackend;
  previousKeyIds: readonly string[];
};

export type KeyReplacement = { protection: SecretProtection; reset?: CredentialReset };

export type HostSecretCipherOptions = {
  platform: NodeJS.Platform;
  dataDirectory: string;
  /** Null where no OS store is used. */
  keyStore: WrappingKeyStore | null;
  /**
   * The distinct key ids that sealed blobs in the vault name (see `readSealedKeyIds`). Rejects
   * when the vault cannot be inspected. Omitted means the vault holds no sealed blob.
   */
  sealedKeyIds?: () => Promise<readonly string[]>;
};

type Resolution = {
  protection: SecretProtection;
  sealing?: WrappedKeyCipher;
  /**
   * Set only when replacing the key drops nothing on an ambiguous answer: the store was reached,
   * and it said it lacks every key in `lostKeyIds` (empty when nothing is sealed).
   */
  replaceable?: { lostKeyIds: readonly string[] };
};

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
 * only {@link replaceLostKey} forgets a key, and only one the store says it no longer has.
 */
export class HostSecretCipher implements SecretCipher {
  private resolution: Resolution = { protection: NOT_OPENED };
  private queue: Promise<unknown> = Promise.resolve();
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
   * Replaces the key only when a fresh decision says the store was reached and lacks every key the
   * stored secrets are sealed under, or the key reference is unreadable and nothing is sealed. The
   * new key must be obtained and recorded before it is used; on any other answer nothing changes.
   * Secrets sealed under a lost key then no longer decrypt, and the vault drops them on its next
   * read; `reset` says so.
   */
  replaceLostKey(signal: AbortSignal = new AbortController().signal): Promise<KeyReplacement> {
    return this.enqueue(async () => {
      if (this.resolution.sealing || !this.resolution.replaceable) return { protection: this.resolution.protection };
      this.resolution = await resolveSecretProtection(this.options, signal);
      const { keyStore, dataDirectory } = this.options;
      const { replaceable } = this.resolution;
      if (!replaceable || !keyStore) return { protection: this.resolution.protection };

      const backend = keyStore.backend;
      const obtained = await keyStore.obtain(signal);
      if (obtained.state !== 'found') {
        this.resolution = { protection: unavailableFrom(backend, obtained) };
        return { protection: this.resolution.protection };
      }
      const sealing = adoptKey(obtained.keyId, obtained.key);
      try {
        await recordKey(dataDirectory, backend, obtained.keyId);
      } catch {
        sealing.dispose();
        this.resolution = {
          protection: {
            kind: 'unavailable',
            backend,
            reason: 'store-error',
            detail: 'the key reference could not be written',
          },
        };
        return { protection: this.resolution.protection };
      }
      this.resolution = { protection: { kind: 'os-key', backend }, sealing };
      const { lostKeyIds } = replaceable;
      return {
        protection: this.resolution.protection,
        ...(lostKeyIds.length > 0
          ? { reset: { kind: 'credentials-reset', reason: 'key-missing', backend, previousKeyIds: lostKeyIds } }
          : {}),
      };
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

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next;
    return next;
  }

  private async reopen(signal: AbortSignal): Promise<SecretProtection> {
    if (this.resolution.sealing) return this.resolution.protection;
    this.resolution = await resolveSecretProtection(this.options, signal);
    return this.resolution.protection;
  }
}

/**
 * The decision table; exported for tests. Never weakens what the data directory records, and
 * treats a sealed blob as a record of its key: with the reference gone or unreadable, the key ids
 * the blobs name are looked up before anything else is decided.
 */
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
  let unreadable: string | undefined;
  try {
    reference = await readSecretKeyReference(dataDirectory);
  } catch (err) {
    unreadable = err instanceof UnreadableKeyReferenceError ? err.message : 'the key reference could not be read';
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
    if (lookup.state === 'found') {
      return { protection: { kind: 'os-key', backend }, sealing: adoptKey(reference.keyId, lookup.key) };
    }
    if (lookup.state === 'missing') {
      return {
        protection: { kind: 'unavailable', backend, reason: 'key-missing' },
        replaceable: { lostKeyIds: [reference.keyId] },
      };
    }
    return { protection: unavailableFrom(backend, lookup) };
  }

  let sealedKeyIds: readonly string[];
  try {
    sealedKeyIds = (await options.sealedKeyIds?.()) ?? [];
  } catch {
    return {
      protection: {
        kind: 'unavailable',
        backend,
        reason: 'store-error',
        detail: 'the stored secrets could not be inspected',
      },
    };
  }
  if (sealedKeyIds.length > 0) return recoverRecordedKey(keyStore, dataDirectory, sealedKeyIds, signal);
  if (unreadable !== undefined) {
    return {
      protection: { kind: 'unavailable', backend, reason: 'reference-unreadable', detail: unreadable },
      replaceable: { lostKeyIds: [] },
    };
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
    await recordKey(dataDirectory, backend, obtained.keyId);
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

/**
 * The reference is gone or unreadable but sealed blobs name their keys: looks every one up, and
 * rewrites the reference for the one the store holds. Any answer short of found or a definitive
 * missing keeps the secrets and reports why.
 */
async function recoverRecordedKey(
  keyStore: WrappingKeyStore,
  dataDirectory: string,
  keyIds: readonly string[],
  signal: AbortSignal
): Promise<Resolution> {
  const backend = keyStore.backend;
  const found: { keyId: string; key: Buffer }[] = [];
  const unanswered: KeyUnavailable[] = [];
  const missing: string[] = [];
  for (const keyId of keyIds) {
    const lookup = await keyStore.read(keyId, signal);
    if (lookup.state === 'found') found.push({ keyId, key: lookup.key });
    else if (lookup.state === 'missing') missing.push(keyId);
    else unanswered.push(lookup);
  }

  const blocking = unanswered.find(lookup => lookup.state === 'locked') ?? unanswered[0];
  if (blocking || found.length > 1) {
    for (const { key } of found) key.fill(0);
    if (blocking) return { protection: unavailableFrom(backend, blocking) };
    return {
      protection: {
        kind: 'unavailable',
        backend,
        reason: 'store-error',
        detail: 'the stored secrets are sealed under more than one key',
      },
    };
  }
  const [recovered] = found;
  if (!recovered) {
    return {
      protection: { kind: 'unavailable', backend, reason: 'key-missing' },
      replaceable: { lostKeyIds: missing },
    };
  }

  const sealing = adoptKey(recovered.keyId, recovered.key);
  try {
    await recordKey(dataDirectory, backend, recovered.keyId);
  } catch {
    sealing.dispose();
    return {
      protection: {
        kind: 'unavailable',
        backend,
        reason: 'store-error',
        detail: 'the key reference could not be rewritten',
      },
    };
  }
  return { protection: { kind: 'os-key', backend }, sealing };
}

function recordKey(dataDirectory: string, backend: WrappingKeyBackend, keyId: string): Promise<void> {
  return writeSecretKeyReference(dataDirectory, { version: 1, backend, keyId, createdAt: new Date().toISOString() });
}

function unavailableFrom(backend: WrappingKeyBackend, lookup: KeyUnavailable): SecretProtection {
  switch (lookup.state) {
    case 'absent':
      return { kind: 'unavailable', backend, reason: 'store-missing', ...detailOf(lookup) };
    case 'locked':
      return { kind: 'unavailable', backend, reason: 'locked', ...detailOf(lookup) };
    case 'failed':
      return { kind: 'unavailable', backend, reason: 'store-error', detail: lookup.detail };
  }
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
          return `the host key is missing from ${store}; signing in again replaces it and resets the sign-ins stored on this host`;
        case 'store-missing':
          return `${store} is not running; start it, then sign in or restart the host`;
        case 'reference-unreadable':
          return `the record of the host key is unreadable${protection.detail ? ` (${protection.detail})` : ''}; signing in again finds or replaces the key, and nothing stored is lost`;
        case 'store-error':
          return `${store} could not be used${protection.detail ? ` (${protection.detail})` : ''}`;
        case 'unprotectable':
          return 'this system offers no protected storage, so sign-ins last until the host stops';
      }
    }
  }
}

/** A one-line log summary: kind, backend, and the reason when unavailable. Names no key and no secret. */
export function summarizeSecretProtection(protection: SecretProtection): string {
  switch (protection.kind) {
    case 'os-key':
      return `os-key (${protection.backend})`;
    case 'file-permissions':
      return protection.osKeyStore
        ? `file-permissions (${protection.osKeyStore.backend} ${protection.osKeyStore.state})`
        : 'file-permissions';
    case 'unavailable':
      return `unavailable (${protection.backend ?? 'no store'}: ${protection.reason})`;
  }
}

/** A short, user-presentable sentence; names no key. */
export function describeCredentialReset(reset: CredentialReset): string {
  return `the sign-ins stored on this host were reset, because ${backendName(reset.backend)} no longer has the key that sealed them`;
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
