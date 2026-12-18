import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const configValues = vi.hoisted((): Record<string, string | undefined> => ({ MAIL_FROM: 'noreply@example.com' }));
vi.mock('../config', () => ({ Config: configValues }));

const findSetting = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/database', () => ({ adminSettingsRepository: { findOne: findSetting } }));

vi.mock('@bike4mind/observability', () => ({ Logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));

import { Logger } from '@bike4mind/observability';
import {
  campaignSenderProblem,
  campaignSenderSaveProblem,
  enforceSendingDomain,
  formatMailbox,
  loadMailConfigStatus,
  mailSenderSettingProblem,
  parseMailSender,
  resolveCampaignSender,
  resolveMailSender,
} from './sender';

const storeSetting = (settingValue: unknown) =>
  findSetting.mockResolvedValue({ settingName: 'mailFrom', settingValue });

describe('parseMailSender', () => {
  it.each([
    ['noreply@example.com', 'noreply@example.com'],
    ['Ops Team <ops@example.com>', 'ops@example.com'],
    ['"Ops, Team" <ops@example.com>', 'ops@example.com'],
  ])('reads %j as one sender', (value, address) => {
    expect(parseMailSender(value)).toBe(address);
  });

  it.each([
    ['two addresses', 'a@example.com, b@example.com'],
    ['a group', 'Team: a@example.com;'],
    ['no address', 'Ops Team'],
    ['no domain', 'noreply@'],
    ['no local part', '@example.com'],
    ['an address in the name', '<a@example.com> <b@example.com>'],
    ['a line break', 'noreply@example.com\r\nBcc: x@example.com'],
    ['too long', `${'a'.repeat(320)}@example.com`],
  ])('rejects %s', (_label, value) => {
    expect(parseMailSender(value)).toBeUndefined();
  });
});

describe('mailSenderSettingProblem', () => {
  const ses = { transport: 'ses' as const, secretFrom: 'Example <noreply@example.com>' };

  it.each(['', '   '])('accepts the blank value %j, which clears the setting', value => {
    expect(mailSenderSettingProblem(value, ses)).toBeUndefined();
  });

  it('accepts a sender on the MAIL_FROM domain on SES, in any case', () => {
    expect(mailSenderSettingProblem('Support <support@Example.com>', ses)).toBeUndefined();
  });

  it('rejects a line break', () => {
    expect(mailSenderSettingProblem('a@example.com\nBcc: b@example.com', ses)).toBe('The sender must be on one line.');
  });

  it('rejects an overlong value', () => {
    expect(mailSenderSettingProblem(`${'a'.repeat(320)}@example.com`, ses)).toContain('at most 320 characters');
  });

  it.each(['a@example.com, b@example.com', 'Ops Team', 'Team: a@example.com;'])(
    'rejects %j as not one sender',
    value => {
      expect(mailSenderSettingProblem(value, ses)).toContain('Enter one sender');
    }
  );

  it.each(['noreply@other.com', 'noreply@mail.example.com'])(
    'rejects %j on SES because it is off the MAIL_FROM domain',
    value => {
      expect(mailSenderSettingProblem(value, ses)).toContain('domain of the MAIL_FROM secret (example.com)');
    }
  );

  it('allows any domain on SMTP', () => {
    expect(mailSenderSettingProblem('noreply@other.com', { ...ses, transport: 'smtp' })).toBeUndefined();
  });

  it.each([undefined, '', 'not-configured'])('allows any domain on SES while the secret is %j', secretFrom => {
    expect(mailSenderSettingProblem('noreply@other.com', { transport: 'ses', secretFrom })).toBeUndefined();
  });
});

describe('resolveMailSender', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    configValues.MAIL_FROM = 'noreply@example.com';
    findSetting.mockResolvedValue(null);
  });

  it('uses the setting when it holds a valid sender', async () => {
    storeSetting(' Ops Team <ops@example.com> ');
    await expect(resolveMailSender()).resolves.toEqual({ from: 'Ops Team <ops@example.com>', source: 'setting' });
    expect(findSetting).toHaveBeenCalledWith({ settingName: 'mailFrom' });
  });

  it.each([
    ['no row', null],
    ['an empty value', { settingName: 'mailFrom', settingValue: '' }],
    ['a blank value', { settingName: 'mailFrom', settingValue: '  ' }],
  ])('uses the secret when the setting has %s, without a warning', async (_label, row) => {
    findSetting.mockResolvedValue(row);
    await expect(resolveMailSender()).resolves.toEqual({ from: 'noreply@example.com', source: 'secret' });
    expect(Logger.warn).not.toHaveBeenCalled();
  });

  it.each(['two@example.com, senders@example.com', 'ops@example.com\r\nBcc: x@example.com'])(
    'falls back to the secret on the invalid stored value %j and keeps it out of the warning',
    async value => {
      storeSetting(value);
      await expect(resolveMailSender()).resolves.toEqual({ from: 'noreply@example.com', source: 'secret' });
      expect(Logger.warn).toHaveBeenCalledOnce();
      expect(JSON.stringify(vi.mocked(Logger.warn).mock.calls)).not.toContain('@');
    }
  );

  it('falls back to the secret when the setting cannot be read', async () => {
    findSetting.mockRejectedValue(new Error('db down'));
    await expect(resolveMailSender()).resolves.toEqual({ from: 'noreply@example.com', source: 'secret' });
    expect(Logger.warn).toHaveBeenCalledWith(expect.stringContaining('db down'));
  });
});

