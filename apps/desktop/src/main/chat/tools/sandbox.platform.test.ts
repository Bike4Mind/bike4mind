import { describe, expect, it, vi } from 'vitest';

const host = vi.hoisted(() => ({ platform: 'linux' as NodeJS.Platform }));
vi.mock('node:os', async importOriginal => ({
  ...(await importOriginal<typeof import('node:os')>()),
  platform: () => host.platform,
}));

import { protectedPlacesCreatable } from './sandbox';
import { containsUnreadWrites } from './sandboxRouting';

describe('protectedPlacesCreatable, against the platform the process runs on', () => {
  it.each([
    ['linux', true],
    ['darwin', false],
    ['win32', false],
  ] as const)('is %s -> %s', (platform, expected) => {
    host.platform = platform;

    expect(protectedPlacesCreatable()).toBe(expected);
  });

  it('makes the sandbox and protected-paths profiles contain an unread write on macOS and not on Linux', () => {
    host.platform = 'darwin';
    expect(containsUnreadWrites('full')).toBe(true);
    expect(containsUnreadWrites('guard')).toBe(true);

    host.platform = 'linux';
    expect(containsUnreadWrites('full')).toBe(false);
    expect(containsUnreadWrites('guard')).toBe(false);
  });
});
