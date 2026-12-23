import { describe, it, expect } from 'vitest';
import { emailAssetPublicUrl } from './emailAssetUrl';
import { EMAIL_ASSETS_PREFIX } from './emailAssetsPrefix';

describe('emailAssetPublicUrl', () => {
  it('joins an absolute CDN base and the key, trailing slash or not', () => {
    for (const base of ['https://cdn.example.com', 'https://cdn.example.com/'])
      expect(emailAssetPublicUrl(`${EMAIL_ASSETS_PREFIX}a.png`, { NEXT_PUBLIC_CDN_URL: base })).toMatch(
        /^https:\/\/cdn\.example\.com\/[^/].*a\.png$/
      );
  });

  it('resolves a relative CDN base against APP_URL', () => {
    const url = emailAssetPublicUrl(`${EMAIL_ASSETS_PREFIX}a.png`, {
      NEXT_PUBLIC_CDN_URL: '/api/app-files/serve',
      APP_URL: 'https://app.example.com',
    });
    expect(url.startsWith('https://app.example.com/api/app-files/serve/')).toBe(true);
  });

  it('returns the relative URL when there is no APP_URL to resolve it against', () => {
    expect(
      emailAssetPublicUrl(`${EMAIL_ASSETS_PREFIX}a.png`, { NEXT_PUBLIC_CDN_URL: '/serve' }).startsWith('/serve/')
    ).toBe(true);
  });
});
