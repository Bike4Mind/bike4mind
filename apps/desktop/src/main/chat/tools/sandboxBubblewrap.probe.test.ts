import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const spawn = vi.hoisted(() => ({ results: [] as unknown[] }));
vi.mock('node:child_process', async importOriginal => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawnSync: vi.fn(() => spawn.results.shift() ?? { status: 0, stderr: '' }),
}));

import { spawnSync } from 'node:child_process';
import { bubblewrapPath, resetBubblewrapProbe } from './sandboxBubblewrap';

let bin: string;
let warn: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  bin = await mkdtemp(join(tmpdir(), 'b4m-bwrap-probe-'));
  await writeFile(join(bin, 'bwrap'), '#!/bin/sh\n');
  await chmod(join(bin, 'bwrap'), 0o755);
  vi.stubEnv('PATH', `${bin}:${process.env.PATH ?? ''}`);
  spawn.results = [];
  vi.mocked(spawnSync).mockClear();
  resetBubblewrapProbe();
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  warn.mockRestore();
  resetBubblewrapProbe();
  await rm(bin, { recursive: true, force: true });
});

describe('the bubblewrap probe', () => {
  it('runs a command under both routes and remembers a pass', () => {
    expect(bubblewrapPath()).not.toBeNull();
    expect(vi.mocked(spawnSync)).toHaveBeenCalledTimes(2);

    bubblewrapPath();

    expect(vi.mocked(spawnSync)).toHaveBeenCalledTimes(2);
    expect(warn).not.toHaveBeenCalled();
  });

  it('logs why a refused route turned the sandbox off, and does not probe again', () => {
    spawn.results = [{ status: 1, stderr: 'bwrap: No permissions to create new namespace\nmore' }];

    expect(bubblewrapPath()).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain('No permissions to create new namespace');
    expect(String(warn.mock.calls[0]?.[0])).not.toContain('more');

    bubblewrapPath();

    expect(vi.mocked(spawnSync)).toHaveBeenCalledTimes(1);
  });

  it('logs a timeout, is off for a while, then probes again instead of staying off for the process', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-15T00:00:00Z'));
    spawn.results = [
      { status: null, stderr: '', error: Object.assign(new Error('spawnSync bwrap ETIMEDOUT'), { code: 'ETIMEDOUT' }) },
    ];

    expect(bubblewrapPath()).toBeNull();
    expect(String(warn.mock.calls[0]?.[0])).toContain('timed out');

    expect(bubblewrapPath()).toBeNull();
    expect(vi.mocked(spawnSync)).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-12-15T00:01:00Z'));

    expect(bubblewrapPath()).not.toBeNull();
    expect(vi.mocked(spawnSync)).toHaveBeenCalledTimes(3);
  });
});
