import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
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

// A `#` inside a `${ }` operand has no comment node in the parse; the operand-substitution rule reads those.
describe('shell scan: a comment glued to the word before it inside a substitution', () => {
  let project: string;

  beforeAll(async () => {
    project = await realpath(await mkdtemp(join(tmpdir(), 'b4m-shell-glued-comment-')));
  });

  afterAll(async () => {
    await rm(project, { recursive: true, force: true });
  });

  const scan = (command: string) => scanShell(command, project, [project]);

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

  const refused = [
    ':\r# $(k1)',
    ':\v# $(k1)',
    ':\f# $(k1)',
    'echo $(( 1 # `k1`\n))',
    'x=$(:;# ); k1\n)',
    'echo $(:;# ); k1\n)',
    'echo `echo $(:;# ); k1\n)`',
    'k0 <(:;# ); k1\n)',
    'x=$(:&# ); k1\n)',
    'echo $(:&# ); k1\n)',
    'k0 <(:&# ); k1\n)',
    'x=$(:|# ); k1\n)',
    'echo $(:|# ); k1\n)',
    'x=$(:&&# ); k1\n)',
    'echo $(:&&# ); k1\n)',
    'x=$(:;;# ); k1\n)',
    'echo $(:;;# ); k1\n)',
    'echo $((:)# ); k1\n)',
    'echo $(# ); k1\n)',
    'echo $(:;\r# ); k1\n)',
    'echo $(:;\v# ); k1\n)',
    'echo $(:;\f# ); k1\n)',
    'k0 <(# ); k1\n)',
    'echo $( (:)# ); k1\n)',
    'k0 <( (:)# ); k1\n)',
    'echo "$(:;# ); k1\n)"',
    'echo "$(echo a;# )"',
    'echo $(echo a;# note\n)',
  ];

  const readable = [
    'echo $(pwd;  # note\n)',
    'echo $(pwd\n# note\n)',
    'echo $(pwd;\t# note\n)',
    'echo $(pwd\n\t# note\n)',
    'echo $(pwd; # note\n)',
    'cat <(pwd # note\n)',
    'echo hi # note',
    'echo $(echo "a;#b")',
    "echo $(echo 'a;# )')",
    'echo $(echo a#b)',
    'ls',
  ];

  it.each(refused)('does not read %j as fully read', async command => {
    const result = await scan(command);
    expect(result === null || scanNotFullyRead(result)).toBe(true);
    expect(await asks(command)).toBe(true);
  });

  it.each(readable.filter(command => !/;#|&&#/.test(command) || !command.startsWith('echo hi')))(
    'keeps %j readable',
    async command => {
      const result = await scan(command);
      expect(result).not.toBeNull();
      expect(scanNotFullyRead(result as NonNullable<typeof result>)).toBe(false);
    }
  );

  it.each(['echo hi;# note', 'echo hi;# note )'])('keeps a top-level glued comment %j readable', async command => {
    const result = await scan(command);
    expect(result).not.toBeNull();
    expect(scanNotFullyRead(result as NonNullable<typeof result>)).toBe(false);
  });

  const bash32 = '/bin/bash';
  const real = process.platform === 'darwin' && existsSync(bash32);

  it.runIf(real)('runs the reproducer in /bin/bash only when the # is glued', () => {
    // A syntax error ends the run non-zero either way; only whether the stub ran matters.
    const stub = (script: string): string => {
      const run = spawnSync(bash32, ['-c', `k1() { echo ran; }\n${script}`], { encoding: 'utf8' });
      return run.stdout;
    };
    expect(stub('x=$(:;# ); k1\n)')).toContain('ran');
    expect(stub('x=$(:; # ); k1\n)')).not.toContain('ran');
  });
});
