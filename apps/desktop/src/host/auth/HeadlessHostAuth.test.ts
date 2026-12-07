import { randomBytes, randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  AuthenticatedApiClient,
  DeviceFlowClient,
  DeviceFlowResponse,
  TokenResponse,
} from '@bike4mind/client-auth';
import { createHeadlessHostAuth, type HeadlessHostAuth, type HeadlessHostAuthOptions } from './HeadlessHostAuth';
import type { KeyLookup, KeyObtained, WrappingKeyStore } from './wrappingKeyStore';

// Any import of electron, direct or transitive, fails the suite: the host runs without it.
const electronGuard = vi.hoisted(() => ({ imported: false }));
vi.mock('electron', () => {
  electronGuard.imported = true;
  return new Proxy(
    {},
    {
      get(_target, property) {
        throw new Error(`electron.${String(property)} accessed from the headless host`);
      },
    }
  );
});

const HOSTED = 'https://b4m.example.com';
const VAULT_FILE = 'auth-vault.json';
const KEY_REFERENCE_FILE = 'secret-key.json';
const POSIX = process.platform !== 'win32';

/** A JWT-shaped token whose payload carries only the `id` claim the vault labels tokens with. */
function fakeAccessToken(userId: string): string {
  const payload = Buffer.from(JSON.stringify({ id: userId }), 'utf8').toString('base64url');
  return `header.${payload}.signature`;
}

const ACCESS_TOKEN = fakeAccessToken('user-1');
const REFRESH_TOKEN = 'refresh-1';

const grant: TokenResponse = {
  access_token: ACCESS_TOKEN,
  refresh_token: REFRESH_TOKEN,
  token_type: 'Bearer',
  expires_in: 1800,
};

