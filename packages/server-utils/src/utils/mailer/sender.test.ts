import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const configValues = vi.hoisted((): Record<string, string | undefined> => ({ MAIL_FROM: 'noreply@example.com' }));
vi.mock('../config', () => ({ Config: configValues }));

const findSetting = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/database', () => ({ adminSettingsRepository: { findOne: findSetting } }));

vi.mock('@bike4mind/observability', () => ({ Logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));

import { Logger } from '@bike4mind/observability';
import {
  buildSendingPolicy,
  campaignSenderProblem,
  campaignSenderSaveProblem,
  describeCampaignSender,
  enforceSendingDomain,
  formatMailbox,
  loadMailConfigStatus,
  mailSenderSettingProblem,
  parseMailSender,
  resolveCampaignSender,
  resolveMailSender,
  resolveSendingPolicy,
} from './sender';

const storeSetting = (settingValue: unknown) =>
  findSetting.mockResolvedValue({ settingName: 'mailFrom', settingValue });

/** Answers each findOne by settingName, so the sender and the two domain lists can differ. */
const storeSettings = (values: Record<string, unknown>) =>
  findSetting.mockImplementation(async ({ settingName }: { settingName: string }) =>
    settingName in values ? { settingName, settingValue: values[settingName] } : null
  );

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
  const sendingFrom = buildSendingPolicy('Example <noreply@example.com>');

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
      "The from address must use the global sender's domain or one of the Campaign Sending Domains."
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

  it('accepts a configured sending domain, exactly, without listing the allowed domains when refusing', () => {
    const policy = buildSendingPolicy('Example <noreply@example.com>', { allowed: ['Example.org', 'not a domain', 7] });
    expect(campaignSenderProblem({ fromAddress: 'news@example.org' }, policy)).toBeUndefined();
    expect(campaignSenderProblem({ fromAddress: 'news@mail.example.org' }, policy)).toBe(
      "The from address must use the global sender's domain or one of the Campaign Sending Domains."
    );
  });

  it('refuses a blocked domain and its subdomains, even when listed or the global domain', () => {
    const policy = buildSendingPolicy('noreply@example.com', {
      allowed: ['example.org', 'mail.example.net'],
      blocked: ['example.org', 'example.net', 'example.com'],
    });
    for (const fromAddress of ['news@example.org', 'news@mail.example.net', 'news@example.com']) {
      expect(campaignSenderProblem({ fromAddress }, policy)).toMatch(/is a blocked sending domain/);
    }
  });

  it.each([
    ['a trailing dot', 'news@example.com.'],
    ['an ideographic full stop', 'news@example\u3002com'],
    ['a fullwidth full stop', 'news@example\uff0ecom'],
  ])('rejects a from address whose domain is only allowed once normalized: %s', (_label, fromAddress) => {
    expect(campaignSenderProblem({ fromAddress }, sendingFrom)).toBe('Enter the from address as one plain address.');
  });

  it('refuses a name alone when the global sender domain is blocked, since it would send from that domain', () => {
    const policy = buildSendingPolicy('Example <noreply@example.com>', {
      allowed: ['example.org'],
      blocked: ['example.com'],
    });
    expect(campaignSenderProblem({ fromName: 'News' }, policy)).toBe(
      'Campaigns cannot send from example.com; it is a blocked sending domain.'
    );
    expect(campaignSenderProblem({ fromName: 'News', fromAddress: 'news@example.org' }, policy)).toBeUndefined();
    expect(campaignSenderProblem({ replyTo: 'hi@example.net' }, policy)).toBeUndefined();
  });

  it('refuses every template sender domain when the blocked list could not be read', () => {
    const policy = buildSendingPolicy('noreply@example.com', { blockedUnreadable: true });
    expect(campaignSenderProblem({ fromAddress: 'news@example.com' }, policy)).toMatch(/could not be read/);
    expect(campaignSenderProblem({ fromName: 'News' }, policy)).toMatch(/could not be read/);
  });

  it('ignores a stored list that is not an array', () => {
    const policy = buildSendingPolicy('noreply@example.com', { allowed: 'example.org', blocked: { a: 1 } });
    expect([...policy.allowedDomains]).toEqual(['example.com']);
    expect(policy.blockedDomains.size).toBe(0);
  });

  it('refuses a from address when the global sender is not configured', () => {
    expect(campaignSenderProblem({ fromAddress: 'news@example.com' }, buildSendingPolicy('not-configured'))).toMatch(
      /not configured/
    );
  });
});

