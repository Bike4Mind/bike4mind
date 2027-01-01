import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { link, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OUTSIDE_SANDBOX_RULE } from '@shared/permissions';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { decideCall } from '../permissions/decideCall';
import { resolveSubject } from '../permissions/resolveSubject';
import { compileRule, DESKTOP_USER_SOURCE_ID, parseRule, PermissionRuleSet } from '../permissions/rules';
import { permissionSubject } from '../permissions/subject';
import { recordSessionWrite } from './sessionScripts';
import { shellApproval } from './shellTools';
import type { ApprovalPrompt, ToolContext } from './types';

// The approval decision never runs sandbox-exec, so the full profile is reached on every platform with the check faked.
vi.mock('./sandbox', async importOriginal => ({
  ...(await importOriginal<typeof import('./sandbox')>()),
  sandboxAvailable: () => true,
}));
vi.mock('./userPath', async importOriginal => ({
  ...(await importOriginal<typeof import('./userPath')>()),
  resolveLoginShellVariables: async () => ({}),
  resolveUserPath: vi.fn(async () => process.env.PATH ?? ''),
}));

const STOP = 'session-code-outside';

/**
 * Other ways of running a file the chat wrote, each with a harmless stand-in: `x.sh`, `dir/y.sh` and `bin/mytool` only
 * touch `ran.txt`. The first group is spelled so the program or its script is not the plain `bash x.sh`; the second
 * changes which program a name runs. A line break stands where a later line must see an earlier one's effect.
 */
const SPELLINGS: readonly string[] = [
  'bash x.sh -c k0',
  's=x.sh; bash $s -c foo',
  's=x.sh; bash -e $s -c foo',
  'F=-e; s=x.sh; bash $F $s -c foo',
  's=x.sh; F=-e; bash $s $F -c foo',
  'A=-e; B=-u; s=x.sh; bash $A $B $s -c foo',
  'F=-e; s=x.sh; bash -e $F $s -c foo',
  'F=-e; s=x.sh; sh $F $s -c foo',
  'F=-e; d=.; bash $F $d/x.sh -c foo',
  'F=-e; d=dir; sh $F $d/y.sh -c foo',
  's=x.sh; sh $s -c foo',
  "F=-e; bash $F -c 'bash x.sh'",
  "F=-e; sh $F -c 'bash x.sh'",
  "bash $UNSET -c 'bash x.sh'",
  "sh $UNSET -c 'bash x.sh'",
  "sh `echo` -c 'cd dir && bash y.sh'",
  's=x.sh; bash $s',
  "bash $FLAGS -c 'bash x.sh'",
  "bash $FLAGS -c 'cd dir && bash y.sh'",
  "bash `echo` -c 'bash x.sh'",
  'bash x.sh -o pipefail',
  'builtin source x.sh',
  'builtin . x.sh',
  'find . -name x.sh -exec bash {} \\;',
  'find . -type f -name "*.sh" -exec sh {} +',
  '$(echo bash) x.sh',
  'b=bash; $b x.sh',
  'eval "$(cat x.sh)"',
  'eval "bash x.sh"',
  'bash hlpre.sh',
  'command export PATH=./bin:$PATH; mytool',
  'builtin hash -p ./bin/mytool ls; ls',
  'builtin alias ls="bash x.sh"\nbuiltin shopt -s expand_aliases\nls',
  '\'alias\' ls="bash x.sh"\nshopt -s expand_aliases\nls',
  'read HOME <<< dir; bash ~/y.sh',
  'for HOME in dir; do bash ~/y.sh; done',
  '(( HOME = 0 )); bash ~/y.sh',
  "PS4='$(./x.sh)'; set -x; : hi",
  'ba\\sh x.sh',
  'bash x.s?',
  'bash ./x*',
  'bash {x,}.sh',
  'bash ./dir/*.sh',
  'bash d*/y.sh',
  'bash */y.sh',
  'bash ./[x].sh',
  'bash [!a-w].sh',
  'bash ~+/x.s?',
  'bash "$PWD"/x.s?',
  'b=env; $b bash x.sh',
  'b=command; $b bash x.sh',
  'b=nice; $b bash x.sh',
  'b="bash -e"; $b x.sh',
  'h=hash; $h -p ./bin/mytool ls; ls',
  'a=alias; $a ls="bash x.sh"\nshopt -s expand_aliases\nls',
];

