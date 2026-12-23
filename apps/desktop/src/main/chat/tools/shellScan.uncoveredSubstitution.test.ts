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

describe('shell scan: substitution text no node, quote, comment or escape covers', () => {
  let project: string;

  beforeAll(async () => {
    project = await realpath(await mkdtemp(join(tmpdir(), 'b4m-shell-uncovered-')));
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
    // The right side of a regex match.
    '[[ a =~ `k1` ]]',
    '[[ a =~ <(k1) ]]',
    '[[ a =~ >(k1) ]]',
    '[[ a =~ x`k1`y ]]',
    // A pattern group in a conditional.
    '[[ a == @(`k1`) ]]',
    '[[ a == @(<(k1)) ]]',
    // A tab-stripping here-doc body.
    'y=a; cat <<-E\n${y%%<(k1)}\nE',
    // A parameter-expansion operand.
    'y=a; echo ${y#$(k1)}',
    'y=a; echo ${y%%`k1`}',
    'y=a; echo ${y:-`k1`}',
    'y=a; git commit -m "${y%$(k1)}"',
    // Inside a substitution, whose content is checked like any other text.
    'echo $([[ a =~ <(k1) ]])',
    'echo "$([[ a =~ `k1` ]])"',
    'echo `[[ a =~ <(k1) ]]`',
    'y=ab; echo $(echo ${y#$(k1)})',
    'y=ab; echo "$(echo ${y#$(k1)})"',
    'y=ab; x=$(echo "${y%%`k1`}")',
    'y=ab; x="$(echo "${y%%`k1`}")"',
    'cat <(echo ${y#$(k1)})',
    // A `$((` the parse does not read as arithmetic.
    'y=ab; echo ${y#$((k1) )}',
    'y=ab; echo "${y#$((k1) )}"',
    // Single quotes inside double quotes are not quoting for the word operators.
    `echo "\${y:-'$(k1)'}"`,
    `echo "\${y-'$(k1)'}"`,
    `y=; echo "\${y+'$(k1)'}"`,
    `git commit -m "\${x:-'$(k1)'}"`,
    `echo "\${y/a/'$(k1)'}"`,
    `echo "\${y#'$(k1)'}"`,
    'echo "${y:-\'`k1`\'}"',
    // A backslash inside backticks is removed before the inner shell reads the text.
    'x=`echo "\\$(k1)"`',
    'echo "`echo "\\$(k1)"`"',
    'echo "`echo "\\\\\\$(k1)"`"',
    "x=`echo '\\$(k1)'`",
    // A backtick written inside a backtick substitution ends it for bash, so quotes there do not cover text.
    'echo "`echo "`echo \'$(k1)\'`"`"',
    'echo "`echo "`echo \'`k1`\'`"`"',
    'echo "`echo "`echo ${y:-\'$(k1)\'}`"`"',
    "echo `k0 \\\\\\''$(k1)''\\\\'`",
    "echo \"`k0 \\\\\\''$(k1)''\\\\'`\"",
    // A comment inside backticks ends at the next backtick for bash.
    'echo `: #`; k1\n: `',
    'x=`: # `; k1\n: `',
    'echo `echo $(: #`; k1\n)`',
    // A nested backtick substitution.
    'echo `echo \\`k1\\``',
    // A backslash ending a covered node does not hide the text after it.
    "echo 'a\\'; echo ${y#`k1`}",
  ];

  it.each(refused)('does not call the script fully read: %j', async command => {
    expect(scanNotFullyRead(await scan(command))).toBe(true);
  });

  it.each(['[[ a =~ `k1` ]]', 'y=a; cat <<-E\n${y%%<(k1)}\nE', 'y=a; echo ${y#$(k1)}'])(
    'asks in Approve for me and Full access: %j',
    async command => {
      expect(await asks(command)).toBe(true);
    }
  );

  const readable = [
    "echo '`x`'",
    "echo 'a $(b) <(c)'",
    'echo hi # $(x) `y`',
    "cat <<'E'\n$(x) `y`\nE",
    'cat <<"E"\n$(x) `y`\nE',
    'cat <<\\E\n$(x) `y`\nE',
    'echo \\`x\\` "\\$(y)"',
    'echo $((1 + 2))',
    "awk '{print $(NF)}' f",
    '[[ a =~ ^a(b|c)$ ]]',
    'echo "a (b)"',
    'y=a; echo ${y#a} ${HOME%/}',
    'echo $(echo $((1 + 2)))',
    "cat <<-'E'\n`x` $(y)\nE",
  ];

  it.each(readable)('still reads an ordinary command: %j', async command => {
    expect(scanNotFullyRead(await scan(command))).toBe(false);
  });

  it('still lists the command of a substitution the parse breaks down', async () => {
    const result = await scan('echo "$(k1)" `k2`');
    expect(result?.commands.map(entry => entry.words)).toEqual(expect.arrayContaining(['k1', 'k2']));
  });
});
