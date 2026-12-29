import { mkdir, mkdtemp, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';

const walked = vi.hoisted(() => ({ reads: 0 }));

// Each folder read is slowed so a walk over the fixture outlasts the deadline by a wide margin.
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const readdir = (async (...args: Parameters<typeof actual.readdir>) => {
    walked.reads++;
    await new Promise(resolve => setTimeout(resolve, 5));
    return actual.readdir(...args);
  }) as typeof actual.readdir;
  return { ...actual, readdir, default: { ...actual, readdir } };
});

const { scanShell } = await import('./shellScan');

describe('a scan past its deadline', () => {
  let root: string;

  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'b4m-scan-deadline-')));
    for (let index = 0; index < 400; index++) await mkdir(join(root, 'tree', `d${index}`), { recursive: true });
  });

  it('stops walking once it has answered', async () => {
    await scanShell('true', root, [root]);
    const started = Date.now();
    // The walk alone takes over 2 s; the deadline leaves room for the scan to reach it under load.
    await expect(scanShell('cp -r tree out', root, [root], 250)).rejects.toThrow('deadline');
    expect(Date.now() - started).toBeLessThan(1000);
    const atExpiry = walked.reads;
    expect(atExpiry).toBeGreaterThan(0);
    let longest = 0;
    let last = Date.now();
    const until = last + 100;
    while (Date.now() < until) {
      await new Promise(resolve => setTimeout(resolve, 0));
      const now = Date.now();
      longest = Math.max(longest, now - last);
      last = now;
    }
    expect(walked.reads - atExpiry).toBeLessThanOrEqual(1);
    expect(longest).toBeLessThan(50);
  });

  it('rejects even when the walk never yields to a timer', async () => {
    const script = 'true && '.repeat(200) + 'true';
    expect(await scanShell(script, root, [root], 60_000)).not.toBeNull();
    // Each read of the clock moves it on a second, so the deadline passes a minute of reads in, mid-walk.
    let clock = 0;
    const now = vi.spyOn(performance, 'now').mockImplementation(() => (clock += 1000));
    try {
      await expect(scanShell(script, root, [root], 60_000)).rejects.toThrow('deadline');
      // The walk stops there too, rather than reading the rest of the list first.
      expect(now.mock.calls.length).toBeLessThan(400);
    } finally {
      now.mockRestore();
    }
  });

  it('reads a long brace word in one pass', async () => {
    const started = Date.now();
    await scanShell(`a{${','.repeat(16000)}`, root, [root]);
    expect(Date.now() - started).toBeLessThan(150);
    expect((await scanShell('C{D,}PATH=x ls', root, [root]))?.unread).toBe(true);
  });
});
