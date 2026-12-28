import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listAffectedAccounts, replaySignupRisk } from './replaySignupRisk';

const policy = {
  enabled: true,
  version: 'synthetic',
  reducedAt: 4,
  reviewAt: 8,
  reducedFraction: 0.5,
  rules: [{ signal: 'ipSignups', comparison: 'gte', threshold: 2, weight: 4, missing: 'review', missingWeight: 0 }],
};

describe('signup risk replay', () => {
  it('reports cohort band counts and missing evidence without outputting observations or policy', () => {
    const sample = (cohort: string, signals: Record<string, unknown>) => ({ cohort, signals, signupCredits: 10 });
    expect(
      replaySignupRisk({
        policy,
        samples: [
          sample('legitimate', { ipSignups: 0 }),
          sample('suspected', { ipSignups: 3 }),
          sample('suspected', {}),
        ],
      })
    ).toEqual({
      legitimate: { samples: 1, full: 1, reduced: 0, review: 0, missingObservations: 0 },
      suspected: { samples: 2, full: 0, reduced: 1, review: 1, missingObservations: 1 },
    });
  });

  it('refuses disabled policies, malformed observations, and unlabeled samples', () => {
    expect(() =>
      replaySignupRisk({
        policy: { enabled: false },
        samples: [{ cohort: 'legitimate', signals: {}, signupCredits: 10 }],
      })
    ).toThrow('enabled policy');
    expect(() => replaySignupRisk({ policy, samples: [{ signals: {}, signupCredits: 10 }] })).toThrow(
      'Invalid replay input'
    );
    expect(() =>
      replaySignupRisk({ policy, samples: [{ cohort: 'legitimate', signals: { arbitrary: true }, signupCredits: 10 }] })
    ).toThrow('Invalid replay input');
  });
});

const twoSignalPolicy = {
  enabled: true,
  version: 'synthetic-two-signal',
  reducedAt: 2,
  reviewAt: 4,
  reducedFraction: 0.5,
  rules: [
    { signal: 'torExit', comparison: 'eq', threshold: 1, weight: 2, missing: 'score', missingWeight: 0 },
    {
      signal: 'usernamePatternSignups',
      comparison: 'gte',
      threshold: 5,
      weight: 2,
      missing: 'score',
      missingWeight: 0,
    },
  ],
};
const accountId = (n: number) => n.toString(16).padStart(24, '0');
const identified = (n: number, signals: Record<string, unknown>, cohort = 'legitimate') => ({
  accountId: accountId(n),
  cohort,
  signals,
  signupCredits: 10,
});

describe('torExit and usernamePatternSignups', () => {
  it.each([
    ['neither', { torExit: false, usernamePatternSignups: 0 }, 'full', []],
    ['a count under the threshold', { torExit: false, usernamePatternSignups: 4 }, 'full', []],
    ['torExit alone', { torExit: true, usernamePatternSignups: 0 }, 'reduced', ['torExit']],
    ['the pattern alone', { torExit: false, usernamePatternSignups: 5 }, 'reduced', ['usernamePatternSignups']],
    ['both', { torExit: true, usernamePatternSignups: 5 }, 'review', ['torExit', 'usernamePatternSignups']],
    ['both unknown', { torExit: null, usernamePatternSignups: null }, 'full', []],
  ])('replays %s', (_name, signals, band, scored) => {
    const input = { policy: twoSignalPolicy, samples: [identified(1, signals)] };
    expect(replaySignupRisk(input).legitimate).toMatchObject({ samples: 1, [band]: 1 });
    expect(listAffectedAccounts(input).map(account => [account.band, account.signals])).toEqual(
      band === 'full' ? [] : [[band, scored]]
    );
  });
});

