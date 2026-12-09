import { describe, expect, it } from 'vitest';
import { AppIdSchema, appIdFromUrl, appIdFromUrlParts, appOriginUrl, appUrl, isAppId, type AppId } from './appId';

const appId = (value: string): AppId => AppIdSchema.parse(value);

describe('AppIdSchema', () => {
  it.each([
    ['single char', 'a'],
    ['hyphenated', 'my-app'],
    ['hex ObjectId', '664f1c2b9a1e4d0012ab34cd'],
    ['63 chars', 'a'.repeat(63)],
    ['digits with a letter', '123a'],
  ])('accepts %s', (_label, value) => {
    expect(AppIdSchema.safeParse(value).success).toBe(true);
  });

  it.each([
    ['empty', ''],
    ['64 chars', 'a'.repeat(64)],
    ['uppercase', 'MyApp'],
    ['leading hyphen', '-app'],
    ['trailing hyphen', 'app-'],
    ['dot', 'my.app'],
    ['underscore', 'my_app'],
    ['port', 'app:8080'],
    ['IDNA prefix', 'xn--app'],
    ['reserved hyphen pair', 'ab--cd'],
    ['all digits (IPv4 number)', '1234'],
    ['all-digit ObjectId', '123456789012345678901234'],
    ['hex number', '0x1f'],
    ['non-ASCII', 'caf\u00e9'],
  ])('rejects %s', (_label, value) => {
    // An id is a scalar, so every issue sits at the root.
    expect(AppIdSchema.safeParse(value).error?.issues.map(issue => issue.path)).toEqual(expect.arrayContaining([[]]));
  });

  it('narrows with isAppId', () => {
    expect(isAppId('my-app')).toBe(true);
    expect(isAppId(42)).toBe(false);
  });
});

describe('app URLs', () => {
  it('builds the origin with a trailing slash', () => {
    expect(appOriginUrl(appId('my-app'))).toBe('b4m-app://my-app/');
  });

  it('treats leading slashes in a path as root-relative', () => {
    expect(appUrl(appId('my-app'), '/js/app.js')).toBe('b4m-app://my-app/js/app.js');
    expect(appUrl(appId('my-app'), 'js/app.js')).toBe('b4m-app://my-app/js/app.js');
    expect(appUrl(appId('my-app'))).toBe('b4m-app://my-app/');
  });

  it('round-trips an id through a built URL', () => {
    const id = appId('664f1c2b9a1e4d0012ab34cd');
    expect(appIdFromUrl(appUrl(id, 'sub/page.html'))).toBe(id);
  });

  it('derives the id from protocol and host, not origin', () => {
    const url = new URL('b4m-app://my-app/index.html');
    expect(url.origin).toBe('null');
    expect(appIdFromUrlParts(url)).toBe('my-app');
  });

  it.each([
    ['another scheme', 'https://my-app/'],
    ['the artifact scheme', 'b4m-artifact://my-app/'],
    ['a port', 'b4m-app://my-app:8080/'],
    ['an invalid id', 'b4m-app://My_App/'],
    ['an uppercase host the parser kept as-is', 'b4m-app://MyApp/'],
    ['userinfo', 'b4m-app://user@my-app/'],
    ['a password', 'b4m-app://:secret@my-app/'],
    ['no host', 'b4m-app:///index.html'],
    ['not a URL', 'not a url'],
  ])('returns null for %s', (_label, url) => {
    expect(appIdFromUrl(url)).toBeNull();
  });

  it('accepts a host a standard-scheme parser already lowercased, and refuses to lowercase itself', () => {
    expect(appIdFromUrlParts({ protocol: 'b4m-app:', host: 'myapp' })).toBe('myapp');
    expect(appIdFromUrlParts({ protocol: 'b4m-app:', host: 'MyApp' })).toBeNull();
  });
});

describe('AppIdSchema rejection reasons', () => {
  const messages = (value: string) => AppIdSchema.safeParse(value).error?.issues.map(issue => issue.message) ?? [];

  it('names the rule an id breaks', () => {
    expect(messages('xn--app')).toEqual(['App id must not use a reserved IDNA prefix']);
    expect(messages('0x1f')).toEqual(['App id must not parse as an IPv4 number']);
    expect(messages('My-App')[0]).toMatch(/lowercase hostname label/);
  });
});
