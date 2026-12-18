import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { describeSecretProtection, HostSecretCipher } from './hostSecretCipher';
import { createPermissionProtectedCipher } from './permissionProtectedCipher';
import { SECRET_KEY_REFERENCE_FILE, writeSecretKeyReference } from './secretKeyReference';
import { ForeignKeyError, isWrappedKeyBlob, WrappedKeyCipher, wrappedBlobKeyId } from './wrappedKeyCipher';
import type { KeyLookup, KeyObtained, WrappingKeyStore } from './wrappingKeyStore';

const POSIX = process.platform !== 'win32';
const SECRET = '{"refreshToken":"refresh-1"}';

/** An in-memory store: one key per data directory, as the Secret Service store keeps it. */
function fakeStore(overrides: { read?: () => KeyLookup; obtain?: () => KeyObtained } = {}) {
  const keys = new Map<string, Buffer>();
  const store = {
    backend: 'secret-service' as const,
    keys,
    read: vi.fn(async (keyId: string): Promise<KeyLookup> => {
      if (overrides.read) return overrides.read();
      const key = keys.get(keyId);
      return key ? { state: 'found', key: Buffer.from(key) } : { state: 'missing' };
    }),
    obtain: vi.fn(async (): Promise<KeyObtained> => {
      if (overrides.obtain) return overrides.obtain();
      const existing = [...keys.entries()][0];
      if (existing) return { state: 'found', keyId: existing[0], key: Buffer.from(existing[1]) };
      const keyId = randomUUID();
      keys.set(keyId, randomBytes(32));
      return { state: 'found', keyId, key: Buffer.from(keys.get(keyId) as Buffer) };
    }),
  };
  return store satisfies WrappingKeyStore;
}

async function scratch(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'host-secret-cipher-'));
}

async function referenceTo(
  dataDirectory: string,
  keyId: string,
  backend: 'secret-service' | 'keychain' = 'secret-service'
) {
  await writeSecretKeyReference(dataDirectory, { version: 1, backend, keyId, createdAt: '2026-12-01T00:00:00.000Z' });
}

/** `blobs` stand in for the vault: the cipher learns the key ids they name, as the host's probe would. */
function cipher(
  dataDirectory: string,
  keyStore: WrappingKeyStore | null,
  platform: NodeJS.Platform = 'linux',
  blobs: Buffer[] = []
) {
  const sealedKeyIds = async () => [...new Set(blobs.flatMap(blob => wrappedBlobKeyId(blob) ?? []))];
  return new HostSecretCipher({ platform, dataDirectory, keyStore, sealedKeyIds });
}

async function recordedReference(dataDirectory: string): Promise<{ keyId: string }> {
  return JSON.parse(await readFile(join(dataDirectory, SECRET_KEY_REFERENCE_FILE), 'utf8')) as { keyId: string };
}