describe('resolveCampaignSender', () => {
  const sendingFrom = buildSendingPolicy('Example <noreply@example.com>');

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

  it('uses the global sender in place of an erased reply-to', () => {
    const erased = { replyTo: 'deleted-user@deleted.invalid' };
    expect(resolveCampaignSender(erased, sendingFrom)).toEqual({});
    expect(describeCampaignSender(erased, sendingFrom)).toEqual({
      from: 'Example <noreply@example.com>',
      source: 'global',
    });
  });

  it('sets only Reply-To when only reply-to is set', () => {
    expect(resolveCampaignSender({ replyTo: 'hello@example.com' }, sendingFrom)).toEqual({
      replyTo: 'hello@example.com',
    });
  });

  it('drops an address whose domain was removed from the list or blocked since it was saved', () => {
    const fields = { fromName: 'News', fromAddress: 'news@example.org' };
    expect(
      resolveCampaignSender(fields, buildSendingPolicy('noreply@example.com', { allowed: ['example.org'] }))
    ).toEqual({
      from: '"News" <news@example.org>',
    });
    expect(resolveCampaignSender(fields, sendingFrom)).toEqual({});
    expect(
      resolveCampaignSender(
        fields,
        buildSendingPolicy('noreply@example.com', { allowed: ['example.org'], blocked: ['example.org'] })
      )
    ).toEqual({});
  });

  it('ignores fields that no longer validate, with a warning, instead of failing the send', () => {
    expect(resolveCampaignSender({ fromAddress: 'news@old-domain.test' }, sendingFrom)).toEqual({});
    expect(Logger.warn).toHaveBeenCalledWith(expect.stringContaining('Campaign sender ignored'));
  });
});

describe('enforceSendingDomain', () => {
  const policy = buildSendingPolicy('noreply@example.com', { allowed: ['example.org'], blocked: ['example.net'] });

  it('keeps a requested From on the global or a configured sending domain', () => {
    expect(enforceSendingDomain('"News" <news@example.com>', policy)).toBe('"News" <news@example.com>');
    expect(enforceSendingDomain('news@example.org', policy)).toBe('news@example.org');
  });

  it('uses the global sender when nothing is requested', () => {
    expect(enforceSendingDomain(undefined, policy)).toBe('noreply@example.com');
  });

  it.each([['news@attacker.test'], ['news@mail.example.org'], ['a@example.com, b@example.com'], ['garbage']])(
    'replaces %j with the global sender',
    requested => {
      expect(enforceSendingDomain(requested, policy)).toBe('noreply@example.com');
    }
  );

  it('replaces a From on a blocked domain', () => {
    expect(enforceSendingDomain('news@example.net', policy)).toBe('noreply@example.com');
  });

  it('refuses the fallback when there is no global sender, but keeps an allowed From', () => {
    const noGlobal = buildSendingPolicy('', { allowed: ['example.org'] });
    expect(() => enforceSendingDomain(undefined, noGlobal)).toThrow('No global sender is configured');
    expect(() => enforceSendingDomain('news@example.net', noGlobal)).toThrow('No global sender is configured');
    expect(enforceSendingDomain('news@example.org', noGlobal)).toBe('news@example.org');
  });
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
      "The from address must use the global sender's domain or one of the Campaign Sending Domains."
    );
  });

  it('checks the from address against the configured domain lists', async () => {
    storeSettings({ campaignSenderDomains: ['example.net'], campaignBlockedSenderDomains: ['example.org'] });
    await expect(campaignSenderSaveProblem({ fromAddress: 'news@example.net' })).resolves.toBeUndefined();
    configValues.MAIL_FROM = 'noreply@example.org';
    await expect(campaignSenderSaveProblem({ fromAddress: 'news@example.org' })).resolves.toMatch(/blocked/);
  });

  it('checks a name alone against the blocked list, since it sends from the global address', async () => {
    storeSettings({ campaignBlockedSenderDomains: ['example.com'] });
    await expect(campaignSenderSaveProblem({ fromName: 'News' })).resolves.toMatch(/example.com; it is a blocked/);
  });

  it('does not read the settings when neither a from name nor a from address is set', async () => {
    await expect(campaignSenderSaveProblem({ replyTo: 'hi@example.net' })).resolves.toBeUndefined();
    expect(findSetting).not.toHaveBeenCalled();
  });
});