describe('loadMailConfigStatus', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    findSetting.mockResolvedValue(null);
  });

  it('reports the setting as the source and counts mail as configured without the secret', async () => {
    configValues.MAIL_FROM = 'not-configured';
    storeSetting('ops@example.com');

    const status = await loadMailConfigStatus('ses');

    expect(status).toMatchObject({ configured: true, missingSecrets: [], senderSource: 'setting' });
  });

  it('reports the secret as the source when the setting is empty', async () => {
    configValues.MAIL_FROM = 'noreply@example.com';

    expect((await loadMailConfigStatus('ses')).senderSource).toBe('secret');
  });

  it('reports mail as unconfigured when neither holds a sender', async () => {
    configValues.MAIL_FROM = 'not-configured';

    const status = await loadMailConfigStatus('ses');

    expect(status).toMatchObject({ configured: false, missingSecrets: ['MAIL_FROM'] });
    expect(status.senderSource).toBeUndefined();
  });

  it('describes the status transport by default', async () => {
    vi.stubEnv('MAIL_STATUS_TRANSPORT', 'ses');
    vi.stubEnv('B4M_SELF_HOST', '');

    expect((await loadMailConfigStatus()).transport).toBe('ses');
  });
});

describe('formatMailbox', () => {
  it('quotes the name and escapes quotes and backslashes', () => {
    expect(formatMailbox('Ops "Team"\\', 'ops@example.com')).toBe('"Ops \\"Team\\"\\\\" <ops@example.com>');
    expect(parseMailSender(formatMailbox('Ops "Team"', 'ops@example.com'))).toBe('ops@example.com');
  });

  it('is the bare address without a name', () => {
    expect(formatMailbox('  ', 'ops@example.com')).toBe('ops@example.com');
  });
});