describe('HostSecretCipher', () => {
  it('stores nothing before it is opened', () => {
    const unopened = cipher('/nowhere', null);
    expect(unopened.protection).toMatchObject({ kind: 'unavailable' });
    expect(() => unopened.encryptString(SECRET)).toThrow();
  });

  describe('without an OS store', () => {
    it('writes exactly what the 0600 cipher wrote before', async () => {
      const host = cipher(await scratch(), null);
      expect(await host.open()).toEqual({ kind: 'file-permissions' });
      expect(host.atRestProtection).toBe('file-permissions');
      expect(host.isEncryptionAvailable()).toBe(false);
      const legacy = createPermissionProtectedCipher('linux');
      expect(host.encryptString(SECRET).equals(legacy.encryptString(SECRET))).toBe(true);
      expect(host.decryptString(legacy.encryptString(SECRET))).toBe(SECRET);
      expect(host.needsReencrypt(legacy.encryptString(SECRET))).toBe(false);
    });

    it('keeps secrets in memory only on Windows', async () => {
      const host = cipher(await scratch(), null, 'win32');
      expect(await host.open()).toEqual({ kind: 'unavailable', backend: null, reason: 'unprotectable' });
      expect(host.atRestProtection).toBeUndefined();
      expect(() => host.encryptString(SECRET)).toThrow();
    });
  });

  describe('with an OS store and no key recorded', () => {
    it.skipIf(!POSIX)('obtains a key, records it owner-only, then seals', async () => {
      const dataDirectory = await scratch();
      const store = fakeStore();
      const host = cipher(dataDirectory, store);
      expect(await host.open()).toEqual({ kind: 'os-key', backend: 'secret-service' });
      expect(host.atRestProtection).toBeUndefined();

      const keyId = [...store.keys.keys()][0];
      const reference = JSON.parse(await readFile(join(dataDirectory, SECRET_KEY_REFERENCE_FILE), 'utf8')) as {
        keyId: string;
      };
      expect(reference.keyId).toBe(keyId);
      expect((await stat(join(dataDirectory, SECRET_KEY_REFERENCE_FILE))).mode & 0o777).toBe(0o600);

      const sealed = host.encryptString(SECRET);
      expect(isWrappedKeyBlob(sealed)).toBe(true);
      expect(sealed.includes(Buffer.from('refresh-1'))).toBe(false);
      expect(host.decryptString(sealed)).toBe(SECRET);
    });

    it.each(['absent', 'locked'] as const)('stays on 0600 files when the store is %s, and says why', async state => {
      const host = cipher(await scratch(), fakeStore({ obtain: () => ({ state }) }));
      expect(await host.open()).toEqual({ kind: 'file-permissions', osKeyStore: { backend: 'secret-service', state } });
      expect(host.atRestProtection).toBe('file-permissions');
    });

    it('stays on 0600 files when the store fails', async () => {
      const host = cipher(await scratch(), fakeStore({ obtain: () => ({ state: 'failed', detail: 'boom' }) }));
      expect(await host.open()).toEqual({
        kind: 'file-permissions',
        osKeyStore: { backend: 'secret-service', state: 'failed', detail: 'boom' },
      });
    });

    it('re-seals 0600 secrets once a key is in use', async () => {
      const host = cipher(await scratch(), fakeStore());
      await host.open();
      const legacy = createPermissionProtectedCipher('linux').encryptString(SECRET);
      expect(host.decryptString(legacy)).toBe(SECRET);
      expect(host.needsReencrypt(legacy)).toBe(true);
      expect(host.needsReencrypt(host.encryptString(SECRET))).toBe(false);
    });

    it('upgrades from 0600 files to an OS key when the store comes up, and never back', async () => {
      let state: 'absent' | 'up' = 'absent';
      const store = fakeStore();
      const obtain = store.obtain.getMockImplementation();
      store.obtain.mockImplementation(async () =>
        state === 'absent' ? { state: 'absent' } : (obtain as () => Promise<KeyObtained>)()
      );
      const host = cipher(await scratch(), store);

      expect((await host.open()).kind).toBe('file-permissions');
      state = 'up';
      expect((await host.open()).kind).toBe('os-key');
      store.read.mockResolvedValue({ state: 'absent' });
      store.obtain.mockResolvedValue({ state: 'absent' });
      expect((await host.open()).kind).toBe('os-key');
      expect(host.decryptString(host.encryptString(SECRET))).toBe(SECRET);
    });
  });

  describe('crash ordering: the reference is on disk before anything is sealed', () => {
    it('stays on 0600 files, sealing nothing, when the reference cannot be written', async () => {
      const store = fakeStore();
      const host = cipher(join(await scratch(), 'missing-directory'), store);
      expect(await host.open()).toEqual({
        kind: 'file-permissions',
        osKeyStore: { backend: 'secret-service', state: 'failed', detail: 'the key reference could not be written' },
      });
      expect(host.isEncryptionAvailable()).toBe(false);
      expect(isWrappedKeyBlob(host.encryptString(SECRET))).toBe(false);
    });

    it('reuses the stored key after a crash between obtaining it and recording it', async () => {
      const dataDirectory = await scratch();
      const store = fakeStore();
      await store.obtain();
      const keyId = [...store.keys.keys()][0];
      expect(await cipher(dataDirectory, store).open()).toMatchObject({ kind: 'os-key' });
      expect(store.keys.size).toBe(1);
      expect(JSON.parse(await readFile(join(dataDirectory, SECRET_KEY_REFERENCE_FILE), 'utf8'))).toMatchObject({
        keyId,
      });
    });

    it('ignores a temporary file a crash left mid-write', async () => {
      const dataDirectory = await scratch();
      await writeFile(join(dataDirectory, `${SECRET_KEY_REFERENCE_FILE}.123.abcd.tmp`), '{"version":1');
      expect(await cipher(dataDirectory, fakeStore()).open()).toMatchObject({ kind: 'os-key' });
    });

    it('opens normally after a crash between recording the key and sealing the first secret', async () => {
      const dataDirectory = await scratch();
      const store = fakeStore();
      await cipher(dataDirectory, store).open();
      const reopened = cipher(dataDirectory, store);
      expect(await reopened.open()).toMatchObject({ kind: 'os-key' });
      expect(store.keys.size).toBe(1);
      expect(store.obtain).toHaveBeenCalledTimes(1);
    });

    it('leaves no temporary file behind', async () => {
      const dataDirectory = await scratch();
      await cipher(dataDirectory, fakeStore()).open();
      expect(await readdir(dataDirectory)).toEqual([SECRET_KEY_REFERENCE_FILE]);
    });
  });

  describe('with a key recorded', () => {
    async function recorded(lookup?: () => KeyLookup) {
      const dataDirectory = await scratch();
      const store = fakeStore(lookup ? { read: lookup } : {});
      const keyId = randomUUID();
      store.keys.set(keyId, randomBytes(32));
      await referenceTo(dataDirectory, keyId);
      return { dataDirectory, store, keyId, host: cipher(dataDirectory, store) };
    }

    it('reads the key by id and seals with it', async () => {
      const { store, keyId, host } = await recorded();
      expect(await host.open()).toEqual({ kind: 'os-key', backend: 'secret-service' });
      expect(store.read).toHaveBeenCalledWith(keyId, expect.anything());
      expect(store.obtain).not.toHaveBeenCalled();
      const independent = new WrappedKeyCipher(keyId, Buffer.from(store.keys.get(keyId) as Buffer));
      expect(independent.decryptString(host.encryptString(SECRET))).toBe(SECRET);
    });

    it('keeps sealed secrets, and creates no new key, when the recorded key is missing', async () => {
      const { store, host } = await recorded(() => ({ state: 'missing' }));
      expect(await host.open()).toEqual({ kind: 'unavailable', backend: 'secret-service', reason: 'key-missing' });
      expect(store.obtain).not.toHaveBeenCalled();
      const foreign = new WrappedKeyCipher(randomUUID(), randomBytes(32)).encryptString(SECRET);
      expect(() => host.decryptString(foreign)).toThrow(/unavailable/);
      expect(() => host.encryptString(SECRET)).toThrow();
      expect(() => host.decryptString(createPermissionProtectedCipher('linux').encryptString(SECRET))).toThrow();
    });

    it.each([
      ['absent', 'store-missing'],
      ['locked', 'locked'],
    ] as const)('reports a %s store as %s rather than falling back to 0600 files', async (state, reason) => {
      const { host } = await recorded(() => ({ state }));
      expect(await host.open()).toEqual({ kind: 'unavailable', backend: 'secret-service', reason });
      expect(host.atRestProtection).toBeUndefined();
      expect(() => host.encryptString(SECRET)).toThrow();
    });

    it('reports a failing store as a store error with its detail', async () => {
      const { host } = await recorded(() => ({ state: 'failed', detail: 'the Secret Service did not answer in time' }));
      expect(await host.open()).toEqual({
        kind: 'unavailable',
        backend: 'secret-service',
        reason: 'store-error',
        detail: 'the Secret Service did not answer in time',
      });
    });

    it('refuses a key another backend recorded', async () => {
      const dataDirectory = await scratch();
      await referenceTo(dataDirectory, randomUUID(), 'keychain');
      expect(await cipher(dataDirectory, fakeStore()).open()).toMatchObject({
        kind: 'unavailable',
        reason: 'store-error',
      });
    });

    it('refuses a corrupt reference instead of creating a new key over it', async () => {
      const dataDirectory = await scratch();
      await writeFile(join(dataDirectory, SECRET_KEY_REFERENCE_FILE), 'not json', { mode: 0o600 });
      const store = fakeStore();
      expect(await cipher(dataDirectory, store).open()).toMatchObject({
        kind: 'unavailable',
        reason: 'reference-unreadable',
      });
      expect(store.obtain).not.toHaveBeenCalled();
    });

    it('fails a blob sealed under another key as foreign', async () => {
      const { host } = await recorded();
      await host.open();
      const foreign = new WrappedKeyCipher(randomUUID(), randomBytes(32)).encryptString(SECRET);
      expect(() => host.decryptString(foreign)).toThrow(ForeignKeyError);
    });

    it('zero-fills the buffer the store handed over', async () => {
      const handed = randomBytes(32);
      const { host } = await recorded(() => ({ state: 'found', key: handed }));
      await host.open();
      expect(handed.equals(Buffer.alloc(32))).toBe(true);
      expect(host.decryptString(host.encryptString(SECRET))).toBe(SECRET);
    });
  });

  describe('replaceLostKey', () => {
    it('replaces a key the store says is missing, and reports the reset', async () => {
      const dataDirectory = await scratch();
      const store = fakeStore();
      const lostId = randomUUID();
      await referenceTo(dataDirectory, lostId);
      const host = cipher(dataDirectory, store);
      expect((await host.open()).kind).toBe('unavailable');
      const sealedUnderLostKey = new WrappedKeyCipher(lostId, randomBytes(32)).encryptString(SECRET);

      expect(await host.replaceLostKey()).toEqual({
        protection: { kind: 'os-key', backend: 'secret-service' },
        reset: {
          kind: 'credentials-reset',
          reason: 'key-missing',
          backend: 'secret-service',
          previousKeyIds: [lostId],
        },
      });
      expect((await recordedReference(dataDirectory)).keyId).not.toBe(lostId);
      expect(() => host.decryptString(sealedUnderLostKey)).toThrow(ForeignKeyError);
    });

    it('finds the stored key again when the reference is unreadable and nothing is sealed', async () => {
      const dataDirectory = await scratch();
      const store = fakeStore();
      const first = cipher(dataDirectory, store);
      await first.open();
      await writeFile(join(dataDirectory, SECRET_KEY_REFERENCE_FILE), 'not json');

      const host = cipher(dataDirectory, store);
      expect(await host.open()).toMatchObject({ reason: 'reference-unreadable' });
      expect(await host.replaceLostKey()).toEqual({ protection: { kind: 'os-key', backend: 'secret-service' } });
      expect(store.keys.size).toBe(1);
      expect((await recordedReference(dataDirectory)).keyId).toBe([...store.keys.keys()][0]);
    });

    it.each([
      ['locked', { state: 'locked' } as const],
      ['store-missing', { state: 'absent' } as const],
      ['store-error', { state: 'failed', detail: 'timed out' } as const],
    ])('keeps a recorded key that is only %s', async (_reason, lookup) => {
      const dataDirectory = await scratch();
      await referenceTo(dataDirectory, randomUUID());
      const store = fakeStore({ read: () => lookup });
      const host = cipher(dataDirectory, store);
      const opened = await host.open();
      expect(await host.replaceLostKey()).toEqual({ protection: opened });
      expect(store.obtain).not.toHaveBeenCalled();
      expect(await readdir(dataDirectory)).toEqual([SECRET_KEY_REFERENCE_FILE]);
    });

    it('replaces nothing when no new key can be obtained, and keeps the old reference', async () => {
      const dataDirectory = await scratch();
      const lostId = randomUUID();
      await referenceTo(dataDirectory, lostId);
      const host = cipher(dataDirectory, fakeStore({ obtain: () => ({ state: 'locked' }) }));
      await host.open();

      expect(await host.replaceLostKey()).toEqual({
        protection: { kind: 'unavailable', backend: 'secret-service', reason: 'locked' },
      });
      expect((await recordedReference(dataDirectory)).keyId).toBe(lostId);
    });

    it('decides again before replacing, so a key that came back is used rather than replaced', async () => {
      const dataDirectory = await scratch();
      const store = fakeStore();
      const keyId = randomUUID();
      await referenceTo(dataDirectory, keyId);
      const host = cipher(dataDirectory, store);
      await host.open();
      const key = randomBytes(32);
      store.keys.set(keyId, Buffer.from(key));

      expect(await host.replaceLostKey()).toEqual({ protection: { kind: 'os-key', backend: 'secret-service' } });
      expect(host.decryptString(new WrappedKeyCipher(keyId, key).encryptString(SECRET))).toBe(SECRET);
      expect(store.obtain).not.toHaveBeenCalled();
    });
  });

  describe('sealed blobs with the key reference gone or unreadable', () => {
    async function sealedUnder(keyId: string, key: Buffer) {
      return [new WrappedKeyCipher(keyId, Buffer.from(key)).encryptString(SECRET)];
    }

    it('keeps the secrets and refuses to replace the key while the store is locked', async () => {
      const dataDirectory = await scratch();
      const blobs = await sealedUnder(randomUUID(), randomBytes(32));
      const store = fakeStore({ read: () => ({ state: 'locked' }) });
      const host = cipher(dataDirectory, store, 'linux', blobs);

      expect(await host.open()).toEqual({ kind: 'unavailable', backend: 'secret-service', reason: 'locked' });
      expect(() => host.decryptString(blobs[0] as Buffer)).toThrow(/unavailable/);
      expect((await host.replaceLostKey()).reset).toBeUndefined();
      expect(store.obtain).not.toHaveBeenCalled();
      expect(await readdir(dataDirectory)).toEqual([]);
    });

    it('rebuilds the reference from the blob when the store still holds the key', async () => {
      const dataDirectory = await scratch();
      const store = fakeStore();
      const keyId = randomUUID();
      const key = randomBytes(32);
      store.keys.set(keyId, Buffer.from(key));
      const blobs = await sealedUnder(keyId, key);
      const host = cipher(dataDirectory, store, 'linux', blobs);

      expect(await host.open()).toEqual({ kind: 'os-key', backend: 'secret-service' });
      expect(host.decryptString(blobs[0] as Buffer)).toBe(SECRET);
      expect((await recordedReference(dataDirectory)).keyId).toBe(keyId);
      expect(store.obtain).not.toHaveBeenCalled();
    });

    it('reports key-missing when the store definitively lacks the key, and replaces it only then', async () => {
      const dataDirectory = await scratch();
      const lostId = randomUUID();
      const host = cipher(dataDirectory, fakeStore(), 'linux', await sealedUnder(lostId, randomBytes(32)));

      expect(await host.open()).toMatchObject({ kind: 'unavailable', reason: 'key-missing' });
      expect(await host.replaceLostKey()).toMatchObject({
        protection: { kind: 'os-key' },
        reset: { kind: 'credentials-reset', previousKeyIds: [lostId] },
      });
      expect((await recordedReference(dataDirectory)).keyId).not.toBe(lostId);
    });

    it('looks the blob key up when the reference is unreadable, and leaves the reference alone if locked', async () => {
      const dataDirectory = await scratch();
      await writeFile(join(dataDirectory, SECRET_KEY_REFERENCE_FILE), 'not json');
      const store = fakeStore({ read: () => ({ state: 'locked' }) });
      const host = cipher(dataDirectory, store, 'linux', await sealedUnder(randomUUID(), randomBytes(32)));

      expect(await host.open()).toMatchObject({ reason: 'locked' });
      expect((await host.replaceLostKey()).reset).toBeUndefined();
      expect(await readFile(join(dataDirectory, SECRET_KEY_REFERENCE_FILE), 'utf8')).toBe('not json');
    });

    it('rewrites an unreadable reference from the blob when the key is found', async () => {
      const dataDirectory = await scratch();
      await writeFile(join(dataDirectory, SECRET_KEY_REFERENCE_FILE), 'not json');
      const store = fakeStore();
      const keyId = randomUUID();
      const key = randomBytes(32);
      store.keys.set(keyId, Buffer.from(key));
      const host = cipher(dataDirectory, store, 'linux', await sealedUnder(keyId, key));

      expect(await host.open()).toEqual({ kind: 'os-key', backend: 'secret-service' });
      expect((await recordedReference(dataDirectory)).keyId).toBe(keyId);
    });

    it('refuses to choose between two keys the store holds', async () => {
      const dataDirectory = await scratch();
      const store = fakeStore();
      const blobs: Buffer[] = [];
      for (let i = 0; i < 2; i++) {
        const keyId = randomUUID();
        const key = randomBytes(32);
        store.keys.set(keyId, Buffer.from(key));
        blobs.push(...(await sealedUnder(keyId, key)));
      }
      const host = cipher(dataDirectory, store, 'linux', blobs);

      expect(await host.open()).toMatchObject({
        reason: 'store-error',
        detail: expect.stringMatching(/more than one/),
      });
      expect((await host.replaceLostKey()).reset).toBeUndefined();
    });

    it('refuses to decide when the vault cannot be inspected', async () => {
      const dataDirectory = await scratch();
      const store = fakeStore();
      const host = new HostSecretCipher({
        platform: 'linux',
        dataDirectory,
        keyStore: store,
        sealedKeyIds: () => Promise.reject(new Error('EACCES')),
      });

      expect(await host.open()).toMatchObject({ reason: 'store-error' });
      expect((await host.replaceLostKey()).reset).toBeUndefined();
      expect(store.obtain).not.toHaveBeenCalled();
    });
  });

  it('zero-fills its key on dispose and stops sealing', async () => {
    const host = cipher(await scratch(), fakeStore());
    await host.open();
    host.dispose();
    expect(host.isEncryptionAvailable()).toBe(false);
    expect(() => host.encryptString(SECRET)).toThrow();
  });

  it('describes every protection without naming a secret', () => {
    expect(describeSecretProtection({ kind: 'unavailable', backend: 'secret-service', reason: 'locked' })).toMatch(
      /locked/
    );
    expect(
      describeSecretProtection({ kind: 'unavailable', backend: 'secret-service', reason: 'store-missing' })
    ).toMatch(/not running/);
    expect(describeSecretProtection({ kind: 'os-key', backend: 'secret-service' })).toMatch(/Secret Service/);
  });
});