describe('resolveSendingPolicy', () => {
  beforeEach(() => {
    findSetting.mockReset();
    configValues.MAIL_FROM = 'noreply@example.com';
  });

  it('allows only the global sender domain by default', async () => {
    storeSettings({});
    const policy = await resolveSendingPolicy();
    expect(policy.sendingFrom).toBe('noreply@example.com');
    expect([...policy.allowedDomains]).toEqual(['example.com']);
    expect(policy.blockedDomains.size).toBe(0);
  });

  it.each([undefined, '  ', 'not-configured'])('reads MAIL_FROM %s as no global sender', async value => {
    configValues.MAIL_FROM = value;
    storeSettings({ campaignSenderDomains: ['example.org'] });
    const policy = await resolveSendingPolicy();
    expect(policy.sendingFrom).toBe('');
    expect([...policy.allowedDomains]).toEqual(['example.org']);
  });

  it('adds the configured domains, normalized, and reads the blocked list', async () => {
    storeSettings({
      campaignSenderDomains: [' Example.ORG ', 'bad domain'],
      campaignBlockedSenderDomains: ['example.net'],
    });
    const policy = await resolveSendingPolicy();
    expect([...policy.allowedDomains]).toEqual(['example.com', 'example.org']);
    expect([...policy.blockedDomains]).toEqual(['example.net']);
  });

  it('falls back to the global sender domain alone when the allowed list cannot be read, still reading the blocked list', async () => {
    findSetting.mockImplementation(async ({ settingName }: { settingName: string }) => {
      if (settingName === 'campaignSenderDomains') throw new Error('db down');
      if (settingName === 'campaignBlockedSenderDomains') return { settingName, settingValue: ['example.net'] };
      return null;
    });
    const policy = await resolveSendingPolicy();
    expect([...policy.allowedDomains]).toEqual(['example.com']);
    expect([...policy.blockedDomains]).toEqual(['example.net']);
    expect(policy.blockedUnreadable).toBeUndefined();
    expect(Logger.warn).toHaveBeenCalledWith(expect.stringContaining('campaignSenderDomains'));
  });

  it('blocks every domain when the blocked list cannot be read', async () => {
    findSetting.mockImplementation(async ({ settingName }: { settingName: string }) => {
      if (settingName === 'campaignBlockedSenderDomains') throw new Error('db down');
      if (settingName === 'campaignSenderDomains') return { settingName, settingValue: ['example.org'] };
      return null;
    });
    const policy = await resolveSendingPolicy();
    expect([...policy.allowedDomains]).toEqual(['example.com', 'example.org']);
    expect(policy.blockedUnreadable).toBe(true);
    expect(enforceSendingDomain('news@example.org', policy)).toBe('noreply@example.com');
    expect(resolveCampaignSender({ fromName: 'News' }, policy)).toEqual({});
  });

  it('still sends from the global sender, and describes what it sends, when the blocked list cannot be read', () => {
    const policy = buildSendingPolicy('Example <noreply@example.com>', { blockedUnreadable: true });
    expect(enforceSendingDomain(undefined, policy)).toBe('Example <noreply@example.com>');
    expect(enforceSendingDomain('Example <noreply@example.com>', policy)).toBe('Example <noreply@example.com>');
    for (const fields of [{ fromName: 'News' }, { fromAddress: 'news@example.com', replyTo: 'hi@example.net' }]) {
      expect(resolveCampaignSender(fields, policy)).toEqual({});
      expect(describeCampaignSender(fields, policy)).toEqual({
        from: 'Example <noreply@example.com>',
        source: 'global',
        ignoredReason: expect.stringMatching(/could not be read/),
      });
    }
    expect(resolveCampaignSender({ replyTo: 'hi@example.net' }, policy)).toEqual({ replyTo: 'hi@example.net' });
    expect(describeCampaignSender({ replyTo: 'hi@example.net' }, policy)).toEqual({
      from: 'Example <noreply@example.com>',
      replyTo: 'hi@example.net',
      source: 'global',
    });
  });
});

