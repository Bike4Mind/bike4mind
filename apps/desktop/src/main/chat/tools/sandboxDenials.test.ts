import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempOutsideTemp } from '../../../../vitest.tempRoot';
import { commandEnv, launchCommand } from './commandLaunch';
import { sandboxAvailable } from './sandbox';
import { DENIAL_TAG_PREFIX, newDenialTag, parseDenialReport, tagDenyRules, watchDenials } from './sandboxDenials';
import { sandboxFailureNote } from './sandboxRouting';

vi.mock('./userPath', () => ({
  resolveUserPath: async () => process.env.PATH ?? '/usr/bin:/bin',
  resolveLoginShellVariables: async () => ({}),
}));

describe('tagDenyRules', () => {
  it('tags each deny rule and leaves every other line alone', () => {
    const profile = [
      '(version 1)',
      '(allow default)',
      '(deny file-write*)',
      '(allow file-write* (subpath "/work"))',
      '(deny file-write-create (require-all (regex #"/\\.claude$") (vnode-type SYMLINK)))',
    ].join('\n');

    expect(tagDenyRules(profile, 'b4m-sandbox-run-t').split('\n')).toEqual([
      '(version 1)',
      '(allow default)',
      '(deny file-write* (with message "b4m-sandbox-run-t"))',
      '(allow file-write* (subpath "/work"))',
      '(deny file-write-create (require-all (regex #"/\\.claude$") (vnode-type SYMLINK)) (with message "b4m-sandbox-run-t"))',
    ]);
  });
});

describe('parseDenialReport', () => {
  const tag = `${DENIAL_TAG_PREFIX}abc`;

  it('reads the operation, the target and the tag', () => {
    expect(parseDenialReport(`Sandbox: mkdir(42) deny(1) file-write-create /Users/x/out dir\n${tag}`)).toEqual({
      tag,
      denial: { operation: 'file-write-create', target: '/Users/x/out dir' },
    });
  });

  it('reads a denial that names no target', () => {
    expect(parseDenialReport(`Sandbox: launchctl(7) deny(2) job-creation\n${tag}`)?.denial).toEqual({
      operation: 'job-creation',
      target: '',
    });
  });

  it('ignores a report without a run tag, and anything that is not a report', () => {
    expect(parseDenialReport('Sandbox: suggestd(9) deny(1) file-read-data /x')).toBeNull();
    expect(parseDenialReport(`log run noninteractively ${tag}`)).toBeNull();
  });
});

describe.skipIf(!sandboxAvailable())('denials of a sandboxed run', () => {
  let project: string;
  let outside: string;

  beforeEach(async () => {
    project = realpathSync(await mkdtemp(join(tmpdir(), 'b4m-denials-project-')));
    outside = realpathSync(await mkdtempOutsideTemp('b4m-denials-outside-'));
  });

  afterEach(async () => {
    await rm(project, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  });

  async function runSandboxed(command: string): Promise<{ note: string | null; denials: unknown; output: string }> {
    const launch = await launchCommand(command, [project], [], project, { sandboxed: true });
    try {
      expect(launch.denialTag).toMatch(new RegExp(`^${DENIAL_TAG_PREFIX}`));
      const env = await commandEnv(launch);
      const watch = await watchDenials(launch.denialTag as string);
      expect(watch).not.toBeNull();
      const outcome = await new Promise<{ exitCode: number | null; stdout: string; stderr: string }>(done => {
        execFile(launch.executable, launch.args, { cwd: project, env }, (error, stdout, stderr) =>
          done({ exitCode: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr })
        );
      });
      const denials = (await watch?.finish({ settle: outcome.exitCode !== 0 })) ?? null;
      return { note: sandboxFailureNote(outcome, denials), denials, output: outcome.stdout + outcome.stderr };
    } finally {
      await launch.cleanup();
    }
  }

  it('names the path of a write outside the shared folders', async () => {
    const target = join(outside, 'written.txt');
    const { note, denials } = await runSandboxed(`echo x > '${target}'`);

    expect(denials).toContainEqual({ operation: 'file-write-create', target });
    expect(note).toContain(`file-write-create ${target}`);
    expect(note).toContain('unsandboxed: true');
  });

  it('adds no note to a command that fails for its own reasons', async () => {
    const node = process.execPath;
    for (const command of [
      `'${node}' -e "require('b4m-no-such-module')"`,
      'echo "No package found with name \'b4m-no-such-package\' in workspace" >&2; exit 1',
    ]) {
      const { note, denials, output } = await runSandboxed(command);
      expect(output.length, command).toBeGreaterThan(0);
      expect(denials, command).toEqual([]);
      expect(note, command).toBeNull();
    }
  });

  it('starts a fresh tag for every run, so concurrent runs never share denials', () => {
    expect(newDenialTag()).not.toBe(newDenialTag());
  });

  const turbo = resolve(__dirname, '../../../../../../node_modules/.bin/turbo');

  it.skipIf(!existsSync(turbo))(
    'lets turbo read a shared cache outside the shared folders without writing to it',
    async () => {
      const cache = join(outside, 'turbo-cache');
      mkdirSync(cache);
      writeFileSync(
        join(project, 'package.json'),
        JSON.stringify({ name: 'probe', private: true, packageManager: 'npm@10.0.0', workspaces: ['pkgs/*'] })
      );
      mkdirSync(join(project, 'pkgs', 'a'), { recursive: true });
      writeFileSync(
        join(project, 'pkgs', 'a', 'package.json'),
        JSON.stringify({ name: 'a', version: '1.0.0', scripts: { build: 'echo built > out.txt' } })
      );
      writeFileSync(join(project, 'turbo.json'), JSON.stringify({ tasks: { build: { outputs: ['out.txt'] } } }));
      writeFileSync(join(project, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: {} }));
      writeFileSync(join(project, '.gitignore'), '.turbo\nout.txt\n');
      execFileSync('git', ['init', '-q'], { cwd: project });
      vi.stubEnv('TURBO_CACHE_DIR', cache);
      vi.stubEnv('TURBO_TELEMETRY_DISABLED', '1');
      vi.stubEnv('TURBO_NO_UPDATE_NOTIFIER', '1');
      vi.stubEnv('TURBO_CACHE', undefined);
      try {
        // A miss is when turbo would write the cache.
        const miss = await runSandboxed(`'${turbo}' run build`);
        expect(miss.output).toMatch(/cache miss/);
        expect(miss.output).not.toMatch(/IO error|Operation not permitted/);
        expect(miss.note).toBeNull();
        expect(readdirSync(cache)).toEqual([]);

        // Seeded unsandboxed, as an earlier run in a terminal would have; a sandboxed run still restores from it.
        execFileSync(turbo, ['run', 'build'], { cwd: project, stdio: 'ignore' });
        const seeded = readdirSync(cache).sort();
        expect(seeded.length).toBeGreaterThan(0);
        await rm(join(project, 'pkgs', 'a', 'out.txt'));

        const hit = await runSandboxed(`'${turbo}' run build`);

        expect(hit.output).toMatch(/cache hit/);
        expect(await readFile(join(project, 'pkgs', 'a', 'out.txt'), 'utf8')).toBe('built\n');
        expect(readdirSync(cache).sort()).toEqual(seeded);
      } finally {
        vi.unstubAllEnvs();
      }
    },
    60_000
  );
});
