import { describe, expect, it, vi } from 'vitest';
import type { SshAliasDescription } from '@shared/hostConnection';
import { createAliasDescriber } from './aliasDescriber';

const described = (alias: string): SshAliasDescription => ({
  alias,
  hostname: `${alias}.example.com`,
  user: 'u',
  port: 22,
});

function setup(aliases: string[], overrides: { describe?: (alias: string) => Promise<SshAliasDescription> } = {}) {
  const clock = { now: 0 };
  const describe = vi.fn(overrides.describe ?? (async (alias: string) => described(alias)));
  const { describeAll: run, describeOne } = createAliasDescriber({
    aliases: async () => aliases,
    describe,
    log: () => undefined,
    ttlMs: 1000,
    concurrency: 2,
    now: () => clock.now,
  });
  return { run, describeOne, describe, clock, aliases };
}

describe('alias describer', () => {
  it('describes one destination through the same cache', async () => {
    const { run, describeOne, describe } = setup(['a', 'b']);
    await run();
    expect(await describeOne('a')).toEqual(described('a'));
    expect(await describeOne('dev@example-host')).toEqual(described('dev@example-host'));
    expect(describe.mock.calls.map(([alias]) => alias)).toEqual(['a', 'b', 'dev@example-host']);
  });

  it('describes every alias in file order, once per cache lifetime', async () => {
    const { run, describe, clock } = setup(['a', 'b', 'c']);
    expect((await run()).map(entry => entry.alias)).toEqual(['a', 'b', 'c']);
    await run();
    expect(describe).toHaveBeenCalledTimes(3);
    clock.now = 1001;
    await run();
    expect(describe).toHaveBeenCalledTimes(6);
  });

  it('runs at most the allowed number of resolutions at once', async () => {
    let running = 0;
    let peak = 0;
    const { run } = setup(['a', 'b', 'c', 'd', 'e'], {
      describe: async alias => {
        running += 1;
        peak = Math.max(peak, running);
        await new Promise(resolve => setTimeout(resolve, 1));
        running -= 1;
        return described(alias);
      },
    });
    await run();
    expect(peak).toBe(2);
  });

  it('leaves out an alias ssh cannot resolve and retries it on the next call', async () => {
    let fail = true;
    const { run, describe } = setup(['a', 'b'], {
      describe: async alias => {
        if (alias === 'b' && fail) throw new Error('bad config');
        return described(alias);
      },
    });
    expect((await run()).map(entry => entry.alias)).toEqual(['a']);
    fail = false;
    expect((await run()).map(entry => entry.alias)).toEqual(['a', 'b']);
    expect(describe).toHaveBeenCalledTimes(3);
  });
});
