import { describe, it, expect } from 'vitest';
import { LOGOS, carriesName, logoBox, resolveLogo, type LogoRegistry } from './logos';

const registry: LogoRegistry = {
  acme: {
    file: 'acme.png',
    width: 400,
    height: 100,
    name: 'Acme',
    darkFile: 'acme-dark.png',
    mark: { file: 'acme-mark.png', width: 64, height: 64, darkFile: 'acme-mark-dark.png' },
  },
  spaced: { file: 'spaced.png', width: 200, height: 90, inkHeight: 30, name: 'Spaced' },
};
const prefix = 'https://cdn.example.com/email-assets';

describe('resolveLogo', () => {
  it('resolves a key to an absolute URL under the newsletter logo path, with or without a trailing slash', () => {
    expect(resolveLogo('acme', { assetUrlPrefix: prefix, registry })?.src).toBe(
      'https://cdn.example.com/email-assets/newsletters/logos/acme.png'
    );
    expect(resolveLogo('acme', { assetUrlPrefix: `${prefix}/`, registry })?.src).toBe(
      'https://cdn.example.com/email-assets/newsletters/logos/acme.png'
    );
  });

  it('picks the dark file on a dark theme and the mark for small slots, falling back when absent', () => {
    const src = (key: string, opts: { dark?: boolean; mark?: boolean }) =>
      resolveLogo(key, { assetUrlPrefix: prefix, registry, ...opts })
        ?.src.split('/')
        .pop();
    expect(src('acme', { dark: true })).toBe('acme-dark.png');
    expect(src('acme', { mark: true })).toBe('acme-mark.png');
    expect(src('acme', { mark: true, dark: true })).toBe('acme-mark-dark.png');
    expect(src('spaced', { mark: true, dark: true })).toBe('spaced.png');
  });

  it('returns undefined for an unknown, malformed or inherited key', () => {
    for (const key of ['nope', 'constructor', '__proto__', 'Bad Key', '']) {
      expect(resolveLogo(key, { assetUrlPrefix: prefix, registry })).toBeUndefined();
    }
  });

  it('ships the Bike4Mind logo in the default registry', () => {
    expect(resolveLogo('bike4mind', { assetUrlPrefix: prefix })?.name).toBe('Bike4Mind');
  });
});

describe('logoBox and carriesName', () => {
  it('sizes by visible artwork so built-in clear space does not shrink it', () => {
    expect(logoBox(resolveLogo('bike4mind', { assetUrlPrefix: prefix })!, 30)).toEqual({ width: 126, height: 30 });
    expect(logoBox(resolveLogo('spaced', { assetUrlPrefix: prefix, registry })!, 18)).toEqual({
      width: 120,
      height: 54,
    });
  });

  it('treats a wide lockup as carrying its name and a square mark as not', () => {
    expect(carriesName(resolveLogo('acme', { assetUrlPrefix: prefix, registry })!)).toBe(true);
    expect(carriesName(resolveLogo('acme', { assetUrlPrefix: prefix, registry, mark: true })!)).toBe(false);
    expect(Object.keys(LOGOS)).toEqual(['bike4mind']);
  });
});
