import { spawnSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { acquireInstallLock, INSTALL_LOCK_STALE_MS, InstallLockHeldError } from './installLock';

let directory: string;
let path: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'b4m-lock-'));
  path = join(directory, 'install.lock');
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

const record = (pid: number, startedAt = Date.now()) => JSON.stringify({ pid, token: 'other', startedAt });
const deadPid = () => spawnSync(process.execPath, ['-e', '0']).pid;

describe('acquireInstallLock', () => {
  it('creates the lock with its record and removes it on release', async () => {
    const lock = await acquireInstallLock(path, { token: 'mine', waitMs: 0 });
    expect(JSON.parse(await readFile(path, 'utf8'))).toMatchObject({ pid: process.pid, token: 'mine' });
    await lock.release();
    expect(await readdir(directory)).toEqual([]);
  });

  it('reports a live lock as held once the wait is over', async () => {
    const lock = await acquireInstallLock(path, { token: 'first', waitMs: 0 });
    const error = await acquireInstallLock(path, { token: 'second', waitMs: 0 }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(InstallLockHeldError);
    expect((error as InstallLockHeldError).holderPid).toBe(process.pid);
    await lock.release();
  });

  it('waits for a live lock to be released', async () => {
    const first = await acquireInstallLock(path, { token: 'first', waitMs: 0 });
    setTimeout(() => void first.release(), 150);
    const second = await acquireInstallLock(path, { token: 'second', waitMs: 5_000 });
    expect(JSON.parse(await readFile(path, 'utf8'))).toMatchObject({ token: 'second' });
    await second.release();
  });

  it('takes over a lock whose process is gone', async () => {
    await writeFile(path, record(deadPid()));
    const lock = await acquireInstallLock(path, { token: 'mine', waitMs: 0 });
    expect(JSON.parse(await readFile(path, 'utf8'))).toMatchObject({ token: 'mine' });
    await lock.release();
    expect(await readdir(directory)).toEqual([]);
  });

  it('takes over a live lock older than the stale age', async () => {
    await writeFile(path, record(process.pid, Date.now() - INSTALL_LOCK_STALE_MS - 1));
    const lock = await acquireInstallLock(path, { token: 'mine', waitMs: 0 });
    await lock.release();
  });

  it('waits on an unreadable lock while it is young, and takes it over once it is old', async () => {
    await writeFile(path, '{');
    await expect(acquireInstallLock(path, { token: 'mine', waitMs: 0 })).rejects.toBeInstanceOf(InstallLockHeldError);
    const old = new Date(Date.now() - 60_000);
    await utimes(path, old, old);
    const lock = await acquireInstallLock(path, { token: 'mine', waitMs: 0 });
    await lock.release();
  });

  it('leaves a lock alone on release once another installer has taken it', async () => {
    const lock = await acquireInstallLock(path, { token: 'mine', waitMs: 0 });
    const other = record(process.pid);
    await writeFile(path, other);
    await lock.release();
    expect(await readFile(path, 'utf8')).toBe(other);
  });
});
