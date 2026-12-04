import { afterEach, describe, expect, it, vi } from 'vitest';

const mailConfig = vi.hoisted(
  () =>
    ({ STAGE: 'test', MAIL_HOST: '', MAIL_PORT: '', MAIL_USERNAME: '', MAIL_PASSWORD: '', MAIL_FROM: '' }) as Record<
      string,
      string
    >
);
vi.mock('../utils/config', () => ({ Config: mailConfig }));
vi.mock('sst', () => ({ Resource: {} }));

import { buildPageConfig, createStatusEnvironment } from './environment';

describe('buildPageConfig', () => {
  const env = { APP_URL: 'https://app.example.com/', STATUS_PAGE_URL: 'https://status.example.com' };

  it('points the page at the status site when one is configured', () => {
    const page = buildPageConfig(env);
    expect(page.appUrl).toBe('https://app.example.com');
    expect(page.statusPageUrl).toBe('https://status.example.com');
    expect(page.linkHosts).toEqual(expect.arrayContaining(['app.example.com', 'status.example.com']));
  });

  it('falls back to the app path when there is no status site', () => {
    expect(buildPageConfig({ APP_URL: 'https://app.example.com' }).statusPageUrl).toBe(
      'https://app.example.com/status'
    );
    expect(
      buildPageConfig({ APP_URL: 'https://app.example.com', STATUS_PAGE_URL: 'https://x.example.com/path' })
        .statusPageUrl
    ).toBe('https://app.example.com/status');
  });

  it('names the page after the configured app name and carries no brand otherwise', () => {
    expect(buildPageConfig({ ...env, APP_NAME: 'Acme' }).title).toBe('Acme Status');
    expect(buildPageConfig(env).title).toBe('Status');
  });

  it('lets a caller override the app address and passes the support address through', () => {
    const page = buildPageConfig(env, { appUrl: 'https://other.example.com', supportEmail: 'help@example.com' });
    expect(page.appUrl).toBe('https://other.example.com');
    expect(page.supportEmail).toBe('help@example.com');
  });
});

describe('mail probe target', () => {
  const smtpSettings = {
    MAIL_HOST: 'smtp.example.test',
    MAIL_PORT: '587',
    MAIL_USERNAME: 'mailer',
    MAIL_PASSWORD: 'secret',
    MAIL_FROM: 'noreply@example.test',
  };
  const target = (env: Record<string, string>, config: Record<string, string>) => {
    vi.stubEnv('B4M_SELF_HOST', undefined);
    vi.stubEnv('MAIL_TRANSPORT', undefined);
    vi.stubEnv('MAIL_STATUS_TRANSPORT', undefined);
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    Object.assign(
      mailConfig,
      { MAIL_HOST: '', MAIL_PORT: '', MAIL_USERNAME: '', MAIL_PASSWORD: '', MAIL_FROM: '' },
      config
    );
    return createStatusEnvironment().probes().mail;
  };
  afterEach(() => vi.unstubAllEnvs());

  it('a hosted tick without the transport variables has no mail target, whatever SMTP secrets are stored', () => {
    expect(target({}, smtpSettings)).toBeNull();
  });

  it('hosted SMTP resolves once the stage names it, and the target holds no credentials', () => {
    const resolved = target({ MAIL_STATUS_TRANSPORT: 'smtp' }, smtpSettings);
    expect(resolved?.kind).toBe('smtp');
    expect(Object.keys(resolved ?? {}).sort()).toEqual(['kind', 'verify']);
    expect(JSON.stringify(resolved)).not.toContain('secret');
  });

  it('is absent when the mail settings are incomplete', () => {
    expect(target({ MAIL_STATUS_TRANSPORT: 'smtp' }, { ...smtpSettings, MAIL_HOST: '' })).toBeNull();
  });

  it('self-host resolves SMTP with no transport variables, with or without credentials', () => {
    expect(target({ B4M_SELF_HOST: 'true' }, smtpSettings)?.kind).toBe('smtp');
    expect(target({ B4M_SELF_HOST: 'true' }, { ...smtpSettings, MAIL_USERNAME: '', MAIL_PASSWORD: '' })?.kind).toBe(
      'smtp'
    );
  });

  it('self-host ignores a stray SES flag', () => {
    expect(target({ B4M_SELF_HOST: 'true', MAIL_STATUS_TRANSPORT: 'ses' }, smtpSettings)?.kind).toBe('smtp');
  });

  it('SES resolves when the stage names it, and needs only the sender', () => {
    expect(target({ MAIL_STATUS_TRANSPORT: 'ses' }, { MAIL_FROM: 'noreply@example.test' })?.kind).toBe('ses');
    expect(target({ MAIL_TRANSPORT: 'ses' }, { MAIL_FROM: 'noreply@example.test' })?.kind).toBe('ses');
    expect(target({ MAIL_STATUS_TRANSPORT: 'ses' }, {})).toBeNull();
  });
});
