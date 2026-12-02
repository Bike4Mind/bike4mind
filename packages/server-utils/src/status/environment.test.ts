import { describe, expect, it, vi } from 'vitest';

vi.mock('../utils/config', () => ({ Config: { STAGE: 'test' } }));
vi.mock('sst', () => ({ Resource: {} }));

import { buildPageConfig } from './environment';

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
