import { describe, it, expect } from 'vitest';
import { generatedKeyFromProxyPath, resolveProxyTarget } from './appFileProxy';

describe('resolveProxyTarget', () => {
  it('does not route generated media: it has no CDN route', () => {
    expect(resolveProxyTarget('generated/abc-123.png')).toBeNull();
  });

  it('maps org-files back to the organizations key prefix in appFiles', () => {
    expect(resolveProxyTarget('org-files/org123/logo.png')).toEqual({
      bucket: 'appFiles',
      key: 'organizations/org123/logo.png',
    });
  });

  it('maps admin-logos back to the admin/logos key prefix in appFiles', () => {
    expect(resolveProxyTarget('admin-logos/custom-light.png')).toEqual({
      bucket: 'appFiles',
      key: 'admin/logos/custom-light.png',
    });
  });

  it.each([
    ['proxied-images/hash.jpg', 'proxied-images/hash.jpg'],
    ['profile-photos/u1/p.png', 'profile-photos/u1/p.png'],
    ['tavern-sounds/defaults/slot.mp3', 'tavern-sounds/defaults/slot.mp3'],
    ['tavern-icons/pack/bg/1.png', 'tavern-icons/pack/bg/1.png'],
    ['app-config/public-settings.json', 'app-config/public-settings.json'],
    ['email-assets/newsletters/2026-12/a.png', 'email-assets/newsletters/2026-12/a.png'],
  ])('passes through %s unchanged to appFiles', (input, expectedKey) => {
    expect(resolveProxyTarget(input)).toEqual({ bucket: 'appFiles', key: expectedKey });
  });

  it.each([
    'transcripts/job.json',
    'transcribe-uploads/x',
    'cc-bridge-downloads/u/z.zip',
    'cc-bridge/artifacts/bin',
    'organizations/123/x.png',
    'admin/logos/raw-key.png',
    'random/foo',
    'tavern-sounds/custom/u1/slot.mp3',
    '',
  ])('returns null for blocked prefix: %s', input => {
    expect(resolveProxyTarget(input)).toBeNull();
  });
});

describe('generatedKeyFromProxyPath', () => {
  it('returns the key after generated/', () => {
    expect(generatedKeyFromProxyPath('generated/abc-123.png')).toBe('abc-123.png');
  });

  it('returns null for other prefixes and an empty key', () => {
    expect(generatedKeyFromProxyPath('org-files/a.png')).toBeNull();
    expect(generatedKeyFromProxyPath('generated/')).toBeNull();
    expect(generatedKeyFromProxyPath('generated')).toBeNull();
  });
});