describe('WrappedKeyCipher', () => {
  const keyId = randomUUID();

  it('names its key id in the header, readable without the key', () => {
    const blob = new WrappedKeyCipher(keyId, randomBytes(32)).encryptString(SECRET);
    expect(wrappedBlobKeyId(blob)).toBe(keyId);
    expect(wrappedBlobKeyId(blob.subarray(0, 30))).toBeNull();
    expect(wrappedBlobKeyId(createPermissionProtectedCipher('linux').encryptString(SECRET))).toBeNull();
  });

  it('round-trips and rejects a tampered blob', () => {
    const wrapped = new WrappedKeyCipher(keyId, randomBytes(32));
    const sealed = wrapped.encryptString('h\u00e9llo');
    expect(wrapped.decryptString(sealed)).toBe('h\u00e9llo');
    const tampered = Buffer.from(sealed);
    tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 1;
    expect(() => wrapped.decryptString(tampered)).toThrow();
  });

  it('uses a fresh nonce for every blob', () => {
    const wrapped = new WrappedKeyCipher(keyId, randomBytes(32));
    expect(wrapped.encryptString('x').equals(wrapped.encryptString('x'))).toBe(false);
  });

  it('refuses a key of the wrong size or a malformed id', () => {
    expect(() => new WrappedKeyCipher(keyId, randomBytes(16))).toThrow();
    expect(() => new WrappedKeyCipher('not-a-uuid', randomBytes(32))).toThrow();
  });

  it('refuses a truncated blob', () => {
    const wrapped = new WrappedKeyCipher(keyId, randomBytes(32));
    expect(() => wrapped.decryptString(wrapped.encryptString('x').subarray(0, 20))).toThrow();
  });

  it('zero-fills its key on dispose', () => {
    const key = randomBytes(32);
    new WrappedKeyCipher(keyId, key).dispose();
    expect(key.equals(Buffer.alloc(32))).toBe(true);
  });
});
