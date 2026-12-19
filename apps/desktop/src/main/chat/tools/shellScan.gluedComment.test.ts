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
    'cat <(pwd # note\n)',
    'k0 <(: #)`k1`\n)',
    'k0 >(: #)`k1`\n)',
    'echo $(k0 <(: #)`k1`\n)',
    'while read l; do :; done < <(: # c\n)',
    '[ a ]# ; k1',
    'a=( x )# ; k1',
    'a=()# ; k1',
    'a+=( x )# ; k1',
    'declare -a a=( x )# ; k1',
    'local a=( x )# ; k1',
    '{# ; k1\n:; }',
    '(( <(: # `k1`\n) ))',
    'a=( <(: #) `k1`\n) )',
    'declare -a a=( <(: #) `k1`\n) )',
    'echo $(( a[$(: #]); k1\n)] ))',
    '[[ <(: #) `k1`\n) ]]',
    'case x in <(: \n#) `k1`\n)) :;; esac',
    'echo ${#a[<(: #)]}; k1\n)]}',
    'x=${a[$(: \n#]} `k1`\n)]}',
    'a[1 #$(k1)\n]=2',
    'a[1 # ]; k1\n]=1',
    '\uFEFF#`k1`',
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
    'echo $(: # c\n)',
    'echo "$(: # c\n)"',
    'x=$(: # c\n)',
    ': ;# c',
    '( # c\n : )',
    'case x in a) :;; # c\n b) :;; esac',
    'case x in # c\n a) :;; esac',
    'if true; then # c\n pwd; fi',
    'f() { # c\n pwd; }',
    'echo a | # c\n cat',
    'echo "$(\n# c\npwd)"',
    'x=$(pwd # c\n)',
    '# first line\npwd',
    'echo $(pwd;  # note\n)',
    'echo $(pwd\n# note\n)',
    'echo $(pwd;\t# note\n)',
    'echo $(pwd\n\t# note\n)',
    'echo $(pwd; # note\n)',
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

  it('does not change what an array literal scans as when it holds a comment', async () => {
    const withComment = await scan('a=( x # c\n y )');
    const without = await scan('a=( x\n y )');
    expect(withComment === null ? null : scanNotFullyRead(withComment)).toBe(
      without === null ? null : scanNotFullyRead(without)
    );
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
