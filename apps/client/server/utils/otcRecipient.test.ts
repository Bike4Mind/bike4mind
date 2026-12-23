import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  shouldBlock: vi.fn(),
  acceptsMail: vi.fn(),
  cache: new Map<string, unknown>(),
}));
vi.mock('@bike4mind/services', () => ({
  userService: { shouldBlockDisposableEmail: mocks.shouldBlock, domainAcceptsMail: mocks.acceptsMail },
}));
vi.mock('@bike4mind/database', () => ({
  adminSettingsRepository: { findBySettingName: async () => null },
  cacheRepository: {
    findByKey: async (key: string) => (mocks.cache.has(key) ? { result: mocks.cache.get(key) } : null),
    createOrUpdate: async ({ key, result }: { key: string; result: unknown }) => mocks.cache.set(key, result),
  },
}));
vi.mock('@bike4mind/server-utils/auth/signupProtection', () => ({
  signupProtection: {
    repository: { isOrganizationDomain: async () => false },
    findDomainsRefusingSignups: async (domains: string[]) =>
      new Set(domains.filter(domain => domain === 'held.example')),
  },
}));

import { Logger } from '@bike4mind/observability';
import { otcRecipientRefusal } from './otcRecipient';

const logger = { warn: vi.fn() } as never;

describe('otcRecipientRefusal', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.cache.clear();
    mocks.shouldBlock.mockResolvedValue(false);
    mocks.acceptsMail.mockResolvedValue(true);
    vi.stubEnv('B4M_SELF_HOST', '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('refuses a blocked or disposable domain before any DNS lookup', async () => {
    mocks.shouldBlock.mockResolvedValue(true);
    expect(await otcRecipientRefusal('a@burner.example', logger)).toBe('blocked-domain');
    expect(mocks.acceptsMail).not.toHaveBeenCalled();
  });

  it('refuses a domain whose hold refuses signups, through the shared check', async () => {
    const { userService } = await vi.importActual<typeof import('@bike4mind/services')>('@bike4mind/services');
    mocks.shouldBlock.mockImplementation(userService.shouldBlockDisposableEmail);
    vi.spyOn(Logger, 'info').mockImplementation(() => {});
    expect(await otcRecipientRefusal('a@sub.held.example', logger)).toBe('blocked-domain');
    expect(await otcRecipientRefusal('a@ordinary.example', logger)).toBeUndefined();
  });

  it('refuses a domain that cannot receive mail, and caches the answer', async () => {
    mocks.acceptsMail.mockResolvedValue(false);
    expect(await otcRecipientRefusal('a@nowhere.example', logger)).toBe('no-mail-host');
    expect(await otcRecipientRefusal('b@nowhere.example', logger)).toBe('no-mail-host');
    expect(mocks.acceptsMail).toHaveBeenCalledExactlyOnceWith('nowhere.example', { timeoutMs: 2000 });
  });

  it('mails a domain with no mail host on self-host, without a DNS lookup', async () => {
    vi.stubEnv('B4M_SELF_HOST', 'true');
    mocks.acceptsMail.mockResolvedValue(false);
    expect(await otcRecipientRefusal('admin@nowhere.example', logger)).toBeUndefined();
    expect(mocks.acceptsMail).not.toHaveBeenCalled();
    expect(mocks.cache.size).toBe(0);
  });

  it('still refuses a blocked domain on self-host', async () => {
    vi.stubEnv('B4M_SELF_HOST', 'true');
    mocks.shouldBlock.mockResolvedValue(true);
    expect(await otcRecipientRefusal('a@burner.example', logger)).toBe('blocked-domain');
  });

  it('delivers when DNS is undecided, without caching', async () => {
    mocks.acceptsMail.mockResolvedValue(undefined);
    expect(await otcRecipientRefusal('a@flaky.example', logger)).toBeUndefined();
    expect(await otcRecipientRefusal('a@flaky.example', logger)).toBeUndefined();
    expect(mocks.acceptsMail).toHaveBeenCalledTimes(2);
  });

  it('skips the DNS lookup for personal mail providers', async () => {
    expect(await otcRecipientRefusal('a@gmail.com', logger)).toBeUndefined();
    expect(mocks.acceptsMail).not.toHaveBeenCalled();
  });

  it('fails open when a check throws', async () => {
    mocks.shouldBlock.mockRejectedValue(new Error('settings unavailable'));
    expect(await otcRecipientRefusal('a@example.org', logger)).toBeUndefined();
  });
});
