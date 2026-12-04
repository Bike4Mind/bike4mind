import { describe, expect, it, vi } from 'vitest';

vi.mock('../utils/config', () => ({ Config: { STAGE: 'dev' } }));
vi.mock('../services/publish/validateBundle', () => ({ USERCONTENT_HOST_SUFFIX: '.usercontent.app.example.com' }));

import { statusSiteConfigured, statusSiteOrigin, statusTickMode } from './config';

describe('statusTickMode', () => {
  it('is scheduled on self-host regardless of stage', () => {
    expect(statusTickMode({ B4M_SELF_HOST: 'true' }, 'anything')).toBe('scheduled');
  });

  it.each(['production', 'dev'])('is scheduled on the %s stage', stage => {
    expect(statusTickMode({}, stage)).toBe('scheduled');
  });

  it.each(['pr-123', 'staging', 'someone'])('is manual on the %s stage', stage => {
    expect(statusTickMode({}, stage)).toBe('manual');
  });

  it('reads the deployed stage when none is given', () => {
    expect(statusTickMode({})).toBe('scheduled');
  });

  it('treats anything but the literal true as hosted', () => {
    expect(statusTickMode({ B4M_SELF_HOST: 'false' }, 'pr-1')).toBe('manual');
    expect(statusTickMode({ B4M_SELF_HOST: '1' }, 'pr-1')).toBe('manual');
  });
});

describe('statusSiteOrigin', () => {
  it('accepts a bare https origin, with or without the trailing slash', () => {
    expect(statusSiteOrigin({ STATUS_PAGE_URL: 'https://status.example.com' })).toBe('https://status.example.com');
    expect(statusSiteOrigin({ STATUS_PAGE_URL: ' https://status.example.com/ ' })).toBe('https://status.example.com');
  });

  it.each([
    undefined,
    '',
    'status.example.com',
    'http://status.example.com',
    'https://status.example.com/path',
    'https://status.example.com/?q=1',
    'https://status.example.com/#top',
    'https://user:pass@status.example.com',
  ])('rejects %s', value => {
    expect(statusSiteOrigin({ STATUS_PAGE_URL: value })).toBeNull();
    expect(statusSiteConfigured({ STATUS_PAGE_URL: value })).toBe(false);
  });

  it("rejects the app's own host, with or without a port or path on the app url", () => {
    const env = { STATUS_PAGE_URL: 'https://app.example.com' };
    expect(statusSiteOrigin({ ...env, APP_URL: 'https://app.example.com' })).toBeNull();
    expect(statusSiteOrigin({ ...env, APP_URL: 'https://APP.example.com/some/path' })).toBeNull();
    expect(statusSiteOrigin(env, 'https://app.example.com')).toBeNull();
    expect(statusSiteConfigured(env, 'https://app.example.com')).toBe(false);
    expect(statusSiteOrigin({ ...env, APP_URL: 'https://other.example.com' })).toBe('https://app.example.com');
  });

  it('rejects a user-content host', () => {
    expect(statusSiteOrigin({ STATUS_PAGE_URL: 'https://abc123.usercontent.app.example.com' })).toBeNull();
  });

  it('reports configured for a valid origin', () => {
    expect(statusSiteConfigured({ STATUS_PAGE_URL: 'https://status.example.com' })).toBe(true);
  });
});
