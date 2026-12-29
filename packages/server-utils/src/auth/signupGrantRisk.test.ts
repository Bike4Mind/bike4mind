import type { INetworkMeta, IUserDocument } from '@bike4mind/common';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  network: vi.fn(),
  exists: vi.fn(),
  sources: vi.fn(),
  blocked: vi.fn(),
  disposable: vi.fn(),
  torExit: vi.fn(),
  patternSignups: vi.fn(),
}));
vi.mock('../security/torExit', () => ({ isTorExit: mocks.torExit }));
vi.mock('../security/usernamePatternSignups', () => ({ countUsernamePatternSignups: mocks.patternSignups }));
vi.mock('./signupNetworkSignals', () => ({ createSignupRiskCollector: () => mocks.network }));
vi.mock('@bike4mind/database', () => ({
  adminSettingsRepository: {},
  disposableDomainRepository: { disposableSources: mocks.sources },
  User: { exists: (filter: unknown) => ({ maxTimeMS: () => mocks.exists(filter) }) },
}));
vi.mock('@bike4mind/services', () => ({
  userService: { isDisposableEmail: mocks.disposable, isAdminBlockedEmailDomain: mocks.blocked },
}));
import { createSignupGrantRiskCollector } from './signupGrantRisk';

const user = (email: string | null, challengeVerified?: true | null) =>
  ({ id: 'user-1', email, signupMeta: { challengeVerified } }) as unknown as IUserDocument;

beforeEach(() => {
  vi.resetAllMocks();
  mocks.network.mockResolvedValue({});
  mocks.exists.mockResolvedValue(null);
  mocks.sources.mockResolvedValue([]);
  mocks.blocked.mockResolvedValue(false);
  mocks.disposable.mockReturnValue(false);
  mocks.torExit.mockResolvedValue(false);
  mocks.patternSignups.mockResolvedValue(0);
});

describe('grant risk observations', () => {
  it('collects independent email facts even without network metadata', async () => {
    expect(await createSignupGrantRiskCollector()(user('A.li.ce+tag@gmail.com'))).toEqual({
      canonicalEmailCollision: false,
      plusAddressTag: true,
      randomPlusAddressTag: false,
      disposableDomain: false,
      blockedDomain: false,
      challengeVerified: null,
      torExit: null,
      usernamePatternSignups: 0,
    });
    expect(mocks.exists).toHaveBeenCalledWith({ freeCreditClaimEmail: 'alice@gmail.com', _id: { $ne: 'user-1' } });
  });

  it('includes prior entitlement collisions, refreshed domains, and persisted challenge proof', async () => {
    mocks.network.mockResolvedValue({ datacenter: true, ipSignups: 4 });
    mocks.exists.mockResolvedValue({ _id: 'other-user' });
    mocks.sources.mockResolvedValue(['aggregate']);
    mocks.blocked.mockResolvedValue(true);
    expect(await createSignupGrantRiskCollector()(user('person@sub.example.test', true))).toMatchObject({
      datacenter: true,
      ipSignups: 4,
      canonicalEmailCollision: true,
      disposableDomain: true,
      blockedDomain: true,
      challengeVerified: true,
    });
    expect(mocks.sources).toHaveBeenCalledWith(['sub.example.test', 'example.test']);
  });

  it('observes a generated plus tag on a personal mailbox without blocking it', async () => {
    expect(await createSignupGrantRiskCollector()(user('someone+lxuby5k7np@hotmail.com'))).toMatchObject({
      plusAddressTag: true,
      randomPlusAddressTag: true,
      canonicalEmailCollision: false,
    });
    expect(await createSignupGrantRiskCollector()(user('person@sub.example.test'))).toMatchObject({
      plusAddressTag: false,
      randomPlusAddressTag: false,
    });
  });

  it('also recognizes the bundled disposable list', async () => {
    mocks.disposable.mockReturnValue(true);
    expect(await createSignupGrantRiskCollector()(user('person@example.test'))).toMatchObject({
      disposableDomain: true,
    });
  });

  it('keeps missing email observations unknown', async () => {
    expect(await createSignupGrantRiskCollector()(user(null))).toEqual({
      challengeVerified: null,
      torExit: null,
      usernamePatternSignups: 0,
    });
    expect(mocks.exists).not.toHaveBeenCalled();
  });

  it('propagates failed observation reads so a transient outage remains retryable', async () => {
    mocks.sources.mockRejectedValue(new Error('lookup unavailable'));
    await expect(createSignupGrantRiskCollector()(user('person@example.test'))).rejects.toThrow('lookup unavailable');
  });

  describe('exit list and username pattern', () => {
    const network = { ip: '192.0.2.1' } as INetworkMeta;
    const account = (signupMeta: object | null) =>
      ({
        id: 'user-1',
        username: 'drift719345',
        email: 'person@example.test',
        createdAt: new Date('2026-06-08T00:00:00Z'),
        signupMeta,
      }) as unknown as IUserDocument;

    it('checks the live signup IP, and reports unknown as null', async () => {
      mocks.torExit.mockResolvedValueOnce(true);
      expect(await createSignupGrantRiskCollector(network)(account(null))).toMatchObject({ torExit: true });
      expect(mocks.torExit).toHaveBeenCalledWith('192.0.2.1');
      mocks.torExit.mockResolvedValueOnce(null);
      expect(await createSignupGrantRiskCollector(network)(account(null))).toMatchObject({ torExit: null });
    });

    it('prefers what was recorded at signup over asking again', async () => {
      expect(await createSignupGrantRiskCollector(network)(account({ isTorExit: true }))).toMatchObject({
        torExit: true,
      });
      expect(mocks.torExit).not.toHaveBeenCalled();
    });

    it('reads the recorded answer when there is no live request', async () => {
      const collect = createSignupGrantRiskCollector();
      expect(await collect(account({ isTorExit: false }))).toMatchObject({ torExit: false });
      expect(await collect(account({ ip: '192.0.2.1' }))).toMatchObject({ torExit: null });
      expect(mocks.torExit).not.toHaveBeenCalled();
    });

    it('anchors the username count at account creation', async () => {
      mocks.patternSignups.mockResolvedValue(5);
      expect(await createSignupGrantRiskCollector()(account(null))).toMatchObject({ usernamePatternSignups: 5 });
      expect(mocks.patternSignups).toHaveBeenCalledWith({
        userId: 'user-1',
        username: 'drift719345',
        createdAt: new Date('2026-06-08T00:00:00Z'),
      });
    });
  });
});