const deviceFlowResponse: DeviceFlowResponse = {
  device_code: 'device-code',
  user_code: 'WDJB-MJHT',
  verification_uri: `${HOSTED}/activate`,
  verification_uri_complete: `${HOSTED}/activate?code=WDJB-MJHT`,
  expires_in: 600,
  interval: 5,
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

function fakeDeviceFlow() {
  const client = {
    initiateDeviceFlow: vi.fn().mockResolvedValue(deviceFlowResponse),
    waitForAuthorization: vi.fn().mockResolvedValue(grant),
    refreshToken: vi.fn(),
  };
  return client as unknown as DeviceFlowClient & typeof client;
}

function silentLogger() {
  return { debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

async function scratchDirectory(): Promise<string> {
  return join(await mkdtemp(join(tmpdir(), 'headless-host-auth-')), 'host');
}

const instances: HeadlessHostAuth[] = [];

afterEach(() => {
  for (const instance of instances.splice(0)) instance.dispose();
});

function build(dataDirectory: string, overrides: Partial<HeadlessHostAuthOptions> = {}) {
  const device = fakeDeviceFlow();
  const logger = silentLogger();
  const get = vi.fn().mockResolvedValue({ user: { id: 'user-1', email: 'rider@example.com' } });
  const auth = createHeadlessHostAuth({
    dataDirectory,
    logger,
    userAgent: 'b4m-host/test',
    defaultApiUrl: HOSTED,
    createDeviceFlowClient: () => device,
    createApiClient: () => ({ get }) as unknown as AuthenticatedApiClient,
    // Never the real session bus: tests that exercise a key store pass a fake.
    secretKeyStore: null,
    ...overrides,
  });
  instances.push(auth);
  return { auth, device, logger, get };
}

async function signedIn(dataDirectory: string) {
  const built = build(dataDirectory);
  await built.auth.initialize();
  await built.auth.startSignIn();
  await vi.waitFor(() => expect(built.auth.status().account).not.toBeNull());
  return built;
}

/** Resolves after pending promise callbacks and a macrotask, so a stray rejection would surface. */
function settle(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve));
}

describe('createHeadlessHostAuth', () => {
  it('runs without electron', async () => {
    await signedIn(await scratchDirectory());
    expect(electronGuard.imported).toBe(false);
  });

  it('returns the code and URL before approval, then signs in once the user approves', async () => {
    const dataDirectory = await scratchDirectory();
    const approval = deferred<TokenResponse>();
    const { auth, device, logger } = build(dataDirectory);
    device.waitForAuthorization.mockReturnValue(approval.promise);
    await auth.initialize();

    const before = Date.now();
    const started = await auth.startSignIn();

    expect(started).toEqual({
      verificationUrl: `${HOSTED}/activate?code=WDJB-MJHT`,
      userCode: 'WDJB-MJHT',
      expiresAt: expect.any(Number),
    });
    expect(started.expiresAt).toBeGreaterThanOrEqual(before + 600_000 - 1000);
    expect(started.expiresAt).toBeLessThanOrEqual(Date.now() + 600_000);
    expect(auth.status()).toEqual({ account: null });
    expect(auth.getApiClient()).toBeNull();

    approval.resolve(grant);
    await vi.waitFor(() =>
      expect(auth.status()).toEqual({
        account: { userId: 'user-1', environmentUrl: HOSTED, email: 'rider@example.com' },
      })
    );
    expect(auth.getApiClient()).not.toBeNull();
    expect(auth.getState().storage).toBe(POSIX ? 'file-permissions' : 'unavailable');

    const logged = JSON.stringify([logger.debug.mock.calls, logger.warn.mock.calls, logger.error.mock.calls]);
    expect(logged).not.toContain(ACCESS_TOKEN);
    expect(logged).not.toContain(REFRESH_TOKEN);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('falls back to the plain verification page when the server sends no code-filled link', async () => {
    const { auth, device } = build(await scratchDirectory());
    device.initiateDeviceFlow.mockResolvedValue({ ...deviceFlowResponse, verification_uri_complete: undefined });
    await auth.initialize();

    expect((await auth.startSignIn()).verificationUrl).toBe(`${HOSTED}/activate`);
  });

  it('reports that no browser was opened, so the client shows the code itself', async () => {
    const approval = deferred<TokenResponse>();
    const { auth, device, logger } = build(await scratchDirectory());
    device.waitForAuthorization.mockReturnValue(approval.promise);
    await auth.initialize();

    await auth.startSignIn();
    await settle();

    expect(auth.getState().pending?.browserOpened).toBe(false);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it.skipIf(!POSIX)('stores the vault owner-only in an owner-only directory', async () => {
    const dataDirectory = await scratchDirectory();
    await signedIn(dataDirectory);

    const vault = JSON.parse(await readFile(join(dataDirectory, VAULT_FILE), 'utf8')) as { tokens: object };
    expect(Object.keys(vault.tokens)).toHaveLength(1);

    expect((await stat(dataDirectory)).mode & 0o777).toBe(0o700);
    expect((await stat(join(dataDirectory, VAULT_FILE))).mode & 0o777).toBe(0o600);
  });

  it.skipIf(!POSIX)('tightens a pre-existing data directory that others can read', async () => {
    const dataDirectory = await scratchDirectory();
    await mkdir(dataDirectory, { recursive: true });
    await chmod(dataDirectory, 0o755);

    const { auth } = build(dataDirectory);
    await auth.initialize();

    expect((await stat(dataDirectory)).mode & 0o777).toBe(0o700);
  });

  it.skipIf(!POSIX)('stays signed in across a restart without another device flow', async () => {
    const dataDirectory = await scratchDirectory();
    const first = await signedIn(dataDirectory);
    first.auth.dispose();

    const second = build(dataDirectory);
    await second.auth.initialize();

    expect(second.auth.status()).toEqual({
      account: { userId: 'user-1', environmentUrl: HOSTED, email: 'rider@example.com' },
    });
    expect(second.device.initiateDeviceFlow).not.toHaveBeenCalled();
  });

  it.skipIf(!POSIX)('clears the stored tokens on sign-out', async () => {
    const dataDirectory = await scratchDirectory();
    const { auth } = await signedIn(dataDirectory);

    await auth.signOut();

    expect(auth.status()).toEqual({ account: null });
    const vault = JSON.parse(await readFile(join(dataDirectory, VAULT_FILE), 'utf8')) as { tokens: object };
    expect(vault.tokens).toEqual({});

    const restarted = build(dataDirectory);
    await restarted.auth.initialize();
    expect(restarted.auth.status()).toEqual({ account: null });
  });

  it.skipIf(POSIX)('keeps tokens off disk on Windows, where file modes restrict nothing', async () => {
    const dataDirectory = await scratchDirectory();
    const { auth } = await signedIn(dataDirectory);

    expect(auth.getState().storage).toBe('unavailable');
    const vault = JSON.parse(await readFile(join(dataDirectory, VAULT_FILE), 'utf8')) as { tokens: object };
    expect(vault.tokens).toEqual({});
  });

  it.each([
    ['denied', 'access_denied'],
    ['expired', 'expired_token'],
  ])('returns to signed-out when the device flow is %s, and can start again', async (_label, reason) => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const { auth, device } = build(await scratchDirectory());
      device.waitForAuthorization.mockRejectedValueOnce(new Error(reason));
      await auth.initialize();

      await auth.startSignIn();
      await vi.waitFor(() => expect(auth.getState().status).toBe('signed-out'));
      await settle();

      expect(auth.status()).toEqual({ account: null });
      expect(auth.getState().pending).toBeUndefined();
      expect(unhandled).not.toHaveBeenCalled();

      await expect(auth.startSignIn()).resolves.toMatchObject({ userCode: 'WDJB-MJHT' });
      expect(device.initiateDeviceFlow).toHaveBeenCalledTimes(2);
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('rejects when the device flow cannot be initiated', async () => {
    const { auth, device } = build(await scratchDirectory());
    device.initiateDeviceFlow.mockRejectedValueOnce(new Error('network down'));
    await auth.initialize();

    await expect(auth.startSignIn()).rejects.toThrow();
    expect(auth.status()).toEqual({ account: null });
  });

  it('shares one device flow between concurrent and repeated starts', async () => {
    const initiation = deferred<DeviceFlowResponse>();
    const approval = deferred<TokenResponse>();
    const { auth, device } = build(await scratchDirectory());
    device.initiateDeviceFlow.mockReturnValue(initiation.promise);
    device.waitForAuthorization.mockReturnValue(approval.promise);
    await auth.initialize();

    const first = auth.startSignIn();
    const second = auth.startSignIn();
    initiation.resolve(deviceFlowResponse);

    const [a, b] = await Promise.all([first, second]);
    expect(b).toEqual(a);
    expect(await auth.startSignIn()).toEqual(a);
    expect(device.initiateDeviceFlow).toHaveBeenCalledTimes(1);
  });

  it('refuses to start a device flow while already signed in', async () => {
    const { auth, device } = await signedIn(await scratchDirectory());

    await expect(auth.startSignIn()).rejects.toThrow(/already signed in/i);
    expect(device.initiateDeviceFlow).toHaveBeenCalledTimes(1);
  });

  it('cancels a pending sign-in', async () => {
    const approval = deferred<TokenResponse>();
    const { auth, device } = build(await scratchDirectory());
    device.waitForAuthorization.mockReturnValue(approval.promise);
    await auth.initialize();
    await auth.startSignIn();

    await auth.cancelSignIn();
    approval.resolve(grant);
    await settle();

    expect(auth.getState()).toMatchObject({ status: 'signed-out', pending: undefined });
    expect(auth.status()).toEqual({ account: null });
  });

  it('forwards state changes to the caller', async () => {
    const onStateChanged = vi.fn();
    const { auth } = build(await scratchDirectory(), { onStateChanged });

    await auth.initialize();

    expect(onStateChanged).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'signed-out' }));
  });

  it('switches to the client server, keeping the session stored for the one it leaves', async () => {
    const other = 'http://localhost:3000';
    const { auth } = await signedIn(await scratchDirectory());

    await auth.useEnvironment(other);
    expect(auth.getState().environment.url).toBe(other);
    expect(auth.status()).toEqual({ account: null });

    await auth.useEnvironment(HOSTED);
    await vi.waitFor(() => expect(auth.status().account).toMatchObject({ userId: 'user-1', environmentUrl: HOSTED }));
  });

  it('leaves a host already on the client server untouched', async () => {
    const { auth, logger } = await signedIn(await scratchDirectory());
    logger.warn.mockClear();

    await auth.useEnvironment(`${HOSTED}/`);

    expect(auth.status().account).toMatchObject({ environmentUrl: HOSTED });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('rejects an invalid API URL instead of starting unconfigured', async () => {
    const { auth } = build(await scratchDirectory(), { defaultApiUrl: 'not a url' });

    await expect(auth.initialize()).rejects.toThrow();
  });
});

/**
 * A vault exactly as the 0600 cipher on main wrote it (TokenVault + permissionProtectedCipher):
 * the token blob is base64 of the token JSON. Hardcoded so a format change cannot hide behind a
 * round trip through the new code.
 */
const LEGACY_VAULT =
  '{\n  "version": 1,\n  "environment": {\n    "preset": "custom",\n    "customUrl": "https://b4m.example.com"\n  },\n  "tokens": {\n    "https://b4m.example.com": "eyJhY2Nlc3NUb2tlbiI6ImhlYWRlci5leUpwWkNJNkluVnpaWEl0TVNKOS5zaWduYXR1cmUiLCJyZWZyZXNoVG9rZW4iOiJyZWZyZXNoLTEiLCJleHBpcmVzQXQiOiIyMDMwLTAxLTAxVDAwOjAwOjAwLjAwMFoiLCJ1c2VySWQiOiJ1c2VyLTEifQ=="\n  }\n}';

async function legacyDataDirectory(): Promise<string> {
  const dataDirectory = await scratchDirectory();
  await mkdir(dataDirectory, { recursive: true, mode: 0o700 });
  await writeFile(join(dataDirectory, VAULT_FILE), LEGACY_VAULT, { mode: 0o600 });
  return dataDirectory;
}

function fakeKeyStore(state: { obtain: () => KeyObtained; read?: (keyId: string) => KeyLookup }): WrappingKeyStore {
  return {
    backend: 'secret-service',
    read: async keyId => (state.read ? state.read(keyId) : { state: 'missing' }),
    obtain: async () => state.obtain(),
  };
}

async function signedInWith(dataDirectory: string, secretKeyStore: WrappingKeyStore) {
  const built = build(dataDirectory, { secretKeyStore });
  await built.auth.initialize();
  await built.auth.startSignIn();
  await vi.waitFor(() => expect(built.auth.status().account).not.toBeNull());
  return built;
}

function workingKeyStore(): WrappingKeyStore {
  const keyId = randomUUID();
  const key = randomBytes(32);
  return fakeKeyStore({
    obtain: () => ({ state: 'found', keyId, key: Buffer.from(key) }),
    read: id => (id === keyId ? { state: 'found', key: Buffer.from(key) } : { state: 'missing' }),
  });
}

describe.skipIf(!POSIX)('stored-secret protection', () => {
  it.each([
    ['no OS store', null],
    ['no Secret Service on the bus', fakeKeyStore({ obtain: () => ({ state: 'absent' }) })],
  ])('reads a vault the 0600 code wrote, unchanged, with %s', async (_name, secretKeyStore) => {
    const dataDirectory = await legacyDataDirectory();
    const { auth, device } = build(dataDirectory, { secretKeyStore });
    await auth.initialize();

    expect(auth.status().account).toMatchObject({ userId: 'user-1', environmentUrl: HOSTED });
    expect(device.initiateDeviceFlow).not.toHaveBeenCalled();
    expect(auth.secretProtection().kind).toBe('file-permissions');
    expect(auth.getState().storage).toBe('file-permissions');
    expect(await readFile(join(dataDirectory, VAULT_FILE), 'utf8')).toBe(LEGACY_VAULT);
  });

  it('writes byte-identical 0600 blobs when no OS store is in use', async () => {
    const dataDirectory = await scratchDirectory();
    await signedIn(dataDirectory);
    const vault = JSON.parse(await readFile(join(dataDirectory, VAULT_FILE), 'utf8')) as {
      tokens: Record<string, string>;
    };
    const stored = JSON.parse(Buffer.from(vault.tokens[HOSTED] ?? '', 'base64').toString('utf8')) as {
      refreshToken: string;
    };
    expect(stored.refreshToken).toBe(REFRESH_TOKEN);
  });

  it('seals tokens under the OS key and keeps them across a restart', async () => {
    const dataDirectory = await scratchDirectory();
    const secretKeyStore = workingKeyStore();
    const first = build(dataDirectory, { secretKeyStore });
    await first.auth.initialize();
    await first.auth.startSignIn();
    await vi.waitFor(() => expect(first.auth.status().account).not.toBeNull());
    expect(first.auth.secretProtection()).toEqual({ kind: 'os-key', backend: 'secret-service' });
    expect(first.auth.getState().storage).toBe('available');

    const raw = await readFile(join(dataDirectory, VAULT_FILE), 'utf8');
    expect(raw).not.toContain(REFRESH_TOKEN);
    expect(raw).not.toContain(Buffer.from(REFRESH_TOKEN).toString('base64').slice(0, 8));
    first.auth.dispose();

    const second = build(dataDirectory, { secretKeyStore });
    await second.auth.initialize();
    expect(second.auth.status().account).toMatchObject({ userId: 'user-1' });
    expect(second.device.initiateDeviceFlow).not.toHaveBeenCalled();
  });

  it('re-seals a 0600 vault once the OS key is available', async () => {
    const dataDirectory = await legacyDataDirectory();
    const { auth } = build(dataDirectory, { secretKeyStore: workingKeyStore() });
    await auth.initialize();
    expect(auth.status().account).toMatchObject({ userId: 'user-1' });
    const vault = JSON.parse(await readFile(join(dataDirectory, VAULT_FILE), 'utf8')) as {
      tokens: Record<string, string>;
    };
    expect(
      Buffer.from(vault.tokens[HOSTED] ?? '', 'base64')
        .subarray(0, 7)
        .toString('ascii')
    ).toBe('b4m-hk1');
  });

  it('adopts a store that came up after start-up when sign-in begins, and restores its session', async () => {
    const dataDirectory = await legacyDataDirectory();
    const working = workingKeyStore();
    let up = false;
    const secretKeyStore: WrappingKeyStore = {
      backend: 'secret-service',
      read: (keyId, signal) => working.read(keyId, signal),
      obtain: async signal => (up ? working.obtain(signal) : { state: 'absent' }),
    };
    const { auth, device } = build(dataDirectory, { secretKeyStore });
    await auth.initialize();
    expect(auth.secretProtection().kind).toBe('file-permissions');
    await auth.signOut();
    expect(auth.status().account).toBeNull();

    up = true;
    const started = await auth.startSignIn();
    expect(started.userCode).toBe(deviceFlowResponse.user_code);
    expect(auth.secretProtection()).toEqual({ kind: 'os-key', backend: 'secret-service' });
    expect(auth.getState().storage).toBe('available');
    expect(device.initiateDeviceFlow).toHaveBeenCalledTimes(1);
  });

  it('refuses to sign in while a recorded key is locked, then restores the stored session once unlocked', async () => {
    const dataDirectory = await scratchDirectory();
    const working = workingKeyStore();
    const first = await signedInWith(dataDirectory, working);
    first.auth.dispose();

    let locked = true;
    const secretKeyStore: WrappingKeyStore = {
      backend: 'secret-service',
      read: async (keyId, signal) => (locked ? { state: 'locked' } : working.read(keyId, signal)),
      obtain: async signal => (locked ? { state: 'locked' } : working.obtain(signal)),
    };
    const { auth, device } = build(dataDirectory, { secretKeyStore });
    await auth.initialize();
    expect(auth.status().account).toBeNull();

    await expect(auth.startSignIn()).rejects.toThrow(/Cannot sign in: the Secret Service is locked/);
    expect(device.initiateDeviceFlow).not.toHaveBeenCalled();
    // Nothing memory-only was started, so nothing can diverge from the sealed session on disk.
    expect(auth.getState().status).toBe('signed-out');

    locked = false;
    await expect(auth.startSignIn()).rejects.toThrow(/Already signed in/);
    expect(auth.status().account).toMatchObject({ userId: 'user-1' });
    expect(auth.secretProtection().kind).toBe('os-key');
    expect(device.initiateDeviceFlow).not.toHaveBeenCalled();
  });

  it('replaces a key the store lost when sign-in begins, dropping what it sealed', async () => {
    const dataDirectory = await scratchDirectory();
    const first = await signedInWith(dataDirectory, workingKeyStore());
    first.auth.dispose();

    const replacement = workingKeyStore();
    const { auth, device } = build(dataDirectory, { secretKeyStore: replacement });
    await auth.initialize();
    expect(auth.secretProtection()).toMatchObject({ kind: 'unavailable', reason: 'key-missing' });

    const started = await auth.startSignIn();
    expect(started.credentialsReset).toMatchObject({ kind: 'credentials-reset', reason: 'key-missing' });
    expect(auth.secretProtection().kind).toBe('os-key');
    expect(device.initiateDeviceFlow).toHaveBeenCalledTimes(1);
    const vault = JSON.parse(await readFile(join(dataDirectory, VAULT_FILE), 'utf8')) as { tokens: object };
    expect(vault.tokens).toEqual({});
  });

  describe('with the key record deleted and sealed tokens on disk', () => {
    async function sealedWithoutRecord(working: WrappingKeyStore): Promise<string> {
      const dataDirectory = await scratchDirectory();
      const first = await signedInWith(dataDirectory, working);
      first.auth.dispose();
      await rm(join(dataDirectory, KEY_REFERENCE_FILE));
      return dataDirectory;
    }

    it('keeps the tokens and refuses sign-in while the keyring is locked', async () => {
      const working = workingKeyStore();
      const dataDirectory = await sealedWithoutRecord(working);
      const sealedVault = await readFile(join(dataDirectory, VAULT_FILE), 'utf8');
      const obtain = vi.fn(async (): Promise<KeyObtained> => ({ state: 'locked' }));
      const { auth, device } = build(dataDirectory, {
        secretKeyStore: { backend: 'secret-service', read: async () => ({ state: 'locked' }), obtain },
      });
      await auth.initialize();

      expect(auth.secretProtection()).toMatchObject({ kind: 'unavailable', reason: 'locked' });
      await expect(auth.startSignIn()).rejects.toThrow(/Cannot sign in: the Secret Service is locked/);
      expect(device.initiateDeviceFlow).not.toHaveBeenCalled();
      expect(obtain).not.toHaveBeenCalled();
      expect(await readFile(join(dataDirectory, VAULT_FILE), 'utf8')).toBe(sealedVault);
      await expect(stat(join(dataDirectory, KEY_REFERENCE_FILE))).rejects.toThrow();
    });

    it('rebuilds the record and reads the tokens when the key is still held', async () => {
      const working = workingKeyStore();
      const dataDirectory = await sealedWithoutRecord(working);
      const { auth, device } = build(dataDirectory, { secretKeyStore: working });
      await auth.initialize();

      expect(auth.secretProtection()).toEqual({ kind: 'os-key', backend: 'secret-service' });
      expect(auth.status().account).toMatchObject({ userId: 'user-1' });
      expect(device.initiateDeviceFlow).not.toHaveBeenCalled();
      await expect(stat(join(dataDirectory, KEY_REFERENCE_FILE))).resolves.toBeTruthy();
    });

    it('replaces the key at sign-in only once the store says it is missing, and says so once', async () => {
      const dataDirectory = await sealedWithoutRecord(workingKeyStore());
      const { auth, logger } = build(dataDirectory, { secretKeyStore: workingKeyStore() });
      await auth.initialize();
      expect(auth.secretProtection()).toMatchObject({ kind: 'unavailable', reason: 'key-missing' });

      const started = await auth.startSignIn();
      expect(started.credentialsReset).toMatchObject({ reason: 'key-missing', previousKeyIds: [expect.any(String)] });
      expect(auth.secretProtection().kind).toBe('os-key');
      const resets = logger.warn.mock.calls.filter(([line]) => String(line).includes('were reset'));
      expect(resets).toHaveLength(1);
    });
  });

  it.each([
    ['locked', { state: 'locked' } as const, /locked/],
    ['store-missing', { state: 'absent' } as const, /not running/],
  ])('reports a recorded key whose store is %s as that reason, not as signed out', async (reason, lookup, phrase) => {
    const dataDirectory = await scratchDirectory();
    const secretKeyStore = workingKeyStore();
    const first = build(dataDirectory, { secretKeyStore });
    await first.auth.initialize();
    first.auth.dispose();

    const { auth, logger } = build(dataDirectory, {
      secretKeyStore: fakeKeyStore({ obtain: () => ({ state: 'absent' }), read: () => lookup }),
    });
    await auth.initialize();
    expect(auth.secretProtection()).toMatchObject({ kind: 'unavailable', reason });
    expect(auth.getState().storage).toBe('unavailable');
    expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(phrase));
  });
});
