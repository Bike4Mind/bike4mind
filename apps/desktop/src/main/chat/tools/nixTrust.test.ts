import { describe, expect, it } from 'vitest';
import {
  detectNixDaemonAccess,
  isTrustedNixUser,
  nixCacheDirectory,
  NIX_DAEMON_SOCKETS,
  parseTrustedUsers,
  TRUSTED_USERS_QUERIES,
  type NixProbe,
} from './nixTrust';

function probe(overrides: Partial<NixProbe> = {}): NixProbe {
  return {
    user: 'alice',
    trustedUsers: async () => ['root'],
    groups: async () => ['staff', 'everyone'],
    cacheDirectory: async () => '/Users/alice/.cache/nix',
    ...overrides,
  };
}

describe('parseTrustedUsers', () => {
  it('reads the bare value `nix config show trusted-users` prints', () => {
    expect(parseTrustedUsers('root @admin alice\n')).toEqual(['root', '@admin', 'alice']);
  });

  it('reads the `trusted-users = ...` line of `nix show-config`, ignoring the other settings', () => {
    const output = 'substituters = https://cache.nixos.org\ntrusted-users = root @admin\nsystem = aarch64-darwin\n';
    expect(parseTrustedUsers(output)).toEqual(['root', '@admin']);
  });

  it('reads nothing from an empty answer, which is unknown rather than nobody', () => {
    expect(parseTrustedUsers('')).toBeNull();
    expect(parseTrustedUsers('\n  \n')).toBeNull();
  });
});

describe('nixCacheDirectory', () => {
  const home = '/Users/alice';

  it('is nix under ~/.cache by default', () => {
    expect(nixCacheDirectory({}, home)).toBe('/Users/alice/.cache/nix');
  });

  it('puts nix under an absolute XDG_CACHE_HOME', () => {
    expect(nixCacheDirectory({ XDG_CACHE_HOME: '/data/cache' }, home)).toBe('/data/cache/nix');
  });

  it('uses NIX_CACHE_HOME itself, ahead of XDG_CACHE_HOME', () => {
    expect(nixCacheDirectory({ NIX_CACHE_HOME: '/data/nixcache', XDG_CACHE_HOME: '/data/cache' }, home)).toBe(
      '/data/nixcache'
    );
  });

  it('ignores a relative value, as Nix does', () => {
    expect(nixCacheDirectory({ NIX_CACHE_HOME: 'cache', XDG_CACHE_HOME: 'xdg' }, home)).toBe('/Users/alice/.cache/nix');
  });
});

describe('TRUSTED_USERS_QUERIES', () => {
  it('turn nix-command on for themselves, because a default Nix install refuses both spellings without it', () => {
    for (const query of TRUSTED_USERS_QUERIES) {
      expect(query.slice(0, 2)).toEqual(['--extra-experimental-features', 'nix-command']);
    }
    expect(TRUSTED_USERS_QUERIES.map(query => query.slice(2).join(' '))).toEqual([
      'config show trusted-users',
      'show-config',
    ]);
  });
});

describe('isTrustedNixUser', () => {
  it('matches a name, a group the user is in, and the everyone wildcard', () => {
    expect(isTrustedNixUser(['root', 'alice'], 'alice', [])).toBe(true);
    expect(isTrustedNixUser(['root', '@admin'], 'alice', ['staff', 'admin'])).toBe(true);
    expect(isTrustedNixUser(['*'], 'alice', [])).toBe(true);
  });

  it('does not match another user, a group the user is not in, or a group name used as a user', () => {
    expect(isTrustedNixUser(['root', 'bob'], 'alice', ['admin'])).toBe(false);
    expect(isTrustedNixUser(['@wheel'], 'alice', ['admin'])).toBe(false);
    expect(isTrustedNixUser(['admin'], 'alice', ['admin'])).toBe(false);
  });
});

describe('detectNixDaemonAccess', () => {
  it('grants the daemon socket and cache folder to a user who is not trusted', async () => {
    await expect(detectNixDaemonAccess(probe())).resolves.toEqual({
      sockets: NIX_DAEMON_SOCKETS,
      cacheDirectory: '/Users/alice/.cache/nix',
    });
  });

  it('grants nothing to a user named in trusted-users', async () => {
    await expect(detectNixDaemonAccess(probe({ trustedUsers: async () => ['root', 'alice'] }))).resolves.toBeNull();
  });

  it('grants nothing to a member of a trusted group', async () => {
    const trusted = probe({ trustedUsers: async () => ['root', '@staff'] });
    await expect(detectNixDaemonAccess(trusted)).resolves.toBeNull();
  });

  it('grants the socket when the user is in none of the trusted groups', async () => {
    const untrusted = probe({ trustedUsers: async () => ['root', '@wheel'] });
    await expect(detectNixDaemonAccess(untrusted)).resolves.not.toBeNull();
  });

  it('grants nothing when Nix is missing or the query failed', async () => {
    await expect(detectNixDaemonAccess(probe({ trustedUsers: async () => null }))).resolves.toBeNull();
  });

  it('grants nothing when a trusted group is named and the user groups cannot be read', async () => {
    const unreadable = probe({ trustedUsers: async () => ['@admin'], groups: async () => null });
    await expect(detectNixDaemonAccess(unreadable)).resolves.toBeNull();
  });

  it('does not read groups when no group is named', async () => {
    let asked = false;
    const spy = probe({
      groups: async () => {
        asked = true;
        return null;
      },
    });
    await expect(detectNixDaemonAccess(spy)).resolves.not.toBeNull();
    expect(asked).toBe(false);
  });
});
