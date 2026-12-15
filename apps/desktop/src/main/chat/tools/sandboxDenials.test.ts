import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { existsSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { cpus, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempOutsideTemp } from '../../../../vitest.tempRoot';
import { commandEnv, launchCommand } from './commandLaunch';
import { seatbeltAvailable } from './sandbox';
import {
  DenialStream,
  DENIAL_TAG_PREFIX,
  MARKER_CAP_MS,
  newDenialTag,
  parseDenialReport,
  tagDenyRules,
  watchDenials,
} from './sandboxDenials';
import { sandboxDenialRecord, withLateDenialNotes } from './sandboxDenialRecord';
import { sandboxFailureNote } from './sandboxRouting';
import { sandboxRunNote } from './sandboxRunNote';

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

describe.skipIf(!seatbeltAvailable())('denials of a sandboxed run', () => {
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

  /** Runs `command` the way bash_execute does, through the marker wait and the chat's denial record. */
  async function runNoted(command: string, chatId: string): Promise<{ note: string | null; finishMs: number }> {
    const launch = await launchCommand(command, [project], [], project, { sandboxed: true });
    try {
      const env = await commandEnv(launch);
      const watch = await watchDenials(launch.denialTag as string);
      expect(watch).not.toBeNull();
      const outcome = await new Promise<{ exitCode: number | null; stdout: string; stderr: string }>(done => {
        execFile(launch.executable, launch.args, { cwd: project, env }, (error, stdout, stderr) =>
          done({ exitCode: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr })
        );
      });
      const started = performance.now();
      const note = await sandboxRunNote(outcome, watch, { chatId, command, cwd: project });
      return { note, finishMs: performance.now() - started };
    } finally {
      await launch.cleanup();
    }
  }

  it("names a blocked write in that run's result while the machine is busy", async () => {
    const busy = Array.from({ length: cpus().length * 2 }, () => spawn('/usr/bin/yes', { stdio: 'ignore' }));
    try {
      const chatId = `chat-${newDenialTag()}`;
      const target = join(outside, 'loaded.txt');
      const command = `echo x > '${target}'`;
      const { note } = await runNoted(command, chatId);

      expect(note).toContain(`file-write-create ${target}`);
      expect(sandboxDenialRecord.wasDeniedRecently(chatId, command, project)).toBe(true);
    } finally {
      for (const child of busy) child.kill();
    }
  }, 30_000);

  it('carries a report that arrives past the cap into the next result and the denial record', async () => {
    const chatId = `chat-${newDenialTag()}`;
    const target = join(outside, 'late.txt');
    // The write happens in a child left running after the command exits, so its report comes past the cap.
    const command = `(sleep ${(MARKER_CAP_MS + 500) / 1000}; echo x > '${target}') >/dev/null 2>&1 & exit 3`;
    const { note, finishMs } = await runNoted(command, chatId);

    expect(note).toBeNull();
    expect(finishMs).toBeLessThan(MARKER_CAP_MS);
    expect(withLateDenialNotes(chatId, 'next')).toBe('next');

    const deadline = performance.now() + 10_000;
    while (!sandboxDenialRecord.wasDeniedRecently(chatId, command, project) && performance.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    expect(sandboxDenialRecord.wasDeniedRecently(chatId, command, project)).toBe(true);
    const next = withLateDenialNotes(chatId, 'next');
    expect(next).toContain(command.slice(0, 60));
    expect(next).toContain(`file-write-create ${target}`);
    expect(withLateDenialNotes(chatId, 'after')).toBe('after');
  }, 30_000);

  it('adds no note to a plain failing command and returns within the budget', async () => {
    const chatId = `chat-${newDenialTag()}`;
    const command = 'echo "not found" >&2; exit 1';
    const { note, finishMs } = await runNoted(command, chatId);

    expect(note).toBeNull();
    expect(finishMs).toBeLessThan(MARKER_CAP_MS);
    expect(sandboxDenialRecord.wasDeniedRecently(chatId, command, project)).toBe(false);
  });

  it('names the path of a write outside the shared folders', async () => {
    // A report made while the shared stream is still starting can be missed, so a first run warms it.
    await runSandboxed(`echo x > '${join(outside, 'warm-up.txt')}'`, { expectDenial: true });
    const target = join(outside, 'written.txt');
    const { note, denials } = await runSandboxed(`echo x > '${target}'`, { expectDenial: true });

    expect(denials).toContainEqual({ operation: 'file-write-create', target });
    expect(note).toContain(`file-write-create ${target}`);
    expect(note).toContain('unsandboxed: true');
  }, 20_000);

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
  const probeChild = () => Object.assign(new EventEmitter(), { unref: () => undefined }) as unknown as ChildProcess;
  const echoMarker = (tag: string) =>
    logs.at(-1)?.report(tag, 'Sandbox: sandbox-exec(9) deny(1) process-exec* /usr/bin/false');
  const markerTag = (profile: string) => /with message "([^"]+)"/.exec(profile)?.[1] as string;
  /** Answers the stream's readiness markers at once; run markers only when `runMarkers` is set. */
  const markerProbe = (before: Array<[string, string]> = [], delayMs = 5, runMarkers = true) =>
    vi.fn((profile: string) => {
      const tag = markerTag(profile);
      if (tag.startsWith(`${DENIAL_TAG_PREFIX}ready-`)) queueMicrotask(() => echoMarker(tag));
      else if (runMarkers) {
        setTimeout(() => {
          for (const [runTag, report] of before) logs.at(-1)?.report(runTag, report);
          echoMarker(tag);
        }, delayMs);
      }
      return probeChild();
    });
  const newStream = (probe = markerProbe()) => new DenialStream(spawnFake, () => clock, probe);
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

  it('waits for the marker, keeps the reports before it, and hands later ones to onLate', async () => {
    const tag = `${DENIAL_TAG_PREFIX}1`;
    const probe = markerProbe([[tag, 'Sandbox: mkdir(5) deny(1) file-write-create /a']], 50);
    const stream = newStream(probe);
    const watch = await stream.watch(tag);
    const late = vi.fn();

    const denials = await watch?.finish({ waitMs: 0, untilMarker: true, onLate: late });
    expect(denials).toEqual([{ operation: 'file-write-create', target: '/a' }]);
    expect(probe.mock.calls.filter(([profile]) => markerTag(profile).includes('-marker-'))).toHaveLength(1);

    logs[0]?.report(tag, 'Sandbox: mkdir(5) deny(1) file-write-create /a');
    logs[0]?.report(tag, 'Sandbox: mkdir(5) deny(1) file-write-create /b');
    await flush();
    expect(late.mock.calls).toEqual([[{ operation: 'file-write-create', target: '/b' }]]);
    stream.stop();
  });

  it('gives up on a marker at the cap, then uses the fixed wait for a while', async () => {
    vi.useFakeTimers();
    try {
      const probe = markerProbe([], 0, false);
      const stream = newStream(probe);
      for (let run = 1; run <= 3; run++) {
        const watch = await stream.watch(`${DENIAL_TAG_PREFIX}${run}`);
        const finished = watch?.finish({ waitMs: 0, untilMarker: true });
        await vi.advanceTimersByTimeAsync(MARKER_CAP_MS);
        expect(await finished).toEqual([]);
      }
      const runMarkers = () => probe.mock.calls.filter(([profile]) => markerTag(profile).includes('-marker-')).length;
      expect(runMarkers()).toBe(3);

      const after = await stream.watch(`${DENIAL_TAG_PREFIX}4`);
      const fixed = after?.finish({ waitMs: 25, untilMarker: true });
      await vi.advanceTimersByTimeAsync(25);
      expect(await fixed).toEqual([]);
      expect(runMarkers()).toBe(3);
      stream.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('counts the stream ready only once it reads back a marker', async () => {
    let answer = false;
    const probe = vi.fn((profile: string) => {
      if (answer) queueMicrotask(() => echoMarker(markerTag(profile)));
      return probeChild();
    });
    const stream = newStream(probe);
    let ready = false;
    const watching = stream.watch(`${DENIAL_TAG_PREFIX}1`).then(watch => {
      ready = true;
      return watch;
    });
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(ready).toBe(false);
    answer = true;

    expect(await watching).not.toBeNull();
    expect(probe.mock.calls.length).toBeGreaterThan(1);
    stream.stop();
  });

  it('counts the stream ready when the marker comes back slower than it is resent', async () => {
    const probe = vi.fn((profile: string) => {
      const tag = markerTag(profile);
      setTimeout(() => echoMarker(tag), 150);
      return probeChild();
    });
    const stream = newStream(probe);
    const started = performance.now();

    expect(await stream.watch(`${DENIAL_TAG_PREFIX}1`)).not.toBeNull();
    expect(performance.now() - started).toBeLessThan(1_000);
    stream.stop();
  });

  it('ends a marker wait at once when the stream dies, without distrusting markers', async () => {
    const stream = newStream(markerProbe([], 0, false));
    const watch = await stream.watch(`${DENIAL_TAG_PREFIX}1`);
    const started = performance.now();
    const finished = watch?.finish({ waitMs: 0, untilMarker: true });
    await flush();
    logs[0]?.emit('exit', 1, null);

    expect(await finished).toBeNull();
    expect(performance.now() - started).toBeLessThan(MARKER_CAP_MS);
    stream.stop();
  });

  it('falls back to the fixed wait when the marker cannot be sent', async () => {
    const probe = vi.fn((): ChildProcess => {
      throw new Error('spawn failed');
    });
    const stream = new DenialStream(spawnFake, () => clock, probe);
    const watch = await stream.watch(`${DENIAL_TAG_PREFIX}1`);
    const started = performance.now();

    expect(await watch?.finish({ waitMs: 20, untilMarker: true })).toEqual([]);
    expect(performance.now() - started).toBeLessThan(MARKER_CAP_MS);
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
