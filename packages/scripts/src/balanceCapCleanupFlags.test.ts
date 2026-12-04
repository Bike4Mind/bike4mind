import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseBalanceCapCleanupFlags } from './balanceCapCleanupFlags';

describe('balance cap cleanup execution boundary', () => {
  it('rejects --apply before loading deployment resources without explicit prelaunch confirmation', () => {
    const result = spawnSync(
      process.execPath,
      ['--import', 'tsx', fileURLToPath(new URL('./balance-cap-cleanup.ts', import.meta.url)), '--apply'],
      {
        encoding: 'utf8',
        timeout: 20_000,
        env: {
          PATH: process.env.PATH,
          MONGODB_URI: 'mongodb://127.0.0.1:1/cleanup-boundary-test',
        },
      }
    );

    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('--confirm-prelaunch');
  });
});

describe('balance cap cleanup flags', () => {
  it('defaults to a dry run', () => {
    expect(parseBalanceCapCleanupFlags([])).toEqual({ apply: false });
  });

  it('allows explicitly confirmed prelaunch application', () => {
    expect(parseBalanceCapCleanupFlags(['--apply', '--confirm-prelaunch'])).toEqual({ apply: true });
  });

  it('requires prelaunch confirmation for writes', () => {
    expect(() => parseBalanceCapCleanupFlags(['--apply'])).toThrow('--confirm-prelaunch');
  });

  it.each([['--apply=true'], ['--apply', 'true'], ['--unknown']])(
    'rejects malformed or unknown flags: %s',
    (...args) => {
      expect(() => parseBalanceCapCleanupFlags(args)).toThrow();
    }
  );
});
