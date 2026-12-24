import { describe, it, expect, vi } from 'vitest';
import type { DisposableListSource, IAdminSettingsRepository, SignupProtection } from '@bike4mind/common';
import {
  createSignupEmailGate,
  findEmailsRefusedByDomainHold,
  isAdminBlockedEmailDomain,
  isDisposableEmail,
  isPrivacyRelayDomain,
  REJECT_TIER_SOURCES,
  shouldBlockDisposableEmail,
} from './disposableEmail';
import { Logger } from '@bike4mind/observability';

const adminSettingsWith = (settings: Record<string, unknown>) => {
  const findBySettingName = vi.fn(async (name: string) =>
    name in settings ? { settingName: name, settingValue: settings[name] } : null
  );
  // Only findBySettingName is read by the gate.
  return { adminSettings: { findBySettingName } as unknown as IAdminSettingsRepository, findBySettingName };
};

describe('shouldBlockDisposableEmail', () => {
  it('blocks a disposable email when the setting is unset (default ON)', async () => {
    const { adminSettings } = adminSettingsWith({});
    expect(await shouldBlockDisposableEmail('x@mailinator.com', { adminSettings })).toBe(true);
  });

  it('allows a disposable email when blockDisposableEmails is switched OFF', async () => {
    const { adminSettings } = adminSettingsWith({ blockDisposableEmails: 'false' });
    expect(await shouldBlockDisposableEmail('x@mailinator.com', { adminSettings })).toBe(false);
  });

  it('never blocks, or reads the disposable toggle for, an email on no list', async () => {
    const { adminSettings, findBySettingName } = adminSettingsWith({ blockDisposableEmails: true });
    expect(await shouldBlockDisposableEmail('x@gmail.com', { adminSettings })).toBe(false);
    expect(findBySettingName).not.toHaveBeenCalledWith('blockDisposableEmails');
  });

  it('blocks a subdomain of an admin-blocked domain', async () => {
    const { adminSettings } = adminSettingsWith({ blockedEmailDomains: JSON.stringify(['kashre.com']) });
    expect(await shouldBlockDisposableEmail('x@np.kashre.com', { adminSettings })).toBe(true);
  });

  it('blocks a domain on both lists when blockDisposableEmails is OFF', async () => {
    const { adminSettings } = adminSettingsWith({
      blockDisposableEmails: false,
      blockedEmailDomains: ['mailinator.com'],
    });
    expect(await shouldBlockDisposableEmail('x@mailinator.com', { adminSettings })).toBe(true);
  });

  it('blocks an admin-blocked domain even when blockDisposableEmails is OFF', async () => {
    const { adminSettings } = adminSettingsWith({ blockDisposableEmails: false, blockedEmailDomains: ['kashre.com'] });
    expect(await shouldBlockDisposableEmail('x@kashre.com', { adminSettings })).toBe(true);
  });
});

describe('isAdminBlockedEmailDomain', () => {
  it('is false when the setting is unset', async () => {
    const { adminSettings } = adminSettingsWith({});
    expect(await isAdminBlockedEmailDomain('x@kashre.com', { adminSettings })).toBe(false);
  });

  it('matches entries case-insensitively and ignores invalid stored entries', async () => {
    const { adminSettings } = adminSettingsWith({ blockedEmailDomains: ['not a domain', ' KASHRE.com '] });
    expect(await isAdminBlockedEmailDomain('X@NP.Kashre.COM', { adminSettings })).toBe(true);
  });

  it('does not match a domain that only ends with the same letters', async () => {
    const { adminSettings } = adminSettingsWith({ blockedEmailDomains: ['kashre.com'] });
    expect(await isAdminBlockedEmailDomain('x@notkashre.com', { adminSettings })).toBe(false);
  });

  it('is false for a stored value that is not a list', async () => {
    const { adminSettings } = adminSettingsWith({ blockedEmailDomains: 'kashre.com' });
    expect(await isAdminBlockedEmailDomain('x@kashre.com', { adminSettings })).toBe(false);
  });
});

