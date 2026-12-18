import { describe, expect, it } from 'vitest';
import { resolveHomeLaunch } from './homeSearch';

describe('resolveHomeLaunch', () => {
  it('keeps a known place and shell screen', () => {
    expect(resolveHomeLaunch({ place: 'library', screen: 'models' })).toEqual({ place: 'library', screen: 'models' });
  });

  it('drops values it does not know rather than failing the route', () => {
    expect(resolveHomeLaunch({ place: 'settings', screen: 'mission-control', extra: 1 })).toEqual({});
  });

  it('is empty for a plain home link', () => {
    expect(resolveHomeLaunch({})).toEqual({});
  });
});
