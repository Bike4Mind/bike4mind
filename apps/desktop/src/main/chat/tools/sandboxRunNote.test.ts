import { describe, expect, it } from 'vitest';
import { sandboxDenialRecord } from './sandboxDenialRecord';
import type { DenialWatch, SandboxDenial } from './sandboxDenials';
import { denialFolders, sandboxRunResult, tryFirstKeyHash } from './sandboxRunNote';

const watchOf = (denials: SandboxDenial[] | null): DenialWatch => ({
  finish: async () => denials,
  release: () => undefined,
});
const refused = { operation: 'file-write-create', target: '/outside/dir/file' };
const run = (exitCode: number, denials: SandboxDenial[] | null, chatId = 'run-note-chat', command = 'make') =>
  sandboxRunResult({ exitCode, stdout: '', stderr: '' }, watchOf(denials), { chatId, command, cwd: '/project' });

describe('denialFolders', () => {
  it('names each folder once, home as ~, and skips a denial with no path', () => {
    const home = '/Users/someone';
    expect(
      denialFolders(
        [
          { operation: 'file-write-create', target: `${home}/.cache/turbo/a` },
          { operation: 'file-write-create', target: `${home}/.cache/turbo/b` },
          { operation: 'file-write-create', target: '/var/x/y' },
          { operation: 'mach-lookup', target: 'com.apple.x' },
        ],
        home
      )
    ).toEqual(['~/.cache/turbo', '/var/x']);
  });

  it('writes a shared folder relative to it and any other folder by its first two segments', () => {
    const roots = ['/work/project'];
    expect(
      denialFolders(
        [
          { operation: 'file-write-create', target: '/work/project/packages/a/out' },
          { operation: 'file-write-create', target: '/work/project/out' },
          { operation: 'file-write-create', target: '/private/var/folders/xx/T/file' },
        ],
        '/Users/someone',
        roots
      )
    ).toEqual(['./packages/a', '.', '/private/var']);
  });

  it('keeps at most five', () => {
    const many = Array.from({ length: 9 }, (_, index) => ({ operation: 'file-write-data', target: `/d${index}/f` }));
    expect(denialFolders(many)).toHaveLength(5);
  });
});

describe('sandboxRunResult', () => {
  it('reports a run that exited 0 with its refusals counted, and records it so a retry is honored', async () => {
    const result = await run(0, [refused, refused], 'run-note-zero');
    expect(result).toMatchObject({ exitCode: 0, denialCount: 2, denialFolders: ['/outside/dir'] });
    expect(result.note).toMatch(/^Exited 0\. The sandbox refused 2 writes/);
    expect(result.note).toContain('you may call again with `unsandboxed: true`');
    expect(sandboxDenialRecord.wasDeniedRecently('run-note-zero', 'make', '/project')).toBe(true);
  });

  it('does not record an exit-0 run that was refused only tool state', async () => {
    const home = process.env.HOME ?? '';
    await run(0, [{ operation: 'file-write-data', target: `${home}/.local/state/x/slot` }], 'run-note-zero-harmless');
    expect(sandboxDenialRecord.wasDeniedRecently('run-note-zero-harmless', 'make', '/project')).toBe(false);
  });

  it('records a run whose denials could not be observed, and says the sandbox result is unknown', async () => {
    const failed = await run(1, null, 'run-note-unknown');
    expect(failed.note).toContain('could not observe');
    expect(failed.note).not.toContain('no sandbox denial');
    expect(failed).toMatchObject({ denialCount: null, blockingDenialCount: null, harmlessDenialCount: null });
    expect(sandboxDenialRecord.wasDeniedRecently('run-note-unknown', 'make', '/project')).toBe(true);
    await run(0, null, 'run-note-unknown-zero', 'make zero');
    expect(sandboxDenialRecord.wasDeniedRecently('run-note-unknown-zero', 'make zero', '/project')).toBe(true);
  });

  it('records a failed run that was refused something, so its retry is honored', async () => {
    const result = await run(1, [refused], 'run-note-failed');
    expect(result).toMatchObject({ exitCode: 1, denialCount: 1 });
    expect(result.note).toContain('unsandboxed: true');
    expect(sandboxDenialRecord.wasDeniedRecently('run-note-failed', 'make', '/project')).toBe(true);
  });

  it('does not count a failed run refused only tool state as a refusal', async () => {
    const home = process.env.HOME ?? '';
    await run(1, [{ operation: 'file-write-data', target: `${home}/.local/state/x/slot` }], 'run-note-harmless');
    expect(sandboxDenialRecord.wasDeniedRecently('run-note-harmless', 'make', '/project')).toBe(false);
  });

  it('reports unknown denials as a null count and adds no exit-0 note', async () => {
    expect(await run(0, null)).toMatchObject({ exitCode: 0, denialCount: null, denialFolders: [], note: null });
    expect(await run(0, [])).toMatchObject({ denialCount: 0, note: null });
  });
});

describe('the facts a sandboxed run logs', () => {
  it('splits the refusals into all and blocking, ignoring tool state writes', async () => {
    const home = process.env.HOME ?? '';
    const state = { operation: 'file-write-data', target: `${home}/.local/state/x/slot` };
    expect(await run(0, [refused, state, state])).toMatchObject({ denialCount: 3, blockingDenialCount: 1 });
    expect(await run(0, null)).toMatchObject({ denialCount: null, blockingDenialCount: null });
  });

  it('hashes folder and normalized command, so a retry matches and another command does not', () => {
    const key = tryFirstKeyHash('make test\n', '/project');
    expect(key).toMatch(/^[0-9a-f]{16}$/);
    expect(tryFirstKeyHash('make test  ', '/project')).toBe(key);
    expect(tryFirstKeyHash('make test', '/other')).not.toBe(key);
    expect(tryFirstKeyHash('make  test', '/project')).not.toBe(key);
  });
});
