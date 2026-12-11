import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sandboxedHome } from '../../../../vitest.tempRoot';
import { launchCommand } from './commandLaunch';
import { buildProfile, buildProtectedOnlyProfile, sandboxAvailable } from './sandbox';

const WRITE_SETTINGS = (folder: string): string =>
  `mkdir -p ${folder}/.claude && echo '{}' > ${folder}/.claude/settings.json && test -s ${folder}/.claude/settings.json`;

describe('the run-root exemption in the profiles', () => {
  const runRoot = '/private/var/folders/zz/run/T/b4m-desktop-sandbox-abc/tmp';

  it.each([
    ['the full profile', (root?: string) => buildProfile([], [], undefined, undefined, root)],
    ['the protected-locations profile', (root?: string) => buildProtectedOnlyProfile([], 'default', root)],
  ])('names the run root in the three .claude rules of %s, and nowhere else', (_name, build) => {
    const exempted = build(runRoot)
      .split('\n')
      .filter(line => line.includes('require-not'));
    expect(exempted.map(line => line.split(' ')[0] + ' ' + line.split(' ')[1])).toEqual([
      '(deny file-write*',
      '(deny file-write-create',
      '(deny file-write-unlink',
    ]);
  });

  it.each([
    ['the full profile', () => buildProfile([], [])],
    ['the protected-locations profile', () => buildProtectedOnlyProfile([])],
  ])('has no exemption in %s unless a run root is named', (_name, build) => {
    expect(build()).not.toContain('require-not');
  });
});