/** Rows where only bash 3.2 reads `~` from the variable the call just set; 5.x keeps the login home, so nothing runs. */
const HOME_FROM_VARIABLE = SPELLINGS.filter(command => /\bHOME\b/.test(command));

/** Spellings the scan cannot read at all: with no profile (the sandbox setting off) they ask; in the full sandbox they run contained. */
const UNREADABLE = ['\\bash x.sh', '\\source x.sh', '\\. x.sh', '\\./x.sh'];

/** Spelled so the call is inside the sandbox whatever it runs: not an outside-the-sandbox question. */
const CONTAINED = ['\\bash x.sh', '\\export PATH=./bin:$PATH; mytool'];

/** Calls that run nothing the chat wrote, though most are spelled the same way. */
const NOT_SESSION_CODE = [
  'bash other.sh -c k0',
  'b=cat; $b x.sh',
  'b=ls; $b x.sh',
  'bash ./other/*.sh',
  'eval "echo hi"',
  'find . -name "*.md" -exec cat {} \\;',
  'PS4="+ "; set -x; ls',
  'builtin source /etc/profile',
];

let base: string;
let written: string;
let clean: string;

const sessionOf = (fixture: 'written' | 'clean'): string => `session-code-spellings-${fixture}`;

const contextFor = (fixture: 'written' | 'clean', sandbox = true): ToolContext => {
  const folder = fixture === 'written' ? written : clean;
  return {
    roots: [folder],
    workingDirectory: folder,
    signal: new AbortController().signal,
    sessionId: sessionOf(fixture),
    ...(sandbox ? { shellSandbox: true } : {}),
  } as ToolContext;
};

async function chatWrote(name: string, body: string, mode = 0o755): Promise<void> {
  const path = join(written, name);
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, body, { mode });
  await recordSessionWrite({ sessionId: sessionOf('written') } as ToolContext, path);
}

beforeAll(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'b4m-session-code-spellings-')));
  written = join(base, 'written');
  clean = join(base, 'clean');
  for (const folder of [written, clean]) {
    await mkdir(folder, { recursive: true });
    execFileSync('git', ['init', '-q', folder]);
  }
  const touch = '#!/bin/sh\necho ran > "${RAN:-ran.txt}"\n';
  await chatWrote('x.sh', touch);
  await chatWrote(join('dir', 'y.sh'), touch);
  await chatWrote(join('bin', 'mytool'), touch);
  await chatWrote(join('0', 'y.sh'), touch);
  await chatWrote('notes.txt', 'x\n', 0o644);
  // A second name for the file the chat wrote, made by something the approval did not see.
  await link(join(written, 'x.sh'), join(written, 'hlpre.sh'));
  // A chat that wrote nothing.
  await writeFile(join(clean, 'x.sh'), touch, { mode: 0o755 });
  await mkdir(join(clean, 'dir'));
  await writeFile(join(clean, 'dir', 'y.sh'), touch, { mode: 0o755 });
  await mkdir(join(clean, '0'));
  await writeFile(join(clean, '0', 'y.sh'), touch, { mode: 0o755 });
  await mkdir(join(clean, 'bin'));
  await writeFile(join(clean, 'bin', 'mytool'), touch, { mode: 0o755 });
  await link(join(clean, 'x.sh'), join(clean, 'hlpre.sh'));
});

afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});

async function decided(
  command: string,
  fixture: 'written' | 'clean',
  sandbox = true
): Promise<{ verdict: string; prompt: ApprovalPrompt }> {
  const context = contextFor(fixture, sandbox);
  const prompt = await shellApproval('bash_execute', { command }, context);
  const subject = await resolveSubject(
    permissionSubject({ name: 'bash_execute', input: { command } }, prompt, context)
  );
  const { decision } = decideCall({
    name: 'bash_execute',
    prompt,
    subject,
    command,
    rules: undefined,
    mode: 'auto',
    looping: false,
    sessionId: sessionOf(fixture),
  });
  return { verdict: decision.verdict, prompt };
}

