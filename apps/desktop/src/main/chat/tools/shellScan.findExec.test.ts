import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { networkReason } from './sandboxRouting';
import { runsCheckedInAuto, runsCheckedInFull } from './shellApproval.testHelper';
import { scanNotFullyRead, scanShell } from './shellScan';
import { shellApproval } from './shellTools';

vi.mock('./userPath', async importOriginal => ({
  ...(await importOriginal<typeof import('./userPath')>()),
  resolveLoginShellVariables: async () => ({}),
  resolveUserPath: vi.fn(async () => process.env.PATH ?? ''),
}));

let project: string;

beforeAll(async () => {
  project = await realpath(await mkdtemp(join(tmpdir(), 'b4m-shell-find-exec-')));
  await mkdir(join(project, 'src'));
  await writeFile(join(project, 'src', 'a.ts'), 'foo\n');
});

afterAll(async () => {
  await rm(project, { recursive: true, force: true });
});

const scan = (command: string) => scanShell(command, project, [project]);

const listed = async (command: string): Promise<string[]> =>
  (await scan(command))?.commands.map(entry => entry.words) ?? [];

const approve = (command: string) =>
  shellApproval(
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

describe('shell scan: programs find runs', () => {
  it.each([
    ['find . -exec k1 \\;', ['k1']],
    ["find . -exec k1 a ';'", ['k1 a']],
    ['find . -exec k1 {} +', ['k1 {}']],
    ['find . -execdir k1 {} \\;', ['k1 {}']],
    ['find . -ok k1 {} \\;', ['k1 {}']],
    ['find . -okdir k1 {} \\;', ['k1 {}']],
    ['find . -exec k1 {} \\; -exec k2 {} +', ['k1 {}', 'k2 {}']],
    ['find . -exec grep -q foo {} \\; -exec k1 {} \\;', ['k1 {}']],
    ['find . -exec env k1 {} \\;', ['env k1 {}']],
    ['command find . -exec k1 \\;', ['k1']],
    // `+` ends the action only straight after `{}`.
    ['find . -exec k1 + a \\;', ['k1 + a']],
    ['cd src && find . -exec k1 \\; | wc -l', ['k1']],
  ])('lists each program after the find itself: %s', async (command, programs) => {
    const words = await listed(command);
    const at = words.findIndex(entry => /^(command )?find /.test(entry));
    expect(at).toBeGreaterThanOrEqual(0);
    expect(words.slice(at + 1, at + 1 + programs.length)).toEqual(programs);
  });

  it.each([
    ['find . -exec npm publish \\;', 'publish'],
    ['find . -execdir npm publish \\;', 'publish'],
    ['find . -ok npm publish \\;', 'publish'],
    ['find . -okdir npm publish \\;', 'publish'],
    ['find . -exec grep -q foo {} \\; -exec npm publish \\;', 'publish'],
    ['find . -exec gh pr merge 1 \\;', 'pr-merge'],
    ['find . -exec jq -n env \\;', 'environment-dump'],
    ['find . -exec jq -n -f /dev/stdin \\;', 'environment-dump'],
    ['find . -exec jq -n -f - \\;', 'environment-dump'],
    ['find . -exec gh pr view 1 --json title --jq env \\;', 'environment-dump'],
    ['find . -exec gh pr view 1 --json title --jq /dev/stdin \\;', 'environment-dump'],
  ])('asks in every mode for what the program does: %s', async (command, code) => {
    const prompt = await approve(command);
    expect(prompt.stopCodes?.auto).toContain(code);
    expect(prompt.stopCodes?.full).toContain(code);
  });

  it('reports the effect of the program', async () => {
    expect((await approve('find . -exec git reset --hard \\;')).reasonCodes).toContain('discards-changes');
  });

  it('names the opaque form of a listed shell', async () => {
    const result = await scan("find . -exec sh -c 'k1' \\;");
    expect(result?.commands.at(-1)).toMatchObject({ words: "sh -c 'k1'", opaque: 'sh -c' });
  });

  it.each(['curl https://example.com', 'npm install', 'git fetch', 'gh pr merge 1', 'docker ps'])(
    'keeps the sandbox route of the xargs form: %s',
    async program => {
      for (const command of [`find . -exec ${program} {} +`, `find . | xargs ${program}`]) {
        const result = await scan(command);
        expect(result).not.toBeNull();
        expect(result && networkReason(result)).toBeNull();
      }
    }
  );

  it('still routes a program that sends data to the network', async () => {
    const result = await scan('find . -exec npm publish \\;');
    expect(result && networkReason(result)).not.toBeNull();
  });

  // A program that only reads adds no entry, so whatever covers the find still covers the call.
  it.each([
    "find . -name '*.ts' -exec grep -n foo {} +",
    "find . -name '*.ts' -exec grep -n env {} +",
    'find . -exec grep -n foo /dev/null {} +',
    'find . -exec wc -l {} \\;',
    'find . -exec head -5 {} \\;',
    'find . -exec ls -l {} +',
    'find . -type f -exec cat {} +',
    'find . -exec stat {} \\;',
    'find . -exec basename {} \\;',
    'find . -exec jq .name {} \\;',
    "find . -name '*.ts' -exec sed -n 1p {} +",
    "find . -name '*.ts' -exec grep -l foo {} \\; -exec wc -l {} \\;",
  ])('stays silent, with the find as its only part: %s', async command => {
    expect(await listed(command)).toEqual([command]);
    const prompt = await approve(command);
    expect(runsCheckedInAuto(prompt)).toBe(true);
    expect(runsCheckedInFull(prompt)).toBe(true);
  });

  it.each(['find . -name exec', "find . -name '*.ts' -print", "echo '-exec k1 ;'", "grep -r -- '-exec k1' src"])(
    'lists nothing more where find runs no program: %s',
    async command => {
      expect(await listed(command)).toEqual([command]);
    }
  );
});

describe('shell scan: parameter transforms', () => {
  it.each([
    "x='$(k1)'; echo ${x@P}",
    'x=a; echo "${x@P}"',
    'x=a; echo ${x[@]@P}',
    'x=a; echo ${x[0]@P}',
    'x=a; echo ${x[${y}]@P}',
    'x=a; echo ${!x@P}',
    'echo ${@@P}',
    'echo ${*@P}',
    'echo ${1@P}',
    'x=a; y=${x@P}',
    'x=a; echo ${y:-${x@P}}',
    'x=a; echo ${y#${x@P}}',
    'x=a; echo "\'${x@P}\'"',
    'x=a; echo `echo ${x@P}`',
    'x=a; echo `echo \\${x@P}`',
    'x=a; [[ a =~ ${x@P} ]]',
    'x=a; cat <<E\n${x@P}\nE',
    'x=a; cat <<E\n ${x@P}\nE',
  ])('does not call a script that evaluates a value fully read: %j', async command => {
    expect(scanNotFullyRead(await scan(command))).toBe(true);
    const prompt = await approve(command);
    expect(runsCheckedInAuto(prompt)).toBe(false);
    expect(runsCheckedInFull(prompt)).toBe(false);
  });

  it.each([
    ...['Q', 'U', 'u', 'L', 'E', 'A', 'a', 'K', 'k'].map(operator => `x=a; echo \${x@${operator}}`),
    'x=a; echo ${x#@P}',
    'x=a; echo ${x%@P}',
    'x=a; echo ${x:-a@P}',
    'echo ${!x@}',
    "echo '${x@P}'",
    'echo \\${x@P}',
    'echo a # ${x@P}',
    "cat <<'E'\n${x@P}\nE",
    'echo user@P',
  ])('still reads the script fully: %j', async command => {
    expect(scanNotFullyRead(await scan(command))).toBe(false);
    const prompt = await approve(command);
    expect(runsCheckedInAuto(prompt)).toBe(true);
    expect(runsCheckedInFull(prompt)).toBe(true);
  });
});