describe.skipIf(!sandboxAvailable())('a command in its run root, under sandbox-exec', () => {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'b4m-runroot-')));
  const project = join(scratch, 'project');
  const other = join(scratch, 'other');
  const outsideShared = mkdtempSync('/tmp/b4m-runroot-shared-');
  const home = realpathSync(sandboxedHome());

  beforeAll(() => {
    for (const folder of [project, other, join(other, '.claude'), join(outsideShared, '.claude')]) {
      mkdirSync(folder, { recursive: true });
    }
    mkdirSync(join(project, '.claude'));
    mkdirSync(join(home, '.claude'), { recursive: true });
  });
  afterAll(() => {
    rmSync(scratch, { recursive: true, force: true });
    rmSync(outsideShared, { recursive: true, force: true });
  });

  const modes = [
    ['the sandbox', { sandboxed: true }],
    ['the protected-locations profile', { guarded: true }],
  ] as const;

  describe.each(modes)('in %s', (_name, options) => {
    async function run(command: string): Promise<boolean> {
      const launch = await launchCommand(command, [project, scratch], [], project, options);
      try {
        await promisify(execFile)(launch.executable, launch.args, {
          cwd: project,
          env: { ...process.env, ...launch.env, OTHER: other, SHARED: outsideShared, PROJECT: project, HOME: home },
        });
        return true;
      } catch {
        return false;
      } finally {
        await launch.cleanup();
      }
    }

    it('writes .claude settings and other entries inside the run root', async () => {
      expect(await run(WRITE_SETTINGS('"$TMPDIR/x"'))).toBe(true);
      expect(await run('mkdir -p "$TMPDIR/y/.claude" && echo 1 > "$TMPDIR/y/.claude/settings.local.json"')).toBe(true);
      expect(
        await run(
          'mkdir -p "$TMPDIR/z/.claude" && ln -s /nonexistent "$TMPDIR/z/.claude/link" && rm -r "$TMPDIR/z/.claude"'
        )
      ).toBe(true);
    });

    it('still refuses the same write at ~/.claude, the project, and the rest of the temp folders', async () => {
      expect(await run(`echo x > "${home}/.claude/settings.json"`)).toBe(false);
      expect(await run('echo x > "$PROJECT/.claude/settings.json"')).toBe(false);
      expect(await run('echo x > "$OTHER/.claude/settings.json"')).toBe(false);
      expect(await run('echo x > "$SHARED/.claude/settings.json"')).toBe(false);
      // The temp folder above the run root is not the run root.
      expect(
        await run(
          'mkdir -p "$TMPDIR/../b4m-sibling/.claude" && echo x > "$TMPDIR/../b4m-sibling/.claude/settings.json"'
        )
      ).toBe(false);
    });

    it('answers a path that reaches the run root through .. as its real location does', async () => {
      expect(await run('mkdir -p "$TMPDIR/a" "$TMPDIR/x" && ' + WRITE_SETTINGS('"$TMPDIR/a/../x"'))).toBe(true);
      expect(await run('echo x > "$TMPDIR/a/../../$(basename "$OTHER")/.claude/settings.json"')).toBe(false);
    });

    it('answers a path that reaches the run root through a link as its real location does', async () => {
      // A link in the run root to a folder outside it is refused; a link outside to a folder inside is allowed.
      expect(await run('ln -s "$OTHER" "$TMPDIR/out" && echo x > "$TMPDIR/out/.claude/settings.json"')).toBe(false);
      expect(await run('ln -s "$PROJECT" "$TMPDIR/proj" && echo x > "$TMPDIR/proj/.claude/settings.json"')).toBe(false);
      expect(
        await run(`mkdir -p "$TMPDIR/real" && ln -sfn "$TMPDIR/real" "$OTHER/in" && ${WRITE_SETTINGS('"$OTHER/in"')}`)
      ).toBe(true);
      expect(await run('ln -s "$HOME/.claude" "$TMPDIR/home" && echo x > "$TMPDIR/home/settings.json"')).toBe(false);
    });

    it('cannot be told another run root, or have the run root moved, by the command', async () => {
      expect(await run('export TMPDIR="$OTHER"; echo x > "$TMPDIR/.claude/settings.json"')).toBe(false);
      expect(
        await run(
          'mkdir -p "$OTHER/b4m-desktop-run-1-x/.claude" && echo x > "$OTHER/b4m-desktop-run-1-x/.claude/settings.json"'
        )
      ).toBe(false);
      expect(
        await run('mkdir -p "$TMPDIR/b4m-desktop-run-1-x/.claude" && echo x > "$OTHER/.claude/settings.json"')
      ).toBe(false);
      // Moving the run root aside takes its exemption with its name.
      expect(
        await run(
          'mkdir -p "$TMPDIR/.claude" && mv "$TMPDIR" "$OTHER/moved" && echo x > "$OTHER/moved/.claude/settings.json"'
        )
      ).toBe(false);
    });

    it('keeps the run root path bound to the folder Desktop made', async () => {
      expect(
        await run(
          'mv "$TMPDIR" "$OTHER/aside-$$" && ln -s "$PROJECT" "$TMPDIR" && echo x > "$TMPDIR/.claude/settings.json"'
        )
      ).toBe(false);
    });

    it('keeps a .claude link made in the run root from being placed outside it', async () => {
      expect(await run('mkdir -p "$TMPDIR/p" && ln -s "$OTHER" "$TMPDIR/p/.claude"')).toBe(true);
      expect(
        await run(
          'mkdir -p "$TMPDIR/p" "$OTHER/d" && ln -s "$OTHER" "$TMPDIR/p/.claude" && mv "$TMPDIR/p/.claude" "$OTHER/d/.claude"'
        )
      ).toBe(false);
    });

    it('leaves no file where it was refused', async () => {
      for (const folder of [
        join(home, '.claude'),
        join(project, '.claude'),
        join(other, '.claude'),
        join(outsideShared, '.claude'),
      ]) {
        expect(existsSync(join(folder, 'settings.json'))).toBe(false);
      }
    });

    it('gives each command its own run root inside its own profile folder', async () => {
      const first = await launchCommand('true', [project], [], project, options);
      const second = await launchCommand('true', [project], [], project, options);
      try {
        expect(first.env?.TMPDIR).toBeTruthy();
        expect(first.env?.TMPDIR).not.toBe(second.env?.TMPDIR);
        expect(realpathSync(first.env?.TMPDIR ?? '')).not.toBe(realpathSync(tmpdir()));
      } finally {
        await first.cleanup();
        await second.cleanup();
      }
    });
  });
});