describe('createSignupEmailGate', () => {
  const gateWith = async (settings: Record<string, unknown>) => {
    const findBySettingNames = vi.fn(async (names: string[]) =>
      names.filter(name => name in settings).map(name => ({ settingName: name, settingValue: settings[name] }))
    );
    const gate = await createSignupEmailGate({ findBySettingNames } as unknown as IAdminSettingsRepository);
    return { gate, findBySettingNames };
  };

  it('reads the settings once and checks many emails without further reads', async () => {
    const { gate, findBySettingNames } = await gateWith({ blockedEmailDomains: ['kashre.com'] });
    expect(gate('x@np.kashre.com')).toBe(true);
    expect(gate('x@mailinator.com')).toBe(true);
    expect(gate('x@gmail.com')).toBe(false);
    expect(findBySettingNames).toHaveBeenCalledTimes(1);
  });

  it('allows a disposable email but still blocks the admin list when blockDisposableEmails is OFF', async () => {
    const { gate } = await gateWith({ blockDisposableEmails: 'false', blockedEmailDomains: ['kashre.com'] });
    expect(gate('x@mailinator.com')).toBe(false);
    expect(gate('x@kashre.com')).toBe(true);
  });
});

describe('isDisposableEmail', () => {
  it('flags a known disposable provider', () => {
    expect(isDisposableEmail('x@mailinator.com')).toBe(true);
  });

  it('flags subdomains of a disposable provider (parent-domain match)', () => {
    expect(isDisposableEmail('x@anything.mailinator.com')).toBe(true);
  });

  it('strips a trailing FQDN dot before matching', () => {
    expect(isDisposableEmail('x@mailinator.com.')).toBe(true);
  });

  it('allows a normal provider', () => {
    expect(isDisposableEmail('x@gmail.com')).toBe(false);
  });

  it('returns false when there is no @', () => {
    expect(isDisposableEmail('notanemail')).toBe(false);
  });

  it('matches the domain after the last @ when the local part contains one', () => {
    expect(isDisposableEmail('a@b@mailinator.com')).toBe(true);
  });

  it('trims surrounding whitespace on the domain before matching', () => {
    expect(isDisposableEmail('x@  mailinator.com  ')).toBe(true);
  });

  it('returns false for an empty domain', () => {
    expect(isDisposableEmail('user@')).toBe(false);
  });

  it('is case-insensitive on the domain', () => {
    expect(isDisposableEmail('x@MAILINATOR.COM')).toBe(true);
  });
});