describe('listAffectedAccounts', () => {
  it('lists reduced and held accounts of both cohorts with signal names, never observed values', () => {
    const samples = [
      identified(1, { torExit: true, usernamePatternSignups: 0 }),
      identified(2, { torExit: true, usernamePatternSignups: 9 }, 'suspected'),
      identified(3, { torExit: false, usernamePatternSignups: 0 }),
      identified(4, { torExit: true }),
    ];
    expect(listAffectedAccounts({ policy: twoSignalPolicy, samples })).toEqual([
      { accountId: accountId(1), cohort: 'legitimate', band: 'reduced', signals: ['torExit'], missing: [] },
      {
        accountId: accountId(2),
        cohort: 'suspected',
        band: 'review',
        signals: ['torExit', 'usernamePatternSignups'],
        missing: [],
      },
      {
        accountId: accountId(4),
        cohort: 'legitimate',
        band: 'reduced',
        signals: ['torExit'],
        missing: ['usernamePatternSignups'],
      },
    ]);
  });

  it('names the missing signal when that alone holds the account', () => {
    expect(listAffectedAccounts({ policy, samples: [identified(1, {})] })).toEqual([
      { accountId: accountId(1), cohort: 'legitimate', band: 'review', signals: [], missing: ['ipSignups'] },
    ]);
  });

  it('leaves out a matched signal the policy weights 0', () => {
    const [torExit, pattern] = twoSignalPolicy.rules;
    const weightless = { ...twoSignalPolicy, rules: [{ ...torExit, weight: 0 }, pattern] };
    const [account] = listAffectedAccounts({
      policy: weightless,
      samples: [identified(1, { torExit: true, usernamePatternSignups: 5 })],
    });
    expect(account).toMatchObject({ band: 'reduced', signals: ['usernamePatternSignups'] });
  });

  it('refuses input that is not fully identified, or identified by anything but an account id', () => {
    const { accountId: _omitted, ...unidentified } = identified(2, { torExit: false });
    expect(() =>
      listAffectedAccounts({ policy: twoSignalPolicy, samples: [identified(1, { torExit: true }), unidentified] })
    ).toThrow('--include-account-ids');
    expect(() =>
      listAffectedAccounts({ policy, samples: [{ ...identified(1, {}), accountId: 'synthetic@example.test' }] })
    ).toThrow('Invalid replay input');
  });
});

describe('replay command', () => {
  const run = promisify(execFile);
  const script = join(import.meta.dirname, 'replaySignupRisk.ts');
  const replay = (...args: string[]) =>
    run('pnpm', ['exec', 'tsx', script, ...args], { cwd: join(import.meta.dirname, '..') });
  const input = { policy: twoSignalPolicy, samples: [identified(1, { torExit: true, usernamePatternSignups: 0 })] };
  let directory: string;
  let inputPath: string;
  let accountsPath: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'signup-risk-replay-'));
    inputPath = join(directory, 'input.json');
    accountsPath = join(directory, 'accounts.json');
    await writeFile(inputPath, JSON.stringify(input));
  });
  afterEach(() => rm(directory, { recursive: true, force: true }));

  it('writes the private list only when asked, never prints it and never overwrites it', async () => {
    const plain = await replay(inputPath);
    await expect(stat(accountsPath)).rejects.toThrow('ENOENT');

    const listed = await replay(inputPath, '--accounts-out', accountsPath);
    expect(listed.stdout).toBe(plain.stdout);
    expect(JSON.parse(listed.stdout)).toEqual(replaySignupRisk(input));
    expect(listed.stdout + listed.stderr).not.toContain(accountId(1));
    expect((await stat(accountsPath)).mode & 0o777).toBe(0o600);
    const written = await readFile(accountsPath, 'utf8');
    expect(JSON.parse(written)).toEqual(listAffectedAccounts(input));

    await expect(replay(inputPath, '--accounts-out', accountsPath)).rejects.toMatchObject({
      code: 1,
      stdout: '',
      stderr: expect.stringContaining('never overwritten'),
    });
    expect(await readFile(accountsPath, 'utf8')).toBe(written);
  }, 60_000);

  it.each([
    ['--accounts-out=', 'needs a file path'],
    ['--account-out=x', 'Invalid arguments'],
  ])('refuses %s instead of running without a list', async (flag, message) => {
    await expect(replay(inputPath, flag)).rejects.toMatchObject({
      code: 1,
      stdout: '',
      stderr: expect.stringContaining(message),
    });
  });
});
