import { describe, expect, it } from 'vitest';
import { LOCAL_DAEMON_ENV, localDaemonEnabled } from './localDaemonFlag';

describe('localDaemonEnabled', () => {
  it('is off by default on every platform', () => {
    for (const platform of ['darwin', 'linux', 'win32'] as const) expect(localDaemonEnabled(platform, {})).toBe(false);
  });

  it('turns on with the override on macOS and Linux only', () => {
    const on = { [LOCAL_DAEMON_ENV]: '1' };
    expect(localDaemonEnabled('darwin', on)).toBe(true);
    expect(localDaemonEnabled('linux', on)).toBe(true);
    expect(localDaemonEnabled('win32', on)).toBe(false);
  });

  it('ignores an override that is neither 1 nor 0', () => {
    expect(localDaemonEnabled('darwin', { [LOCAL_DAEMON_ENV]: 'true' })).toBe(false);
    expect(localDaemonEnabled('darwin', { [LOCAL_DAEMON_ENV]: '0' })).toBe(false);
  });
});
