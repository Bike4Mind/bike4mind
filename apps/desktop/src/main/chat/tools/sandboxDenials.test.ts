import { execFile, execFileSync, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { existsSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempOutsideTemp } from '../../../../vitest.tempRoot';
import { commandEnv, launchCommand } from './commandLaunch';
import { sandboxAvailable } from './sandbox';
import {
  DenialStream,
  DENIAL_TAG_PREFIX,
  newDenialTag,
  parseDenialReport,
  tagDenyRules,
  watchDenials,
} from './sandboxDenials';
import { sandboxFailureNote } from './sandboxRouting';

vi.mock('./userPath', () => ({
  resolveUserPath: async () => process.env.PATH ?? '/usr/bin:/bin',
  resolveLoginShellVariables: async () => ({}),
}));

function findOnPath(program: string): string | null {
  const folders = (process.env.PATH ?? '').split(delimiter).filter(Boolean);
  return folders.map(folder => join(folder, program)).find(path => existsSync(path)) ?? null;
}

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

  async function runSandboxed(
    command: string,
    { expectDenial = false } = {}
  ): Promise<{ note: string | null; denials: unknown; output: string }> {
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
      // `log stream` can deliver a report most of a second after the exit on a loaded machine, so a run expected to
      // be denied waits for its first denial; one that never arrives still fails after the cap.
      const wait = expectDenial ? { waitMs: 5_000, untilDenial: true } : { waitMs: outcome.exitCode === 0 ? 0 : 25 };
      const denials = (await watch?.finish(wait)) ?? null;
      return { note: sandboxFailureNote(outcome, denials), denials, output: outcome.stdout + outcome.stderr };
    } finally {
      await launch.cleanup();
    }
  }

  // TEMPORARY diagnostic for the CI runner; removed before review.
  it('DIAG reports how late a denial arrives on this machine', async () => {
    const results: unknown[] = [];
    for (let i = 0; i < 5; i++) {
      const target = join(outside, `diag-${i}.txt`);
      const launch = await launchCommand(`echo x > '${target}'`, [project], [], project, { sandboxed: true });
      try {
        const env = await commandEnv(launch);
        const watch = await watchDenials(launch.denialTag as string);
        const started = Date.now();
        await new Promise(done => execFile(launch.executable, launch.args, { cwd: project, env }, () => done(null)));
        const exited = Date.now();
        const denials = await watch?.finish({ waitMs: 5_000, untilDenial: true });
        const shown = await new Promise<string>(done =>
          execFile(
            '/usr/bin/log',
            [
              'show',
              '--last',
              '1m',
              '--style',
              'compact',
              '--predicate',
              `eventMessage CONTAINS "${launch.denialTag}"`,
            ],
            (_error, stdout) => done(stdout)
          )
        );
        results.push({
          runMs: exited - started,
          reportAfterExitMs: denials && denials.length > 0 ? Date.now() - exited : null,
          denials,
          logShowLines: shown.split('\n').filter(line => line.includes('deny')).length,
        });
      } finally {
        await launch.cleanup();
      }
    }
    process.stderr.write(`B4M_DENIAL_DIAG ${JSON.stringify(results)}\n`);
  }, 120_000);

  it('names the path of a write outside the shared folders', async () => {
    const target = join(outside, 'written.txt');
    const { note, denials } = await runSandboxed(`echo x > '${target}'`, { expectDenial: true });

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

  // From PATH, where pnpm puts the workspace's bin folder, so the test reads nothing outside this package.
  const turbo = findOnPath('turbo');

  it.skipIf(!turbo)(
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
        const miss = await runSandboxed(`'${turbo as string}' run build`);
        expect(miss.output).toMatch(/cache miss/);
        expect(miss.output).not.toMatch(/IO error|Operation not permitted/);
        expect(miss.note).toBeNull();
        expect(readdirSync(cache)).toEqual([]);

        // Seeded unsandboxed, as an earlier run in a terminal would have; a sandboxed run still restores from it.
        execFileSync(turbo as string, ['run', 'build'], { cwd: project, stdio: 'ignore' });
        const seeded = readdirSync(cache).sort();
        expect(seeded.length).toBeGreaterThan(0);
        await rm(join(project, 'pkgs', 'a', 'out.txt'));

        const hit = await runSandboxed(`'${turbo as string}' run build`);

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

describe('DenialStream', () => {
  class FakeLog extends EventEmitter {
    readonly stdout = Object.assign(new PassThrough(), { unref: () => undefined });
    readonly kill = vi.fn(() => {
      this.emit('exit', null, 'SIGTERM');
      return true;
    });
    unref(): void {}
    say(line: string): void {
      this.stdout.write(`${line}\n`);
    }
    report(tag: string, report: string): void {
      this.say(JSON.stringify({ eventMessage: `${report}\n${tag}` }));
    }
  }

  let logs: FakeLog[];
  let clock: number;
  const spawnFake = vi.fn(() => {
    const log = new FakeLog();
    logs.push(log);
    queueMicrotask(() => log.say('Filtering the log data using "..."'));
    return log as unknown as ChildProcess;
  });
  const newStream = () => new DenialStream(spawnFake, () => clock);
  const flush = () => new Promise(resolve => setTimeout(resolve, 0));

  beforeEach(() => {
    logs = [];
    clock = 0;
    spawnFake.mockClear();
  });

  it('gives each run only the reports bearing its own tag', async () => {
    const stream = newStream();
    const first = await stream.watch(`${DENIAL_TAG_PREFIX}1`);
    const second = await stream.watch(`${DENIAL_TAG_PREFIX}2`);
    logs[0]?.report(`${DENIAL_TAG_PREFIX}1`, 'Sandbox: mkdir(5) deny(1) file-write-create /a');
    logs[0]?.report(`${DENIAL_TAG_PREFIX}2`, '3 duplicate report for Sandbox: ls(6) deny(1) file-read-data /b');
    await flush();

    expect(await first?.finish({ waitMs: 0 })).toEqual([{ operation: 'file-write-create', target: '/a' }]);
    expect(await second?.finish({ waitMs: 0 })).toEqual([{ operation: 'file-read-data', target: '/b' }]);
    expect(spawnFake).toHaveBeenCalledTimes(1);
    stream.stop();
  });

  it('ends a wait for a denial as soon as one arrives', async () => {
    const stream = newStream();
    const watch = await stream.watch(`${DENIAL_TAG_PREFIX}1`);
    const started = performance.now();
    const finished = watch?.finish({ waitMs: 5_000, untilDenial: true });
    logs[0]?.report(`${DENIAL_TAG_PREFIX}1`, 'Sandbox: mkdir(5) deny(1) file-write-create /a');

    expect(await finished).toHaveLength(1);
    expect(performance.now() - started).toBeLessThan(1_000);
    stream.stop();
  });

  it('reports the denials as unknown when the stream ends during the run, and starts a new one after', async () => {
    const stream = newStream();
    const watch = await stream.watch(`${DENIAL_TAG_PREFIX}1`);
    logs[0]?.emit('exit', 1, null);

    expect(await watch?.finish({ waitMs: 0 })).toBeNull();
    expect(await stream.watch(`${DENIAL_TAG_PREFIX}2`)).not.toBeNull();
    expect(spawnFake).toHaveBeenCalledTimes(2);
    stream.stop();
  });

  it('runs without the stream when it cannot start, and does not retry it on every run', async () => {
    spawnFake.mockImplementationOnce(() => {
      throw new Error('spawn failed');
    });
    const stream = newStream();

    expect(await stream.watch(`${DENIAL_TAG_PREFIX}1`)).toBeNull();
    expect(await stream.watch(`${DENIAL_TAG_PREFIX}2`)).toBeNull();
    expect(spawnFake).toHaveBeenCalledTimes(1);

    clock = 120_000;
    expect(await stream.watch(`${DENIAL_TAG_PREFIX}3`)).not.toBeNull();
    stream.stop();
  });

  it('counts a stream that exits before it starts as failed', async () => {
    spawnFake.mockImplementationOnce(() => {
      const log = new FakeLog();
      logs.push(log);
      queueMicrotask(() => log.emit('exit', 64, null));
      return log as unknown as ChildProcess;
    });
    const stream = newStream();

    expect(await stream.watch(`${DENIAL_TAG_PREFIX}1`)).toBeNull();
    expect(await stream.watch(`${DENIAL_TAG_PREFIX}2`)).toBeNull();
    expect(spawnFake).toHaveBeenCalledTimes(1);
  });

  it('stops the stream a while after its last run, and at once on stop', async () => {
    vi.useFakeTimers();
    try {
      const stream = newStream();
      const watch = await stream.watch(`${DENIAL_TAG_PREFIX}1`);
      watch?.release();
      expect(logs[0]?.kill).not.toHaveBeenCalled();
      vi.advanceTimersByTime(60_000);
      expect(logs[0]?.kill).toHaveBeenCalled();

      await stream.watch(`${DENIAL_TAG_PREFIX}2`);
      stream.stop();
      expect(logs[1]?.kill).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
