import { mkdir, mkdtemp, realpath, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { toolProtectedLocations } from '../protectedLocations';
import { withRealPath } from './paths';
import { broadPathWarning, inspectDirectory, inspectDirectoryRequest, requestDirectory } from './requestDirectoryTool';

describe('inspectDirectoryRequest', () => {
  let base: string;
  let home: string;
  let wanted: string;

  const inspect = (path: string, extra: { roots?: string[]; declined?: string[]; protectedPaths?: string[] } = {}) =>
    inspectDirectoryRequest(
      { path, reason: 'Edit the skill file.' },
      { roots: extra.roots ?? [], declined: extra.declined ?? [], home, protectedPaths: extra.protectedPaths ?? [] }
    );

  beforeEach(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), 'b4m-request-dir-')));
    home = join(base, 'home');
    wanted = join(home, 'notes');
    await mkdir(wanted, { recursive: true });
  });

  it('asks for an existing folder, expanding ~', async () => {
    await expect(inspect('~/notes')).resolves.toEqual({ kind: 'ask', path: wanted, reason: 'Edit the skill file.' });
  });

  // The host gives request_directory the tool locations (host/protection.ts), which hold the app's data, not the
  // Claude config folder: its working state is asked for like any folder.
  it('asks for a Claude working-state folder under the protected paths the host passes', async () => {
    const orchestrations = join(home, '.claude', 'orchestrations');
    await mkdir(orchestrations, { recursive: true });
    const protectedPaths = [...toolProtectedLocations(join(base, 'userData'), { warn: () => {} }).paths()];
    await expect(inspect('~/.claude/orchestrations', { protectedPaths })).resolves.toMatchObject({
      kind: 'ask',
      path: orchestrations,
    });
  });

  /** The same checks back `/add-dir`, which has a path but no reason to give. */
  it('inspects a bare path the same way, resolving a relative one against the working directory', async () => {
    const context = { roots: [], declined: [], home, workingDirectory: join(home, 'project') };
    await expect(inspectDirectory('~/notes', context)).resolves.toEqual({ kind: 'ask', path: wanted });
    await expect(inspectDirectory('../notes', context)).resolves.toEqual({ kind: 'ask', path: wanted });
    await expect(inspectDirectory('../notes', { ...context, roots: [home] })).resolves.toEqual({
      kind: 'inside',
      path: wanted,
    });
  });

  it('refuses the filesystem root outright', async () => {
    const result = await inspect('/');
    expect(result).toMatchObject({ kind: 'refused' });
    expect(result.kind === 'refused' && result.message).toMatch(/root cannot be shared/);
  });

  it('warns on, but still asks for, the home folder itself', async () => {
    const result = await inspect('~');
    expect(result).toMatchObject({ kind: 'ask', path: home });
    expect(result.kind === 'ask' && result.warning).toMatch(/whole home folder/);
  });

  it('refuses a file and a missing path with the same wording', async () => {
    await writeFile(join(wanted, 'a.md'), 'x', 'utf8');
    const file = await inspect(join(wanted, 'a.md'));
    const missing = await inspect(join(wanted, 'nope'));
    expect(file).toMatchObject({ kind: 'refused' });
    expect(missing).toMatchObject({ kind: 'refused' });
    const wording = (result: typeof file) => (result.kind === 'refused' ? result.message.replace(/^\S+/, '') : '');
    expect(wording(file)).toBe(wording(missing));
  });

  it('shows and grants the target of a symlink, never the name that was asked for', async () => {
    const target = join(base, 'elsewhere');
    await mkdir(target);
    await symlink(target, join(home, 'link'));
    await expect(inspect('~/link')).resolves.toMatchObject({ kind: 'ask', path: target });
  });

  it('collapses traversal before deciding', async () => {
    await expect(inspect(`${wanted}/../notes/./`)).resolves.toMatchObject({ kind: 'ask', path: wanted });
  });

  it('returns at once for a folder already inside a root', async () => {
    await expect(inspect(wanted, { roots: [home] })).resolves.toEqual({ kind: 'inside', path: wanted });
  });

  describe('a folder inside a read-only root (an installed skill folder or a link target)', () => {
    const inspectRead = (path: string, readOnlyRoots: string[], extra: Record<string, unknown> = {}) =>
      inspectDirectoryRequest(
        { path, reason: 'Read the skill.', ...extra },
        { roots: [], declined: [], home, protectedPaths: [], readOnlyRoots }
      );

    it('is readable at once, without a card, for the folder and anything beneath it', async () => {
      await mkdir(join(wanted, 'nested'));
      await expect(inspectRead(wanted, [wanted])).resolves.toEqual({ kind: 'readable', path: wanted });
      await expect(inspectRead(join(wanted, 'nested'), [wanted])).resolves.toEqual({
        kind: 'readable',
        path: join(wanted, 'nested'),
      });
    });

    it('compares real paths, so a skill folder linked elsewhere matches either spelling', async () => {
      const store = join(base, 'store', 'skill');
      await mkdir(store, { recursive: true });
      const linked = join(home, 'linked-skill');
      await symlink(store, linked);
      await expect(inspectRead(linked, [store])).resolves.toEqual({ kind: 'readable', path: store });
      await expect(inspectRead(store, [linked])).resolves.toEqual({ kind: 'readable', path: store });
    });

    it('still asks when the model says it needs to write there', async () => {
      await expect(inspectRead(wanted, [wanted], { write: true })).resolves.toEqual({
        kind: 'ask',
        path: wanted,
        reason: 'Read the skill.',
      });
    });

    it('still asks when the read-only root no longer exists', async () => {
      await expect(inspectRead(wanted, [join(base, 'gone')])).resolves.toMatchObject({ kind: 'ask' });
    });

    it('keeps a declined folder refused even when it is also read-only', async () => {
      await expect(
        inspectDirectoryRequest(
          { path: wanted, reason: 'r' },
          { roots: [], declined: [wanted], home, protectedPaths: [], readOnlyRoots: [wanted] }
        )
      ).resolves.toMatchObject({ kind: 'refused' });
    });

    it('does not widen to the folder holding a read-only root or a linked file', async () => {
      const skillFile = join(wanted, 'SKILL.md');
      await writeFile(skillFile, 'x');
      await mkdir(join(wanted, 'skill'));
      await expect(inspectRead(wanted, [join(wanted, 'skill')])).resolves.toMatchObject({ kind: 'ask' });
      await expect(inspectRead(wanted, [skillFile])).resolves.toMatchObject({ kind: 'ask' });
    });

    it('leaves a folder already shared as already shared', async () => {
      await expect(
        inspectDirectoryRequest(
          { path: wanted, reason: 'r' },
          { roots: [home], declined: [], home, readOnlyRoots: [wanted] }
        )
      ).resolves.toEqual({ kind: 'inside', path: wanted });
    });
  });

  it('refuses a folder declined earlier in the turn, and anything beneath it', async () => {
    await mkdir(join(wanted, 'deeper'));
    const result = await inspect(join(wanted, 'deeper'), { declined: [wanted] });
    expect(result.kind === 'refused' && result.message).toMatch(/already declined/);
  });

  it("refuses the app's own protected folders", async () => {
    await expect(inspect(wanted, { protectedPaths: [home] })).resolves.toMatchObject({ kind: 'refused' });
  });

  describe('a shareable folder inside a protected one', () => {
    it('shares a folder beneath it but not the shareable folder itself or its protected siblings', async () => {
      const attachments = join(wanted, 'attachments');
      const one = join(attachments, 'one');
      const vault = join(wanted, 'vault');
      await mkdir(one, { recursive: true });
      await mkdir(vault);
      const guarded = (path: string) =>
        inspectDirectoryRequest(
          { path, reason: 'Hand the file to another tool.' },
          { roots: [], declined: [], home, protectedPaths: [wanted], shareableUnderProtected: [attachments] }
        );

      await expect(guarded(one)).resolves.toMatchObject({ kind: 'ask', path: one });
      await expect(guarded(attachments)).resolves.toMatchObject({ kind: 'refused' });
      await expect(guarded(vault)).resolves.toMatchObject({ kind: 'refused' });
    });

    it('matches a shareable folder given through a symlink by its real path', async () => {
      const attachments = join(wanted, 'attachments');
      const one = join(attachments, 'one');
      await mkdir(one, { recursive: true });
      const linked = join(base, 'attachments-link');
      await symlink(attachments, linked);
      const guarded = (path: string) =>
        inspectDirectoryRequest(
          { path, reason: 'Hand the file to another tool.' },
          { roots: [], declined: [], home, protectedPaths: [wanted], shareableUnderProtected: [linked] }
        );

      await expect(guarded(one)).resolves.toMatchObject({ kind: 'ask', path: one });
      await expect(guarded(attachments)).resolves.toMatchObject({ kind: 'refused' });
    });
  });

  describe('an app folder whose own path runs through a symlink', () => {
    let config: string;
    let app: string;
    let protectedPaths: string[];

    beforeEach(async () => {
      config = join(base, 'config');
      app = join(config, 'App');
      await mkdir(join(app, 'sessions'), { recursive: true });
      await mkdir(join(config, 'Other'));
      await symlink(config, join(base, 'cfg-link'));
      protectedPaths = withRealPath(join(base, 'cfg-link', 'App'));
    });

    it('refuses the real folder and anything beneath it', async () => {
      for (const path of [app, join(app, 'sessions'), join(base, 'cfg-link', 'App')]) {
        await expect(inspect(path, { protectedPaths })).resolves.toMatchObject({ kind: 'refused' });
      }
    });

    it('still asks for a sibling of the app folder', async () => {
      await expect(inspect(join(config, 'Other'), { protectedPaths })).resolves.toMatchObject({ kind: 'ask' });
    });
  });

  it('requires a reason', async () => {
    const result = await inspectDirectoryRequest({ path: wanted, reason: '  ' }, { roots: [], declined: [], home });
    expect(result).toMatchObject({ kind: 'refused' });
  });
});

