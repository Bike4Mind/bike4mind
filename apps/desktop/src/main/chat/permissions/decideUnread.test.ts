import { describe, expect, it, vi } from 'vitest';
import { scanShell } from '../tools/shellScan';
import { placeUnread } from './decideUnread';

vi.mock('../tools/userPath', async importOriginal => ({
  ...(await importOriginal<typeof import('../tools/userPath')>()),
  resolveLoginShellVariables: async () => ({}),
  resolveUserPath: vi.fn(async () => process.env.PATH ?? ''),
}));

const ROOT = process.cwd();
const BOTH = { unfollowable: true, gitUnlisted: true };

async function placed(command: string, stops = BOTH): Promise<readonly (string | null)[] | null> {
  return placeUnread(await scanShell(command, ROOT, [ROOT]), stops);
}

describe('placeUnread', () => {
  it('holds an unread sub-command on itself and leaves the readable ones alone', async () => {
    expect(await placed('ls; rm "$f"; pnpm test', { ...BOTH, gitUnlisted: false })).toEqual([
      null,
      'unverifiable',
      null,
    ]);
  });

  it('holds a redirected statement together with the command it wraps', async () => {
    const stops = { unfollowable: true, gitUnlisted: false };
    expect(await placed('ls "$d/src" 2>/dev/null | head -3', stops)).toEqual(['unverifiable', 'unverifiable', null]);
  });

  it('holds the whole call when the unread part is not one program with a plain name', async () => {
    expect(await placed('$CMD foo; ls')).toBeNull();
    expect(await placed('cd "$d" && ls')).toBeNull();
    expect(await placed('export A=1; cat "$f"')).toBeNull();
  });

  it('holds the whole call when the scan has nothing to pin the stop on', async () => {
    expect(placeUnread(null, BOTH)).toBeNull();
    expect(await placed('ls', BOTH)).toBeNull();
  });
});