describe('enforceSendingDomain with an ordinary sender', () => {
  it('keeps the global sender and a mixed-case address on an allowed domain', () => {
    const policy = buildSendingPolicy('Example <noreply@example.com>', { allowed: ['example.org'] });
    expect(enforceSendingDomain('Example <noreply@example.com>', policy)).toBe('Example <noreply@example.com>');
    expect(enforceSendingDomain('News <News@Example.ORG>', policy)).toBe('News <News@Example.ORG>');
  });
});

describe('describeCampaignSender', () => {
  const policy = buildSendingPolicy('Example <noreply@example.com>', { allowed: ['example.org'] });

  it('describes the global sender when the template sets nothing', () => {
    expect(describeCampaignSender({}, policy)).toEqual({ from: 'Example <noreply@example.com>', source: 'global' });
  });

  it("describes the template's address and reply-to", () => {
    expect(
      describeCampaignSender({ fromName: 'News', fromAddress: 'news@example.org', replyTo: 'hi@example.net' }, policy)
    ).toEqual({ from: '"News" <news@example.org>', replyTo: 'hi@example.net', source: 'template' });
  });

  it('keeps the global address under a name set alone, and reports a reply-to alone as the global sender', () => {
    expect(describeCampaignSender({ fromName: 'News' }, policy)).toEqual({
      from: '"News" <noreply@example.com>',
      source: 'template',
    });
    expect(describeCampaignSender({ replyTo: 'hi@example.net' }, policy)).toEqual({
      from: 'Example <noreply@example.com>',
      replyTo: 'hi@example.net',
      source: 'global',
    });
  });

  it('falls back to the global sender and says why when the saved sender no longer validates', () => {
    expect(describeCampaignSender({ fromAddress: 'news@example.net', replyTo: 'hi@example.net' }, policy)).toEqual({
      from: 'Example <noreply@example.com>',
      source: 'global',
      ignoredReason: "The from address must use the global sender's domain or one of the Campaign Sending Domains.",
    });
  });

  it('reports a name alone on a blocked global domain as the global sender, matching what the send uses', () => {
    const blocked = buildSendingPolicy('Example <noreply@example.com>', { blocked: ['example.com'] });
    const fields = { fromName: 'News', replyTo: 'hi@example.net' };
    expect(describeCampaignSender(fields, blocked)).toEqual({
      from: 'Example <noreply@example.com>',
      source: 'global',
      ignoredReason: 'Campaigns cannot send from example.com; it is a blocked sending domain.',
    });
    const sent = resolveCampaignSender(fields, blocked);
    expect(sent).toEqual({});
    expect(enforceSendingDomain(sent.from, blocked)).toBe('Example <noreply@example.com>');
  });

  it('reports an empty From when no global sender is configured', () => {
    expect(describeCampaignSender({}, buildSendingPolicy(''))).toEqual({ from: '', source: 'global' });
  });
});