describe('broadPathWarning', () => {
  it('names the home folder, its parent, credential folders and system folders', () => {
    expect(broadPathWarning('/Users/someone', '/Users/someone')).toMatch(/whole home folder/);
    expect(broadPathWarning('/Users', '/Users/someone')).toMatch(/contains your whole home folder/);
    expect(broadPathWarning('/Users/someone/.ssh', '/Users/someone')).toMatch(/credentials/);
    expect(broadPathWarning('/etc', '/Users/someone')).toMatch(/system folder/);
    expect(broadPathWarning('/private/etc', '/Users/someone')).toMatch(/system folder/);
  });

  it('leaves an ordinary project and the temp folders alone', () => {
    expect(broadPathWarning('/Users/someone/code/app', '/Users/someone')).toBeUndefined();
    expect(broadPathWarning('/private/var/folders/x/T/work', '/Users/someone', ['/private/var/folders/x/T'])).toBe(
      undefined
    );
  });
});

describe('requestDirectory.run', () => {
  it('refuses when nobody was asked', async () => {
    await expect(
      requestDirectory.run({ path: '/x', reason: 'r' }, { roots: [], signal: new AbortController().signal })
    ).rejects.toThrow(/could not be asked/);
  });

  it('tells the model a read-only folder is readable but not writable', async () => {
    const text = await requestDirectory.run(
      { path: '/skills/review', reason: 'r', outcome: { status: 'readable' } },
      { roots: [], signal: new AbortController().signal }
    );
    expect(text).toMatch(/can already READ/);
    expect(text).toMatch(/write: true/);
  });

  it('reports a decline as a refusal the model must not retry this turn', async () => {
    const declined = requestDirectory.run(
      { path: '/x', reason: 'r', outcome: { status: 'declined' } },
      { roots: [], signal: new AbortController().signal }
    );
    await expect(declined).rejects.toMatchObject({ name: 'PathAccessDenied' });
    await expect(declined).rejects.toThrow(/Do not ask for it again/);
  });
});