describe('shouldBlockDisposableEmail with refreshed lists', () => {
  const protectionWith = (sources: Record<string, DisposableListSource[]>) =>
    ({
      repository: {
        disposableSources: vi.fn(async (domains: string[]) => domains.flatMap(domain => sources[domain] ?? [])),
        isOrganizationDomain: vi.fn(async (email: string) => email.endsWith('@customer-org.test')),
      },
    }) as unknown as SignupProtection;

  it('rejects a reject-tier domain, including a rotated subdomain under it', async () => {
    const { adminSettings } = adminSettingsWith({});
    const signupProtection = protectionWith({ 'example-burner.test': ['aggregate', 'fakefilter'] });
    expect(await shouldBlockDisposableEmail('x@q9.example-burner.test', { adminSettings, signupProtection })).toBe(
      true
    );
  });

  it('leaves an aggregate-only domain to the hold layer', async () => {
    const { adminSettings } = adminSettingsWith({});
    const signupProtection = protectionWith({ 'aggregate-only.test': ['aggregate'] });
    expect(await shouldBlockDisposableEmail('x@aggregate-only.test', { adminSettings, signupProtection })).toBe(false);
  });

  it('honours the blockDisposableEmails toggle for refreshed lists', async () => {
    const { adminSettings } = adminSettingsWith({ blockDisposableEmails: 'false' });
    const signupProtection = protectionWith({ 'curated-burner.test': ['curated'] });
    expect(await shouldBlockDisposableEmail('x@curated-burner.test', { adminSettings, signupProtection })).toBe(false);
  });

  it('never rejects an organization or internal staff domain on a refreshed-list hit', async () => {
    vi.stubEnv('NEXT_PUBLIC_INTERNAL_STAFF_DOMAINS', 'staff-co.test');
    const { adminSettings } = adminSettingsWith({});
    const signupProtection = protectionWith({ 'customer-org.test': ['fakefilter'], 'staff-co.test': ['curated'] });
    expect(await shouldBlockDisposableEmail('x@customer-org.test', { adminSettings, signupProtection })).toBe(false);
    expect(await shouldBlockDisposableEmail('x@staff-co.test', { adminSettings, signupProtection })).toBe(false);
    vi.unstubAllEnvs();
  });

  it('skips the list read when blockDisposableEmails is OFF, so a DB error cannot block', async () => {
    const { adminSettings } = adminSettingsWith({ blockDisposableEmails: 'false' });
    const signupProtection = {
      repository: { disposableSources: vi.fn().mockRejectedValue(new Error('db down')) },
    } as unknown as SignupProtection;
    expect(await shouldBlockDisposableEmail('x@unknown.test', { adminSettings, signupProtection })).toBe(false);
  });

  it('fails closed when the list read throws', async () => {
    const { adminSettings } = adminSettingsWith({});
    const signupProtection = {
      repository: { disposableSources: vi.fn().mockRejectedValue(new Error('db down')) },
    } as unknown as SignupProtection;
    await expect(shouldBlockDisposableEmail('x@unknown.test', { adminSettings, signupProtection })).rejects.toThrow();
  });

  it('rejects on a tompec-only hit', async () => {
    expect(REJECT_TIER_SOURCES.has('tompec')).toBe(true);
    const { adminSettings } = adminSettingsWith({});
    const signupProtection = protectionWith({ 'tompec-burner.test': ['tompec'] });
    expect(await shouldBlockDisposableEmail('x@tompec-burner.test', { adminSettings, signupProtection })).toBe(true);
  });

  it('records the reject-tier sources of every refusal, and a failing recorder does not unblock', async () => {
    const log = vi.spyOn(Logger, 'info').mockImplementation(() => {});
    const { adminSettings } = adminSettingsWith({});
    const recordDisposableRefusal = vi.fn().mockRejectedValue(new Error('cloudwatch down'));
    const signupProtection = {
      ...protectionWith({ 'multi-burner.test': ['aggregate', 'curated', 'tompec'] }),
      recordDisposableRefusal,
    } as SignupProtection;
    vi.spyOn(Logger, 'warn').mockImplementation(() => {});
    expect(await shouldBlockDisposableEmail('x@multi-burner.test', { adminSettings, signupProtection })).toBe(true);
    const refusal = { domain: 'multi-burner.test', sources: ['curated', 'tompec'] };
    expect(recordDisposableRefusal).toHaveBeenCalledExactlyOnceWith(refusal);
    expect(log).toHaveBeenCalledWith('disposable-email-refused', { event: 'disposable-email-refused', ...refusal });
    vi.restoreAllMocks();
  });

  it('attributes static-list and admin-list refusals, and records nothing when allowed', async () => {
    vi.spyOn(Logger, 'info').mockImplementation(() => {});
    const recordDisposableRefusal = vi.fn();
    const signupProtection = { ...protectionWith({}), recordDisposableRefusal } as SignupProtection;
    const { adminSettings } = adminSettingsWith({ blockedEmailDomains: ['admin-blocked.test'] });
    await shouldBlockDisposableEmail('x@mailinator.com', { adminSettings, signupProtection });
    await shouldBlockDisposableEmail('x@admin-blocked.test', { adminSettings, signupProtection });
    await shouldBlockDisposableEmail('x@ordinary.test', { adminSettings, signupProtection });
    expect(recordDisposableRefusal.mock.calls.map(([refusal]) => refusal)).toEqual([
      { domain: 'mailinator.com', sources: ['static'] },
      { domain: 'admin-blocked.test', sources: ['admin'] },
    ]);
    vi.restoreAllMocks();
  });
});

