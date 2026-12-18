import { describe, expect, it } from 'vitest';
import { LANDING_PATH_MAX_LENGTH, sanitizeLandingPath } from './landingPath';

describe('sanitizeLandingPath', () => {
  it.each(['/some/route', '/some/route?x=1#frag', '/loginx', '/a'])('accepts %s', path => {
    expect(sanitizeLandingPath(path)).toBe(path);
  });

  it.each([
    '//evil',
    '/\\evil',
    '/a\\b',
    'http://x',
    'some/route',
    '/',
    '',
    '/a\nb',
    '/a\u0000b',
    '/a\u2028b',
    '/login',
    '/login?x',
    '/login#x',
    '/login/sub',
    `/${'a'.repeat(LANDING_PATH_MAX_LENGTH)}`,
  ])('rejects %j', path => {
    expect(sanitizeLandingPath(path)).toBeNull();
  });

  it.each([undefined, null, 5, {}, ['/a']])('rejects non-string %j', value => {
    expect(sanitizeLandingPath(value)).toBeNull();
  });

  it('accepts a path at the length cap', () => {
    const path = `/${'a'.repeat(LANDING_PATH_MAX_LENGTH - 1)}`;
    expect(sanitizeLandingPath(path)).toBe(path);
  });
});
