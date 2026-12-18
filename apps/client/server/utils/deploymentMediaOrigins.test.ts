import { Logger } from '@bike4mind/observability';
import { describe, it, expect, vi } from 'vitest';
import {
  deploymentMediaOrigins,
  resolveObjectStoreOrigin,
  resolveStatusSiteOrigin,
  resolveWhatsNewUpstreamOrigin,
} from './deploymentMediaOrigins';

describe('deploymentMediaOrigins', () => {
  it('lists the object store and files origins that are configured', () => {
    expect(
      deploymentMediaOrigins({ S3_PRESIGN_ENDPOINT: 'http://localhost:9000/', SERVER_DOMAIN: 'example.test' })
    ).toEqual(['http://localhost:9000', 'https://files.dev.example.test']);
    expect(deploymentMediaOrigins({})).toEqual([]);
  });

  it('ignores an endpoint that is unsafe for a CSP source list', () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    expect(resolveObjectStoreOrigin('http://store.test; script-src *')).toBe('');
    expect(resolveObjectStoreOrigin('ftp://store.test')).toBe('');
    warn.mockRestore();
  });

  it('takes the upstream feed origin over https only', () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    expect(resolveWhatsNewUpstreamOrigin(' https://up.test/api/v1/whats-new ')).toBe('https://up.test');
    expect(resolveWhatsNewUpstreamOrigin('http://up.test/api/v1/whats-new')).toBe('');
    expect(resolveWhatsNewUpstreamOrigin(undefined)).toBe('');
    warn.mockRestore();
  });

  it('takes the status site origin over https only', () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    expect(resolveStatusSiteOrigin('https://status.test')).toBe('https://status.test');
    expect(resolveStatusSiteOrigin('http://status.test')).toBe('');
    expect(resolveStatusSiteOrigin('https://status.test; script-src *')).toBe('');
    expect(resolveStatusSiteOrigin(undefined)).toBe('');
    warn.mockRestore();
  });
});
