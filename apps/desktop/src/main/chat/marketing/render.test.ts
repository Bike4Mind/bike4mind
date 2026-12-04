import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { renderCut } from './render';
import { Toolchain, type ExecFn } from './toolchain';

interface Setup {
  checkJson?: unknown;
  duration?: string;
}

async function setup({ checkJson = { ok: true }, duration = '20.0' }: Setup = {}) {
  const runFolder = await realpath(await mkdtemp(join(tmpdir(), 'render-test-')));
  const compositionDir = join(runFolder, 'composition');
  await mkdir(compositionDir, { recursive: true });
  const exec = vi.fn<ExecFn>(async (file, args) => {
    if (args.includes('check')) return { stdout: JSON.stringify(checkJson), stderr: '', code: 0 };
    if (args.includes('render')) {
      await mkdir(join(runFolder, 'out'), { recursive: true });
      await writeFile(join(runFolder, 'out', args[args.indexOf('--output') + 1]!.split('/').pop()!), 'video');
      return { stdout: '', stderr: '', code: 0 };
    }
    if (file === 'ffprobe') return { stdout: `${duration}\n`, stderr: '', code: 0 };
    return { stdout: '', stderr: '', code: 0 };
  });
  const toolchain = new Toolchain(exec, () => '/usr/bin');
  return { runFolder, compositionDir, exec, toolchain, signal: new AbortController().signal };
}

describe('renderCut', () => {
  it('renders, measures and posters a cut under out/', async () => {
    const s = await setup();
    const result = await renderCut(s.toolchain, s.exec, {
      compositionDir: s.compositionDir,
      runFolder: s.runFolder,
      aspect: '9:16',
      signal: s.signal,
    });
    expect(result).toMatchObject({
      videoPath: join(s.runFolder, 'out', '9x16.mp4'),
      posterPath: join(s.runFolder, 'out', '9x16.jpg'),
      durationMs: 20_000,
      bytes: 5,
    });
    const render = s.exec.mock.calls.find(([, args]) => args.includes('render'))!;
    expect(render[1]).toEqual(expect.arrayContaining(['--video-bitrate', '3500k']));
    expect(render[2].timeoutMs).toBe(600_000);
  });

  it('refuses a composition dir outside the run folder', async () => {
    const s = await setup();
    const outside = await mkdtemp(join(tmpdir(), 'render-outside-'));
    await expect(
      renderCut(s.toolchain, s.exec, {
        compositionDir: outside,
        runFolder: s.runFolder,
        aspect: '9:16',
        signal: s.signal,
      })
    ).rejects.toThrow(/not inside the run folder/);
    expect(s.exec).not.toHaveBeenCalled();
  });

  it('stops when check reports errors and never renders, naming at most 20 issues', async () => {
    const findings = Array.from({ length: 25 }, (_, index) => ({ severity: 'error', message: `problem ${index}` }));
    const s = await setup({ checkJson: { ok: false, lint: { findings } } });
    const failure = renderCut(s.toolchain, s.exec, {
      compositionDir: s.compositionDir,
      runFolder: s.runFolder,
      aspect: '16:9',
      signal: s.signal,
    });
    await expect(failure).rejects.toThrow(/25 error\(s\) \(and 5 more\)/);
    await expect(failure).rejects.toThrow(/problem 19/);
    await expect(failure).rejects.not.toThrow(/problem 20/);
    expect(s.exec.mock.calls.some(([, args]) => args.includes('render'))).toBe(false);
  });

  it('refuses a cut shorter than 15 s', async () => {
    const s = await setup({ duration: '14.2' });
    await expect(
      renderCut(s.toolchain, s.exec, {
        compositionDir: s.compositionDir,
        runFolder: s.runFolder,
        aspect: '9:16',
        signal: s.signal,
      })
    ).rejects.toThrow(/between 15 and 25 s/);
    expect(s.exec.mock.calls.some(([file]) => file === 'ffmpeg')).toBe(false);
  });

  it('accepts up to 25.5 s and refuses beyond', async () => {
    const accepted = await setup({ duration: '25.4' });
    await expect(
      renderCut(accepted.toolchain, accepted.exec, {
        compositionDir: accepted.compositionDir,
        runFolder: accepted.runFolder,
        aspect: '9:16',
        signal: accepted.signal,
      })
    ).resolves.toMatchObject({ durationMs: 25_400 });
    const refused = await setup({ duration: '25.6' });
    await expect(
      renderCut(refused.toolchain, refused.exec, {
        compositionDir: refused.compositionDir,
        runFolder: refused.runFolder,
        aspect: '9:16',
        signal: refused.signal,
      })
    ).rejects.toThrow(/between 15 and 25 s/);
  });

  it('passes the abort signal to every exec', async () => {
    const s = await setup();
    const controller = new AbortController();
    await renderCut(s.toolchain, s.exec, {
      compositionDir: s.compositionDir,
      runFolder: s.runFolder,
      aspect: '9:16',
      signal: controller.signal,
    });
    expect(s.exec.mock.calls.length).toBe(4);
    for (const [, , options] of s.exec.mock.calls) expect(options.signal).toBe(controller.signal);
  });

  it('runs check and render from the run folder, not the composition', async () => {
    const s = await setup();
    await renderCut(s.toolchain, s.exec, {
      compositionDir: s.compositionDir,
      runFolder: s.runFolder,
      aspect: '9:16',
      signal: s.signal,
    });
    for (const [, args, options] of s.exec.mock.calls.filter(
      ([, args]) => args.includes('check') || args.includes('render')
    )) {
      expect(options.cwd).toBe(s.runFolder);
      expect(args).toContain(s.compositionDir);
    }
  });

  it('reports the stderr tail when check prints no JSON and fails', async () => {
    const s = await setup();
    const stderr = Array.from({ length: 60 }, (_, index) => `line ${index}`).join('\n');
    s.exec.mockResolvedValueOnce({ stdout: 'Error: boom', stderr, code: 2 });
    const failure = renderCut(s.toolchain, s.exec, {
      compositionDir: s.compositionDir,
      runFolder: s.runFolder,
      aspect: '9:16',
      signal: s.signal,
    });
    await expect(failure).rejects.toThrow(/exit 2/);
    await expect(failure).rejects.toThrow(/line 59/);
    await expect(failure).rejects.not.toThrow(/line 19\b/);
  });
});
