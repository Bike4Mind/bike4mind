import { isInstalledAppRunnable } from '@bike4mind/common';
import { describe, expect, it } from 'vitest';
import type { PrivateFile } from '../privateFile';
import { InstallCache } from './installCache';
import { appId, installRecord, REVOKED_STATUS } from './__tests__/support';

const HASH = `sha256:${'a'.repeat(64)}`;

function memoryFile(initial: string | null = null): PrivateFile & { contents: string | null } {
  const file = {
    contents: initial,
    read: async () => file.contents,
    write: async (contents: string) => {
      file.contents = contents;
    },
  };
  return file;
}

describe('InstallCache', () => {
  it('reads each record tolerantly: unknown capability kinds and states are listed, never runnable', async () => {
    const cache = new InstallCache(memoryFile());
    await cache.replace('scope-a', [
      installRecord('app-one', HASH),
      installRecord('app-two', HASH, {
        grants: [
          {
            capability: { kind: 'teleport' },
            granted_at: '2026-12-01T00:00:00.000Z',
            granted_by: { kind: 'system' },
            bundle_hash: HASH,
          },
        ],
      }),
      installRecord('app-three', HASH, { status: { state: 'hibernating' } }),
    ]);

    const [one, two, three] = cache.list('scope-a');
    expect(isInstalledAppRunnable(one)).toBe(true);
    expect(two).toMatchObject({ compatibility: 'unsupported', app_id: 'app-two', state: 'active' });
    expect(isInstalledAppRunnable(two)).toBe(false);
    expect(three).toMatchObject({ compatibility: 'unsupported', app_id: 'app-three', state: 'unknown' });
    expect(isInstalledAppRunnable(three)).toBe(false);
  });

  it('asks for local removal once per revoked app, and for apps that vanished', async () => {
    const cache = new InstallCache(memoryFile());
    await cache.replace('scope-a', [installRecord('app-one', HASH), installRecord('app-two', HASH)]);

    const first = await cache.replace('scope-a', [installRecord('app-one', HASH, { status: REVOKED_STATUS })]);
    expect(first.sort()).toEqual(['app-one', 'app-two']);
    await cache.markRemoved('scope-a', appId('app-one'));

    expect(await cache.replace('scope-a', [installRecord('app-one', HASH, { status: REVOKED_STATUS })])).toEqual([]);
  });

  it("never shows or compares another account's records", async () => {
    const cache = new InstallCache(memoryFile());
    await cache.replace('scope-a', [installRecord('app-one', HASH)]);

    expect(cache.list('scope-b')).toEqual([]);
    expect(cache.find('scope-b', appId('app-one'))).toBeUndefined();
    // Switching account is not app-one vanishing: nothing of scope A is removed.
    expect(await cache.replace('scope-b', [])).toEqual([]);
  });

  it('survives a restart, re-reading the raw records', async () => {
    const file = memoryFile();
    await new InstallCache(file).replace('scope-a', [installRecord('app-one', HASH)]);
    const reloaded = new InstallCache(file);
    await reloaded.load();
    expect(reloaded.find('scope-a', appId('app-one'))).toMatchObject({ compatibility: 'supported' });

    const corrupt = new InstallCache(memoryFile('{not json'));
    await corrupt.load();
    expect(corrupt.list('scope-a')).toEqual([]);
  });
});
