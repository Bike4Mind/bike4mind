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

describe('shell scan: process substitution in command-name position or an assignment value', () => {
  let project: string;

  beforeAll(async () => {
    project = await realpath(await mkdtemp(join(tmpdir(), 'b4m-shell-process-substitution-')));
  });

  afterAll(async () => {
    await rm(project, { recursive: true, force: true });
  });

  const scan = (command: string) => scanShell(command, project, [project]);

  const listed = async (command: string): Promise<string[]> =>
    (await scan(command))?.commands.map(entry => entry.words) ?? [];

  const asks = async (command: string): Promise<boolean> => {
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
    return !runsCheckedInAuto(approval) && !runsCheckedInFull(approval);
  };

  it.each([
    ['<(k1)', ['k1']],
    ['>(k1)', ['k1']],
    ['k0; <(k1;k2)', ['k1', 'k2']],
    ['<(k1) a b', ['k1']],
    ['k0 | <(k1)', ['k1']],
    ['x=a <(k1)', ['k1']],
    ['<(<(k1))', ['k1']],
    ['<(k1)a', ['k1']],
    ['<(k1)<(k2)', ['k1', 'k2']],
  ])('lists the commands of a substitution in command-name position: %j', async (command, inner) => {
    expect(await listed(command)).toEqual(expect.arrayContaining(inner));
  });

  it('lists a nested substitution once', async () => {
    expect((await listed('<(<(k1))')).filter(words => words === 'k1')).toHaveLength(1);
  });

  const glued = [
    'x=a<(k1)',
    'x=a>(k1)',
    'x="a"<(k1)',
    'x=a<(k1) k0',
    'x=a<(k1) k0 b',
    'x[0]=a<(k1)',
    'x+=a<(k1)',
    'x=a<(k1)<(k2)',
    'x=a<(k1) >f',
    'k0; x=a<(k1)',
    'x=a<(k1)b k0',
  ];

  it.each(glued)('lists the commands of a substitution glued to an assignment value: %j', async command => {
    expect(await listed(command)).toContain('k1');
  });

  it.each(glued)('does not call a substitution glued to an assignment value fully read: %j', async command => {
    expect(scanNotFullyRead(await scan(command))).toBe(true);
  });

  it.each(['x=a<(k1)', 'x=a<(k1) k0', 'x="a"<(k1)'])('asks in Approve for me and Full access: %j', async command => {
    expect(await asks(command)).toBe(true);
  });

  it.each([
    'x=<(k1)',
    'declare x=a<(k1)',
    'local x=a<(k1)',
    'f(){ local x=a<(k1); }',
    'export x=a<(k1)',
    'readonly x=a<(k1)',
    'typeset x=a<(k1)',
    'x=(a <(k1))',
    'x=(a b<(k1))',
    'x=(<(k1))',
    'declare -a x=(a <(k1))',
    'x+=(a <(k1))',
  ])('lists the commands of a substitution in a declaration or array value: %j', async command => {
    expect(await listed(command)).toContain('k1');
  });

  it.each(['k0 <(k1)', 'x=a <(k1)', 'diff <(k1) <(k2)'])(
    'does not flag a substitution that is not glued to an assignment: %j',
    async command => {
      expect(scanNotFullyRead(await scan(command))).toBe(false);
    }
  );
});
