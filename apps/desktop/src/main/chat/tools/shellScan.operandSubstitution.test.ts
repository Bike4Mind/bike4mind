import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { runsCheckedInAuto, runsCheckedInFull } from './shellApproval.testHelper';
import { scanNotFullyRead, scanShell } from './shellScan';
import { shellApproval } from './shellTools';

vi.mock('./userPath', async importOriginal => ({
  ...(await importOriginal<typeof import('./userPath')>()),
  resolveLoginShellVariables: async () => ({}),
  resolveUserPath: vi.fn(async () => process.env.PATH ?? ''),
}));

// Operators whose operand is text bash expands, and a substitution of each form in it.
const OPERATORS = ['#', '##', '%', '%%', ':-', '-', ':+', '+', ':=', ':?', '/', '//'];
const SUBSTITUTIONS = ['$(k1)', '`k1`', '<(k1)', '>(k1)'];

describe('shell scan: substitution inside a parameter-expansion operand', () => {
  let project: string;

  beforeAll(async () => {
    project = await realpath(await mkdtemp(join(tmpdir(), 'b4m-shell-operand-')));
  });

  afterAll(async () => {
    await rm(project, { recursive: true, force: true });
  });

  const scan = (command: string) => scanShell(command, project, [project]);

  const decide = async (command: string): Promise<{ auto: boolean; full: boolean }> => {
    const approval = await shellApproval(
      'bash_execute',
      { command, cwd: project },
      {
        roots: [project],
        workingDirectory: project,
        signal: new AbortController().signal,
        protectedPaths: [],
        uncoverablePaths: [],
      }
    );
    return { auto: runsCheckedInAuto(approval), full: runsCheckedInFull(approval) };
  };

  const operandCases = OPERATORS.flatMap(operator =>
    SUBSTITUTIONS.flatMap(substitution => [
      `y=a; echo \${y${operator}${substitution}}`,
      `y=a; echo "\${y${operator}${substitution}}"`,
    ])
  );

  // The parse breaks some operands down, and the scan then lists the inner command; every other one is not fully read.
  it.each(operandCases)('never leaves the substituted command out of sight: %s', async command => {
    const result = await scan(command);
    expect(result).not.toBeNull();
    const listed = result?.commands.some(entry => entry.words === 'k1') ?? false;
    expect(listed || scanNotFullyRead(result)).toBe(true);
  });

  it.each(['y=a; echo ${y#$(k1)}', 'y=a; echo ${y%%`k1`}', 'y=a; echo ${y:-`k1`}', 'y=a; echo "${y%$(k1)}"'])(
    'does not call the script fully read: %s',
    async command => {
      expect(scanNotFullyRead(await scan(command))).toBe(true);
    }
  );

  it.each(['y=a; echo ${y#$(k1)}', 'y=a; echo ${y%%`k1`}', 'y=a; git commit -m "${y%$(k1)}"', 'y=a; echo ${y:-`k1`}'])(
    'asks in Approve for me and Full access: %s',
    async command => {
      expect(await decide(command)).toEqual({ auto: false, full: false });
    }
  );

  it('finds a substitution inside an expansion that is itself inside an operand', async () => {
    expect(scanNotFullyRead(await scan('y=a; echo ${y:-${y#$(k1)}}'))).toBe(true);
  });

  it.each([
    'y=a; echo ${y#a}',
    'echo ${HOME%/}',
    'y=a; echo "${y##a*}"',
    'y=a; echo ${y:-fallback}',
    'y=a; echo ${y//a/b}',
  ])('still reads an expansion with no substitution: %s', async command => {
    expect(scanNotFullyRead(await scan(command))).toBe(false);
  });

  it('still lists the command of a substitution the parse does break down', async () => {
    const result = await scan('echo ${y:-$(k1)}');
    expect(result?.commands.map(entry => entry.words)).toContain('k1');
  });
});
