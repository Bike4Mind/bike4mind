import { describe, expect, it } from 'vitest';
import { externalStatusOrigin, externalStatusUrl, statusPermalinkBase } from './statusSite';

const SITE = 'https://status.example.com';

describe('externalStatusOrigin', () => {
  it.each([
    [undefined, null],
    ['', null],
    ['not a url', null],
    ['javascript:alert(1)', null],
    ['ftp://status.example.com', null],
    ['http://status.example.com', null],
    [`${SITE}/anything`, null],
    [`${SITE}/?x=1`, null],
    ['https://user:pw@status.example.com', null],
    [SITE, SITE],
    [`${SITE}/`, SITE],
  ])('%j gives %j', (raw, expected) => {
    expect(externalStatusOrigin(raw, 'app.example.com')).toBe(expected);
  });

  it("refuses this app's own host", () => {
    expect(externalStatusOrigin(SITE, 'status.example.com')).toBeNull();
  });
});

describe('statusPermalinkBase', () => {
  it('uses the status origin when set', () => {
    expect(statusPermalinkBase('https://app.example.com', SITE)).toBe(SITE);
  });
  it('uses the app /status otherwise', () => {
    expect(statusPermalinkBase('https://app.example.com', '')).toBe('https://app.example.com/status');
  });
});

describe('externalStatusUrl', () => {
  it.each([
    ['/status', {}, `${SITE}/`],
    ['/status/', {}, `${SITE}/`],
    ['/status/history', {}, `${SITE}/history`],
    ['/status/incidents/k3v9q2m7xa', {}, `${SITE}/incidents/k3v9q2m7xa`],
    ['/status/nope', {}, `${SITE}/`],
    ['/status', { product: 'x' }, null],
    ['/status/runs/abc', {}, null],
    ['/status/tests/abc', {}, null],
    ['/status/runs', {}, null],
  ])('%s with %j goes to %s', (path, search, expected) => {
    expect(externalStatusUrl(path, search, SITE)).toBe(expected);
  });

  it('stays in the app when no status site is set', () => {
    expect(externalStatusUrl('/status', {}, '')).toBeNull();
  });
});
