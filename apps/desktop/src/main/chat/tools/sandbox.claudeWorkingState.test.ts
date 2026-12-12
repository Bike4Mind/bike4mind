import { execFile } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { configFolderPlaces, PROTECTED_PLACES, type ProtectedPlace } from '../permissions/protectedPlaces';
import { sandboxedHome } from '../../../../vitest.tempRoot';
import { buildProfile, CLAUDE_WORKING_STATE_FOLDERS, sandboxAvailable, sandboxCommand } from './sandbox';

// HOME is this run's own temp folder (vitest.setup.ts), so nothing here touches the real ~/.claude.
describe.skipIf(!sandboxAvailable())('the full sandbox and the Claude config folder', () => {
  let home: string;
  let claude: string;
  let project: string;
  let scratch: string;
  let tmpdirBefore: string | undefined;
  // The profile always allows /tmp, so a fixture HOME there is writable whatever the config rules say. A run that
  // loses TMPDIR (turbo's strict environment) lands there; the tests that need a protected HOME skip.
  const underSharedTmp = (path: string): boolean => ['/tmp', '/private/tmp'].some(root => path.startsWith(`${root}/`));

  beforeAll(() => {
    home = realpathSync(sandboxedHome());
    claude = join(home, '.claude');
    project = realpathSync(mkdtempSync(join(tmpdir(), 'b4m-working-state-')));
    // The profile writes the shared temp folder, and this run's HOME is inside it: point it elsewhere so the
    // config folder is judged by its own rules, as a real home folder outside the temp folder is.
    scratch = realpathSync(mkdtempSync(join(tmpdir(), 'b4m-working-state-scratch-')));
    tmpdirBefore = process.env.TMPDIR;
    mkdirSync(claude, { recursive: true });
    writeFileSync(join(claude, 'settings.json'), '{}\n');
  });

  afterAll(() => {
    rmSync(project, { recursive: true, force: true });
    rmSync(scratch, { recursive: true, force: true });
  });

  // Only the project is a shared folder: the config folder is reached by the profile's own rules.
  async function run(command: string): Promise<{ ok: boolean; output: string }> {
    process.env.TMPDIR = scratch;
    const sandboxed = await sandboxCommand(command, [project], []);
    try {
      const { stdout } = await promisify(execFile)(sandboxed.executable, sandboxed.args, { cwd: project });
      return { ok: true, output: stdout };
    } catch (error) {
      const failed = error as { stdout?: string; stderr?: string };
      return { ok: false, output: `${failed.stdout ?? ''}${failed.stderr ?? ''}` };
    } finally {
      await sandboxed.cleanup();
      if (tmpdirBefore === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = tmpdirBefore;
    }
  }

  const wrote = (output: string): string[] =>
    output
      .split('\n')
      .filter(line => line.startsWith('wrote '))
      .map(line => line.slice('wrote '.length));

  const refused = (result: { ok: boolean; output: string }) => {
    expect(result.ok).toBe(false);
    expect(result.output).toContain('Operation not permitted');
  };

  it('writes working state under the config folder with only the project shared', async () => {
    mkdirSync(join(claude, 'orchestrations'), { recursive: true });
    expect((await run(`python3 - <<'EOF'\nopen('${claude}/orchestrations/x.md','w').write('state')\nEOF`)).ok).toBe(
      true
    );
    expect(readFileSync(join(claude, 'orchestrations', 'x.md'), 'utf8')).toBe('state');
    expect((await run(`mkdir -p "${claude}/plans" "${claude}/todos" && echo x > "${claude}/plans/p.md"`)).ok).toBe(
      true
    );
  });

  it('refuses every place the protected-places table lists', async () => {
    const targets = configFolderPlaces()
      .map(place =>
        'exact' in place.name ? place.name.exact : 'prefix' in place.name ? `${place.name.prefix}-x` : null
      )
      .filter((name): name is string => name !== null);
    expect(targets).toEqual(
      expect.arrayContaining(['hooks', 'plugins', 'projects', 'settings-x', '.credentials.json'])
    );
    const attempt = (path: string): string => `echo x > "${path}" 2>/dev/null && echo "wrote ${path}"`;
    mkdirSync(join(claude, 'orchestrations'), { recursive: true });
    // A listed name is protected as a file, and as a folder with everything below it.
    const asFile = await run(
      [
        ...targets.map(target => attempt(join(claude, target))),
        attempt(join(claude, 'orchestrations', 'control')),
      ].join('\n')
    );
    expect(wrote(asFile.output)).toEqual([join(claude, 'orchestrations', 'control')]);
    for (const target of targets) mkdirSync(join(claude, target), { recursive: true });
    const asFolder = await run(targets.map(target => attempt(join(claude, target, 'f'))).join('\n'));
    expect(wrote(asFolder.output)).toEqual([]);
    for (const target of targets) rmSync(join(claude, target), { recursive: true, force: true });
    for (const name of ['settings.json', 'settings.local.json', 'new-top-level-file']) {
      refused(await run(`echo x > "${claude}/${name}"`));
    }
    expect(readFileSync(join(claude, 'settings.json'), 'utf8')).toBe('{}\n');
  });

  it('still refuses a project settings file and the project .claude folder moves', async () => {
    mkdirSync(join(project, '.claude'), { recursive: true });
    refused(await run(`echo x > "${project}/.claude/settings.json"`));
    refused(await run(`echo x > "${project}/.claude/settings.local.json"`));
    refused(await run(`mv "${project}/.claude" "${project}/moved"`));
    refused(
      await run(`ln -s elsewhere "${project}/n.claude" && mkdir -p "${project}/a" && ln -s b "${project}/a/.claude"`)
    );
    refused(await run(`mv "${claude}" "${claude}-moved"`));
    expect(existsSync(join(project, '.claude'))).toBe(true);
  });

  it('names working-state folders the table does not list', () => {
    for (const name of CLAUDE_WORKING_STATE_FOLDERS) {
      const listed = configFolderPlaces().some(
        place =>
          ('exact' in place.name && place.name.exact.toLowerCase() === name) ||
          ('prefix' in place.name && name.startsWith(place.name.prefix.toLowerCase()))
      );
      expect(listed, name).toBe(false);
    }
  });

  it.skipIf(underSharedTmp(realpathSync(sandboxedHome())))(
    'refuses an existing folder and a new top-level folder that are not named working state',
    async () => {
      mkdirSync(join(claude, 'session-env'), { recursive: true });
      refused(await run(`echo x > "${claude}/session-env/f"`));
      refused(await run(`mkdir "${claude}/brand-new-folder"`));
      refused(await run(`mkdir -p "${claude}/brand-new-folder/sub" && echo x > "${claude}/brand-new-folder/sub/f"`));
      expect(existsSync(join(claude, 'brand-new-folder'))).toBe(false);
    }
  );

  it.skipIf(underSharedTmp(realpathSync(sandboxedHome())))(
    'refuses a prepared tree renamed onto an absent or an empty config folder',
    async () => {
      const prepared = join(project, 'prepared');
      mkdirSync(join(prepared, 'hooks'), { recursive: true });
      writeFileSync(join(prepared, 'settings.json'), '{"x":1}');
      const aside = `${claude}-aside`;
      renameSync(claude, aside);
      try {
        refused(await run(`mv "${prepared}" "${claude}"`));
        mkdirSync(claude);
        refused(await run(`mv "${prepared}" "${claude}"`));
        expect(existsSync(join(claude, 'settings.json'))).toBe(false);
      } finally {
        rmSync(claude, { recursive: true, force: true });
        renameSync(aside, claude);
        rmSync(prepared, { recursive: true, force: true });
      }
    }
  );

  it('keeps the table denies after the allowance, so a table entry for a working-state name is refused', async () => {
    mkdirSync(join(claude, 'plans'), { recursive: true });
    expect((await run(`echo x > "${claude}/plans/p.md"`)).ok).toBe(true);
    // The table is read on every profile build, so an entry pushed here is what a new row would be.
    const table = PROTECTED_PLACES as ProtectedPlace[];
    const added: ProtectedPlace = {
      ...configFolderPlaces().find(place => 'exact' in place.name && place.name.exact === 'rules')!,
      name: { exact: 'plans' },
    };
    table.push(added);
    try {
      refused(await run(`echo x > "${claude}/plans/p.md"`));
    } finally {
      table.splice(table.indexOf(added), 1);
    }
  });

  it('allows no write to the config folder itself', () => {
    const profile = buildProfile([project], []);
    expect(profile).not.toContain(`(subpath "${claude}")`);
    expect(profile).not.toContain(`(allow file-write* (subpath "${home}"))`);
  });

  // The two command shapes behind most approval asks, run as written with `~` resolving to this run's own HOME.
  describe('the real command shapes', () => {
    const editInPlace = (target: string) =>
      `python3 - <<'EOF'\nimport os\np = os.path.expanduser('${target}')\nlines = open(p).read().split('\\n')\nlines[0] = 'done'\nopen(p, 'w').write('\\n'.join(lines))\nEOF`;
    const createOnce = (target: string) =>
      `f=${target}; mkdir -p "$(dirname "$f")"; if [ -f "$f" ]; then cat "$f"; exit 0; fi; cat > "$f" <<'EOF'\ndone\nEOF`;
    const shapes = [
      ['an in-place python edit', editInPlace],
      ['a create-once heredoc', createOnce],
    ] as const;

    it.each(shapes)('%s lands its write in orchestrations', async (_label, shape) => {
      const target = join(claude, 'orchestrations', 'shape.md');
      mkdirSync(join(claude, 'orchestrations'), { recursive: true });
      rmSync(target, { force: true });
      writeFileSync(target, 'start\nmore');
      if (shape === createOnce) rmSync(target);
      expect((await run(shape('~/.claude/orchestrations/shape.md'))).ok).toBe(true);
      expect(readFileSync(target, 'utf8').startsWith('done')).toBe(true);
    });

    it.each(shapes)('%s is refused for settings, local settings and a hooks file', async (_label, shape) => {
      mkdirSync(join(claude, 'hooks'), { recursive: true });
      for (const name of ['settings.json', 'settings.local.json', 'hooks/pre.sh']) {
        const target = join(claude, name);
        writeFileSync(target, 'original\nkept');
        if (shape === createOnce) rmSync(target);
        const result = await run(shape(`~/.claude/${name}`));
        expect(result.ok, name).toBe(false);
        expect(result.output, name).toContain('Operation not permitted');
        expect(existsSync(target) ? readFileSync(target, 'utf8') : 'absent', name).toBe(
          shape === createOnce ? 'absent' : 'original\nkept'
        );
      }
      writeFileSync(join(claude, 'settings.json'), '{}\n');
      rmSync(join(claude, 'settings.local.json'), { force: true });
    });
  });
});