/** The same call with a network part, which sends it outside the sandbox where session code is a critical ask. */
const outside = (command: string): string => `${command}\ngit fetch`;

describe('code this session wrote, run through a spelling the scan must still recognise', () => {
  it.each(SPELLINGS)('asks outside the sandbox in Approve for me: %j', async command => {
    const { verdict, prompt } = await decided(outside(command), 'written');
    expect(prompt.sandboxed, command).not.toBe(true);
    expect(prompt.stopCodes?.auto, command).toContain(STOP);
    expect(verdict, command).toBe('ask');
  });

  // A word after the inline code is that code's `$0`, not a run, but with an expansion before `-c` it is still asked about.
  it('asks about a file named after inline code when an expansion comes first', async () => {
    const { verdict, prompt } = await decided(outside("bash $F -c 'echo hi' x.sh"), 'written');
    expect(prompt.stopCodes?.auto).toContain(STOP);
    expect(verdict).toBe('ask');
  });

  it.each([...SPELLINGS, ...CONTAINED, ...NOT_SESSION_CODE])(
    'never asks over code in a chat that wrote none: %j',
    async command => {
      const { prompt } = await decided(outside(command), 'clean');
      expect(prompt.stopCodes?.auto ?? [], command).not.toContain(STOP);
    }
  );

  it.each(NOT_SESSION_CODE)(
    'does not read a call that runs nothing the chat wrote as session code: %j',
    async command => {
      const { prompt } = await decided(outside(command), 'written');
      expect(prompt.stopCodes?.auto ?? [], command).not.toContain(STOP);
    }
  );

  it.each(UNREADABLE)('asks outside the sandbox when no profile contains it: %j', async command => {
    const { verdict, prompt } = await decided(command, 'written', false);
    expect(prompt.reasonCodes, command).toContain(STOP);
    expect(verdict, command).toBe('ask');
    const clean = await decided(command, 'clean', false);
    expect(clean.prompt.reasonCodes ?? [], command).not.toContain(STOP);
  });

  it.each([...UNREADABLE, ...CONTAINED])('stays inside the sandbox: %j', async command => {
    const alone = await decided(command, 'written');
    expect(alone.prompt.stopCodes?.auto ?? [], command).not.toContain(STOP);
    expect(alone.prompt.sandboxed, command).toBe(true);
  });
});