describe('campaignSenderProblem', () => {
  const sendingFrom = 'Example <noreply@example.com>';

  it('accepts no fields, a name alone, and an address on the sending domain in any case', () => {
    expect(campaignSenderProblem({}, sendingFrom)).toBeUndefined();
    expect(campaignSenderProblem({ fromName: 'Product team' }, sendingFrom)).toBeUndefined();
    expect(campaignSenderProblem({ fromAddress: 'news@EXAMPLE.com' }, sendingFrom)).toBeUndefined();
  });

  it.each([
    ['another domain', 'news@attacker.test'],
    ['a subdomain', 'news@mail.example.com'],
    ['a lookalike suffix', 'news@notexample.com'],
  ])('rejects a from address on %s', (_label, fromAddress) => {
    expect(campaignSenderProblem({ fromAddress }, sendingFrom)).toBe(
      'The from address must use the sending domain (example.com).'
    );
  });

  it.each([
    ['a display name', 'News <news@example.com>'],
    ['two addresses', 'a@example.com, b@example.com'],
    ['a line break', 'news@example.com\r\nBcc: x@example.com'],
  ])('rejects a from address with %s', (_label, fromAddress) => {
    expect(campaignSenderProblem({ fromAddress }, sendingFrom)).toBe('Enter the from address as one plain address.');
  });

  it('rejects a from name that could forge an address or a header', () => {
    expect(campaignSenderProblem({ fromName: 'Bank <x@bank.test>' }, sendingFrom)).toMatch(/cannot contain/);
    expect(campaignSenderProblem({ fromName: 'A\r\nBcc: x' }, sendingFrom)).toMatch(/cannot contain/);
    expect(campaignSenderProblem({ fromName: 'a'.repeat(101) }, sendingFrom)).toMatch(/at most 100/);
  });

  it('lets reply-to use any domain but only one plain address', () => {
    expect(campaignSenderProblem({ replyTo: 'support@partner.test' }, sendingFrom)).toBeUndefined();
    expect(campaignSenderProblem({ replyTo: 'a@x.test, b@x.test' }, sendingFrom)).toBe(
      'Enter the reply-to as one plain address.'
    );
  });

  it('refuses a from address when the global sender is not configured', () => {
    expect(campaignSenderProblem({ fromAddress: 'news@example.com' }, 'not-configured')).toMatch(/not configured/);
  });
});

describe('resolveCampaignSender', () => {
  const sendingFrom = 'Example <noreply@example.com>';

  it('falls back to the global sender when nothing is set', () => {
    expect(resolveCampaignSender({ fromName: ' ', fromAddress: '', replyTo: undefined }, sendingFrom)).toEqual({});
  });

  it('uses the template name and address and reply-to', () => {
    expect(
      resolveCampaignSender(
        { fromName: 'Product team', fromAddress: 'news@example.com', replyTo: 'hello@example.com' },
        sendingFrom
      )
    ).toEqual({ from: '"Product team" <news@example.com>', replyTo: 'hello@example.com' });
  });

  it('keeps the global address under a name set alone', () => {
    expect(resolveCampaignSender({ fromName: 'Product team' }, sendingFrom)).toEqual({
      from: '"Product team" <noreply@example.com>',
    });
  });

  it('sets only Reply-To when only reply-to is set', () => {
    expect(resolveCampaignSender({ replyTo: 'hello@example.com' }, sendingFrom)).toEqual({
      replyTo: 'hello@example.com',
    });
  });

  it('ignores fields that no longer validate, with a warning, instead of failing the send', () => {
    expect(resolveCampaignSender({ fromAddress: 'news@old-domain.test' }, sendingFrom)).toEqual({});
    expect(Logger.warn).toHaveBeenCalledWith(expect.stringContaining('Campaign sender ignored'));
  });
});

describe('enforceSendingDomain', () => {
  it('keeps a requested From on the sending domain', () => {
    expect(enforceSendingDomain('"News" <news@example.com>', 'noreply@example.com')).toBe('"News" <news@example.com>');
  });

  it('uses the global sender when nothing is requested', () => {
    expect(enforceSendingDomain(undefined, 'noreply@example.com')).toBe('noreply@example.com');
  });

  it.each([['news@attacker.test'], ['a@example.com, b@example.com'], ['garbage']])(
    'replaces %j with the global sender',
    requested => {
      expect(enforceSendingDomain(requested, 'noreply@example.com')).toBe('noreply@example.com');
    }
  );
});

describe('campaignSenderSaveProblem', () => {
  beforeEach(() => {
    findSetting.mockReset();
    configValues.MAIL_FROM = 'noreply@example.com';
  });

  it('checks the from address against the global sender as it stands now', async () => {
    storeSetting('Example <hello@example.org>');
    await expect(campaignSenderSaveProblem({ fromAddress: 'news@example.org' })).resolves.toBeUndefined();
    await expect(campaignSenderSaveProblem({ fromAddress: 'news@example.com' })).resolves.toBe(
      'The from address must use the sending domain (example.org).'
    );
  });

  it('does not read the setting when no from address is set', async () => {
    await expect(campaignSenderSaveProblem({ fromName: 'News' })).resolves.toBeUndefined();
    expect(findSetting).not.toHaveBeenCalled();
  });
});