describe('shouldBlockDisposableEmail with signup domain holds', () => {
  const refusing = (...domains: string[]) => {
    const findDomainsRefusingSignups = vi.fn(
      async (asked: string[]) => new Set(asked.filter(domain => domains.includes(domain)))
    );
    const signupProtection = {
      repository: { isOrganizationDomain: vi.fn(async (email: string) => email.endsWith('@customer-org.test')) },
      findDomainsRefusingSignups,
    } as unknown as SignupProtection;
    return { signupProtection, findDomainsRefusingSignups };
  };
  const { adminSettings } = adminSettingsWith({});

  it('refuses the held domain and its subdomains, and logs the domain with its source', async () => {
    const log = vi.spyOn(Logger, 'info').mockImplementation(() => {});
    const { signupProtection } = refusing('held-co.test');
    expect(await shouldBlockDisposableEmail('x@held-co.test', { adminSettings, signupProtection })).toBe(true);
    expect(await shouldBlockDisposableEmail('X@q9.Held-Co.test', { adminSettings, signupProtection })).toBe(true);
    expect(log).toHaveBeenCalledWith('disposable-email-refused', {
      event: 'disposable-email-refused',
      domain: 'held-co.test',
      sources: ['domain-hold'],
    });
    log.mockRestore();
  });

  it('refuses with blockDisposableEmails OFF, since a hold is not a disposable-list hit', async () => {
    const { adminSettings: toggledOff } = adminSettingsWith({ blockDisposableEmails: 'false' });
    const { signupProtection } = refusing('held-co.test');
    expect(await shouldBlockDisposableEmail('x@held-co.test', { adminSettings: toggledOff, signupProtection })).toBe(
      true
    );
  });

  it('allows a domain with no refusing hold, and refuses again only while the hold does', async () => {
    const { signupProtection, findDomainsRefusingSignups } = refusing('held-co.test');
    expect(await shouldBlockDisposableEmail('x@ordinary.test', { adminSettings, signupProtection })).toBe(false);
    findDomainsRefusingSignups.mockResolvedValue(new Set());
    expect(await shouldBlockDisposableEmail('x@held-co.test', { adminSettings, signupProtection })).toBe(false);
  });

  it('never refuses a public provider, privacy relay, organization or internal staff domain', async () => {
    vi.stubEnv('NEXT_PUBLIC_INTERNAL_STAFF_DOMAINS', 'staff-co.test');
    const { signupProtection } = refusing(
      'gmail.com',
      'outlook.com',
      '33mail.com',
      'customer-org.test',
      'staff-co.test'
    );
    for (const domain of ['gmail.com', 'outlook.com', '33mail.com', 'customer-org.test', 'staff-co.test']) {
      expect(await shouldBlockDisposableEmail(`x@${domain}`, { adminSettings, signupProtection })).toBe(false);
    }
    vi.unstubAllEnvs();
  });

  it('fails closed when the hold read throws', async () => {
    const { signupProtection, findDomainsRefusingSignups } = refusing();
    findDomainsRefusingSignups.mockRejectedValue(new Error('db down'));
    await expect(shouldBlockDisposableEmail('x@ordinary.test', { adminSettings, signupProtection })).rejects.toThrow(
      'db down'
    );
  });

  it('answers a batch with one read, returning the addresses as given', async () => {
    const { signupProtection, findDomainsRefusingSignups } = refusing('held-co.test');
    const emails = ['a@held-co.test', 'b@sub.held-co.test', 'c@ordinary.test', 'not-an-email'];
    expect(await findEmailsRefusedByDomainHold(emails, signupProtection)).toEqual(
      new Set(['a@held-co.test', 'b@sub.held-co.test'])
    );
    expect(findDomainsRefusingSignups).toHaveBeenCalledExactlyOnceWith(['held-co.test', 'ordinary.test']);
    expect(await findEmailsRefusedByDomainHold(emails, undefined)).toEqual(new Set());
  });
});

describe('privacy relays', () => {
  it('never treats a privacy alias forwarder as disposable, including its per-user subdomains', async () => {
    expect(isDisposableEmail('x@33mail.com')).toBe(false);
    expect(isDisposableEmail('x@someone.33mail.com')).toBe(false);
    expect(isPrivacyRelayDomain('someone.33mail.com')).toBe(true);
    const { adminSettings } = adminSettingsWith({});
    expect(await shouldBlockDisposableEmail('x@33mail.com', { adminSettings })).toBe(false);
  });
});