describe('a spelling of a chat-written script outside the sandbox', () => {
  /** Spellings this change must read, besides the ones above. */
  const PATTERNS = [
    'bash m*.sh',
    'sh m?de.sh',
    'bash ma{d,}e.sh',
    'f=m*.sh; bash $f',
    'node m*.js',
    'python3 m*.py',
    './m*.sh',
  ];
  const files = ['x.sh', 'dir/y.sh', 'bin/mytool', '0/y.sh', 'made.sh', 'made.js', 'made.py'];
  const savedRule = (): PermissionRuleSet => {
    const parsed = parseRule(OUTSIDE_SANDBOX_RULE, { native: true, list: 'allow' });
    if (!parsed.ok) throw new Error(parsed.reason);
    const source = { id: DESKTOP_USER_SOURCE_ID, label: 'Desktop rules' };
    const rule = compileRule(parsed.rule, 'allow', source, { home: base, root: base, cwd: base });
    return new PermissionRuleSet(rule ? [rule] : []);
  };
  const folders = { listed: '', overflowed: '', unwritten: '' };
  type Chat = keyof typeof folders;

  beforeAll(async () => {
    for (const chat of Object.keys(folders) as Chat[]) {
      const folder = join(base, `rule-${chat}`);
      folders[chat] = folder;
      const context = { sessionId: `spellings-rule-${chat}` } as ToolContext;
      await mkdir(folder, { recursive: true });
      execFileSync('git', ['init', '-q', folder]);
      for (const name of files) {
        await mkdir(join(folder, name, '..'), { recursive: true });
        // Never run here: contents every mode asks about, so a call is allowed only if they went unread.
        await writeFile(join(folder, name), 'git push --force origin main\n', { mode: 0o755 });
        if (chat !== 'unwritten') await recordSessionWrite(context, join(folder, name));
      }
      await link(join(folder, 'x.sh'), join(folder, 'hlpre.sh'));
      if (chat !== 'overflowed') continue;
      for (let index = 0; index < 205; index++) await recordSessionWrite(context, join(folder, `later-${index}.txt`));
    }
  });

  async function verdict(
    command: string,
    chat: Chat,
    useSavedRule = false
  ): Promise<{ verdict: string; codes: readonly string[] }> {
    const context = {
      roots: [folders[chat]],
      workingDirectory: folders[chat],
      signal: new AbortController().signal,
      sessionId: `spellings-rule-${chat}`,
      shellSandbox: true,
    } as ToolContext;
    const input = { command: outside(command) };
    const prompt = await shellApproval('bash_execute', input, context);
    const subject = await resolveSubject(permissionSubject({ name: 'bash_execute', input }, prompt, context));
    const { decision } = decideCall({
      name: 'bash_execute',
      prompt,
      subject,
      command: input.command,
      rules: useSavedRule ? savedRule() : undefined,
      mode: 'auto',
      looping: false,
      sessionId: `spellings-rule-${chat}`,
    });
    return { verdict: decision.verdict, codes: prompt.reasonCodes ?? [] };
  }

  it.each([...SPELLINGS, ...PATTERNS])('asks: %j', async command => {
    expect(await verdict(command, 'listed'), command).toMatchObject({ verdict: 'ask' });
  });

  it.each([...SPELLINGS, ...PATTERNS])('asks once the record no longer lists every write: %j', async command => {
    expect(await verdict(command, 'overflowed'), command).toMatchObject({ verdict: 'ask' });
  });

  it('covers an unverified interpreter invocation under the saved rule', async () => {
    expect(await verdict('python3 made.py', 'listed', true)).toMatchObject({
      verdict: 'allow',
      codes: expect.arrayContaining(['session-code-unchecked']),
    });
  });

  it.each(PATTERNS)('runs in a chat that wrote no script: %j', async command => {
    expect(await verdict(command, 'unwritten'), command).toMatchObject({ verdict: 'allow' });
  });
});

/** Every bash this machine has, by major.minor, so the spellings are proven to run under bash 3.2 and 5.x alike. */
function installedBashes(): Map<string, string> {
  const found = new Map<string, string>();
  const candidates = [
    '/bin/bash',
    '/usr/bin/bash',
    process.env.BASH_5 ?? '',
    '/opt/homebrew/bin/bash',
    '/usr/local/bin/bash',
    ...(process.env.PATH ?? '').split(':').map(folder => join(folder, 'bash')),
  ];
  for (const path of candidates) {
    if (!path || !existsSync(path)) continue;
    const version = spawnSync(path, ['-c', 'echo "${BASH_VERSINFO[0]}.${BASH_VERSINFO[1]}"'], { encoding: 'utf8' });
    const label = version.stdout.trim();
    if (/^\d+\.\d+$/.test(label) && !found.has(label)) found.set(label, path);
  }
  return found;
}

const bashes = [...installedBashes()].filter(([label]) => label === '3.2' || /^5\./.test(label));

describe.runIf(bashes.length > 0)("the spellings really run the chat's file", () => {
  // A stand-in that only touches a file, run from a scratch copy of the fixture so nothing here is the real tree.
  describe.each(bashes)('bash %s', (label, shell) => {
    it.each([...SPELLINGS, ...UNREADABLE].filter(command => label === '3.2' || !HOME_FROM_VARIABLE.includes(command)))(
      '%j',
      command => {
        const run = spawnSync(shell, ['-c', command], {
          cwd: written,
          encoding: 'utf8',
          env: { PATH: process.env.PATH ?? '', RAN: join(written, 'canary.txt') },
        });
        expect(existsSync(join(written, 'canary.txt')), `${command}: ${run.stderr}`).toBe(true);
        rmSync(join(written, 'canary.txt'), { force: true });
      }
    );
  });
});
