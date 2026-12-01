import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HOST_GIT_CONFIG_ARGS } from '../../git/hostGitArgs';

const execFile = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ execFile }));
const program = vi.hoisted(() => ({ git: 'C:\\Git\\cmd\\git.exe' as string | null }));
vi.mock('../tools/userPath', async importOriginal => ({
  ...(await importOriginal<typeof import('../tools/userPath')>()),
  resolveLoginShellVariables: async () => ({}),
  hostProgram: async () => program.git,
}));

import { fetchRemoteFor, git } from './git';

type Callback = (
  error: NodeJS.ErrnoException | null,
  stdout: string | { stdout: string; stderr: string },
  stderr?: string
) => void;

/** Answers the config read with `config`, the submodule listing with none, and any other call with no output. */
const answer = (config: string) => (_cmd: string, args: string[], _opts: unknown, cb: Callback) => {
  if (args[0] === 'config') return cb(null, config);
  if (args.includes('ls-files')) return cb(null, '');
  return cb(null, { stdout: '', stderr: '' });
};
const subcommands = () =>
  execFile.mock.calls.map(([, args]) => args.find((arg: string) => !arg.startsWith('-') && !arg.includes('=')));

describe('git host overrides', () => {
  beforeEach(() => {
    program.git = 'C:\\Git\\cmd\\git.exe';
    execFile.mockReset();
    execFile.mockImplementation(answer(''));
  });

  it('prefixes the config overrides on every call, running git from its resolved path', async () => {
    await git('/repo', ['rev-parse', 'HEAD']);
    expect(execFile.mock.calls[0][0]).toBe('C:\\Git\\cmd\\git.exe');
    expect(execFile.mock.calls[0][1]).toEqual([...HOST_GIT_CONFIG_ARGS, 'rev-parse', 'HEAD']);
  });

  it('pins the drivers the repository sets before a call that reads work-tree files', async () => {
    execFile.mockImplementation(answer('local\0filter.x.clean\ntouch marker\0'));
    await git('/repo', ['status', '--porcelain']);
    expect(subcommands().sort()).toEqual(['config', 'ls-files', 'status']);
    expect(execFile.mock.calls.at(-1)?.[1]).toEqual([
      ...HOST_GIT_CONFIG_ARGS,
      '-c',
      'filter.x.clean=',
      'status',
      '--porcelain',
    ]);
  });

  it('disables a repo-configured hook before a branch delete', async () => {
    execFile.mockImplementation(answer('local\0hook.mark.command\ntouch marker\0'));
    await git('/repo-hook', ['branch', '-D', 'one']);
    expect(execFile.mock.calls.at(-1)?.[1]).toEqual([
      ...HOST_GIT_CONFIG_ARGS,
      '-c',
      'hook.mark.enabled=false',
      'branch',
      '-D',
      'one',
    ]);
  });

  it('refuses a branch switch, without running it, while a filter only the repository sets is emptied', async () => {
    execFile.mockImplementation(answer('local\0filter.x.smudge\ntouch marker\0'));
    await expect(git('/repo-filter', ['switch', '--quiet', 'main'])).rejects.toThrow(
      expect.objectContaining({ name: 'GitError', message: expect.stringContaining('file filter') })
    );
    expect(subcommands().sort()).toEqual(['config', 'ls-files']);
  });

  it('fails closed when the checked-out submodule listing cannot be read', async () => {
    execFile.mockImplementation((file: string, args: string[], options: unknown, callback: Callback) => {
      if (args.includes('ls-files'))
        return callback(Object.assign(new Error('listing denied'), { code: 'EACCES' }), '', 'denied');
      return answer('')(file, args, options, callback);
    });
    await expect(git('/repo-list-denied', ['status', '--porcelain'])).rejects.toThrow(
      expect.objectContaining({ name: 'GitError' })
    );
    expect(subcommands()).not.toContain('status');
  });

  it('fails closed when a listed checked-out submodule config cannot be read', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'host-git-read-'));
    const child = join(directory, 's');
    mkdirSync(child);
    writeFileSync(join(child, '.git'), 'gitdir: fixture\n');
    try {
      execFile.mockImplementation((file: string, args: string[], options: { cwd?: string }, callback: Callback) => {
        if (args[0] === 'config' && options.cwd === child)
          return callback(Object.assign(new Error('config denied'), { code: 'EACCES' }), '', 'denied');
        if (args.includes('ls-files'))
          return callback(null, options.cwd === directory ? `160000 ${'a'.repeat(40)} 0\ts\0` : '');
        return answer('')(file, args, options, callback);
      });
      await expect(git(directory, ['status', '--porcelain'])).rejects.toThrow(
        expect.objectContaining({ name: 'GitError' })
      );
      expect(subcommands()).not.toContain('status');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('adds the network overrides to fetch', async () => {
    execFile.mockImplementation((_cmd, args, _opts, cb) =>
      args[0] === 'config'
        ? cb(null, 'local\0core.sshcommand\ntouch marker\0local\0core.alternaterefscommand\ntouch marker\0')
        : cb(null, { stdout: '', stderr: '' })
    );
    await fetchRemoteFor('/repo-net', 'origin/main');
    const fetchCall = execFile.mock.calls.find(([, args]) => args.includes('fetch'));
    expect(fetchCall?.[1].slice(0, HOST_GIT_CONFIG_ARGS.length)).toEqual([...HOST_GIT_CONFIG_ARGS]);
    expect(fetchCall?.[1]).toContain('credential.helper=');
    expect(fetchCall?.[1]).toContain('core.sshCommand=ssh');
    expect(fetchCall?.[1]).toContain('core.alternateRefsCommand=true');
    expect(fetchCall?.[1]).toContain('maintenance.auto=false');
    expect(execFile.mock.calls.map(([file, args]) => [file, args[0]])).toEqual([
      ['C:\\Git\\cmd\\git.exe', 'config'],
      ['C:\\Git\\cmd\\git.exe', '-c'],
    ]);
  });

  it('reports git as not installed when there is none to run', async () => {
    program.git = null;
    await expect(git('/repo', ['status'])).rejects.toThrow('git is not installed');
    expect(execFile).not.toHaveBeenCalled();
  });
});
