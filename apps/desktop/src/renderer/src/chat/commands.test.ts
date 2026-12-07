import { describe, expect, it } from 'vitest';
import { matchCommands, offeredCommandNames, parseCommandInvocation } from './commands';

const caps = { sessionActions: false, desktopChat: false, loops: false };

describe('offeredCommandNames', () => {
  it('offers clear and compact alone to a host that only has the session actions', () => {
    expect([...offeredCommandNames({ ...caps, sessionActions: true })].sort()).toEqual(['clear', 'compact']);
  });

  it('offers nothing to a host without any of them', () => {
    expect(offeredCommandNames(caps).size).toBe(0);
  });

  it('hides a command the host cannot run from the menu and from parsing', () => {
    const offered = offeredCommandNames(caps);
    expect(matchCommands('cl', 'chat', offered)).toEqual([]);
    expect(matchCommands('cl', 'chat').map(c => c.name)).toContain('clear');
    expect(parseCommandInvocation('/clear', 'chat', offered)).toBeNull();
  });
});
