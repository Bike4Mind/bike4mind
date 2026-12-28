import { describe, expect, it, vi } from 'vitest';
import type { CookieImportState } from '@shared/browserCookies';
import { BobCookies, type BobCookieJar } from './BobCookies';

const SECRET = 'session-secret-value';
const COOKIE_NAME = 'sid_cookie_name';

const state = (extra: Record<string, unknown> = {}): CookieImportState =>
  ({
    supported: true,
    unsupported: '',
    sites: [{ host: 'acme.io', cookies: 2, profile: 'Default', value: SECRET, name: COOKIE_NAME }],
    ...extra,
  }) as unknown as CookieImportState;

function jarWith(overrides: Partial<Record<keyof BobCookieJar, unknown>> = {}) {
  const defaults = {
    state: vi.fn(async () => state()),
    profiles: vi.fn(async () => ({
      ok: true,
      profiles: [{ dir: 'Default', name: 'Me', primary: true, cookiePath: '/secret/path' }],
    })),
    hosts: vi.fn(async () => ({ ok: true, hosts: [{ host: 'acme.io', cookies: 2, value: SECRET }] })),
    importSites: vi.fn(async () => ({
      ok: true,
      state: state(),
      imported: [{ host: 'acme.io', cookies: 2, name: COOKIE_NAME }],
      skipped: [{ reason: 'expired', cookies: 1, value: SECRET }],
    })),
    forget: vi.fn(async () => state({ sites: [] })),
    clear: vi.fn(async () => state({ sites: [] })),
    usesImportedCookies: vi.fn((_url: string) => true),
  };
  const jar = { ...defaults, ...overrides } as typeof defaults;
  return { jar, cookies: new BobCookies(jar as unknown as BobCookieJar) };
}

const leaks = (result: unknown) => {
  const text = JSON.stringify(result);
  return text.includes(SECRET) || text.includes(COOKIE_NAME) || text.includes('/secret/path');
};

describe('BobCookies', () => {
  it('answers every call with counts and hosts only', async () => {
    const { cookies } = jarWith();
    const results = [
      await cookies.state(),
      await cookies.profiles(),
      await cookies.hosts({ profileDir: 'Default' }),
      await cookies.importSites({ profileDir: 'Default', hosts: ['acme.io'] }),
      await cookies.forget({ host: 'acme.io' }),
      await cookies.clear(),
      cookies.usesImportedCookies({ url: 'acme.io' }),
    ];
    for (const result of results) {
      expect(result.ok).toBe(true);
      expect(leaks(result)).toBe(false);
    }
    expect(results[3]).toEqual({
      ok: true,
      state: { supported: true, unsupported: '', sites: [{ host: 'acme.io', cookies: 2, profile: 'Default' }] },
      imported: [{ host: 'acme.io', cookies: 2 }],
      skipped: [{ reason: 'expired', cookies: 1 }],
    });
  });

  it('refuses payloads that do not parse without touching the jar', async () => {
    const { jar, cookies } = jarWith();
    expect(await cookies.hosts({ profileDir: 7 })).toMatchObject({ ok: false, kind: 'failed' });
    expect(await cookies.hosts({ profileDir: 'Default', extra: true })).toMatchObject({ ok: false });
    expect(await cookies.importSites({ profileDir: 'Default', hosts: [] })).toMatchObject({ ok: false });
    expect(await cookies.importSites(null)).toMatchObject({ ok: false });
    expect(await cookies.forget({ host: '' })).toMatchObject({ ok: false });
    expect(cookies.usesImportedCookies({ url: 'x'.repeat(3000) })).toMatchObject({ ok: false });
    expect(jar.hosts).not.toHaveBeenCalled();
    expect(jar.importSites).not.toHaveBeenCalled();
    expect(jar.forget).not.toHaveBeenCalled();
    expect(jar.usesImportedCookies).not.toHaveBeenCalled();
  });

  it('passes the importer messages through, and marks another platform unavailable', async () => {
    const { cookies } = jarWith({
      profiles: vi.fn(async () => ({ ok: false, failure: 'unsupported-platform', message: 'Only on macOS.' })),
      importSites: vi.fn(async () => ({ ok: false, failure: 'keychain-denied', message: 'Keychain said no.' })),
    });
    expect(await cookies.profiles()).toEqual({ ok: false, kind: 'unavailable', error: 'Only on macOS.' });
    expect(await cookies.importSites({ profileDir: 'Default', hosts: ['acme.io'] })).toEqual({
      ok: false,
      kind: 'failed',
      error: 'Keychain said no.',
    });
  });

  it('turns a throw into a failure that says nothing of the cookie', async () => {
    const boom = vi.fn(async () => {
      throw new Error(`could not set ${COOKIE_NAME}=${SECRET}`);
    });
    const { cookies } = jarWith({ importSites: boom, forget: boom, clear: boom, state: boom, hosts: boom });
    const results = [
      await cookies.state(),
      await cookies.hosts({ profileDir: 'Default' }),
      await cookies.importSites({ profileDir: 'Default', hosts: ['acme.io'] }),
      await cookies.forget({ host: 'acme.io' }),
      await cookies.clear(),
    ];
    for (const result of results) {
      expect(result.ok).toBe(false);
      expect(leaks(result)).toBe(false);
    }
  });

  it('reads a bare host as https when asking whether a url is signed in', () => {
    const { jar, cookies } = jarWith();
    cookies.usesImportedCookies({ url: 'acme.io/pricing' });
    cookies.usesImportedCookies({ url: 'http://acme.io' });
    expect(jar.usesImportedCookies.mock.calls).toEqual([['https://acme.io/pricing'], ['http://acme.io']]);
  });

  it('waits for an import before clearing a retired session', async () => {
    const imported = Promise.withResolvers<{ ok: false; failure: string; message: string }>();
    const { jar, cookies } = jarWith({ importSites: () => imported.promise });
    const pending = cookies.importSites({ profileDir: 'Default', hosts: ['acme.io'] });
    const retired = cookies.retire();
    expect(cookies.usesImportedCookies({ url: 'acme.io' })).toEqual({ ok: true, signedIn: false });
    expect(jar.clear).not.toHaveBeenCalled();
    imported.resolve({ ok: false, failure: 'nothing-imported', message: 'No cookies imported.' });
    await Promise.all([pending, retired]);
    expect(jar.clear).toHaveBeenCalledOnce();
  });
});
