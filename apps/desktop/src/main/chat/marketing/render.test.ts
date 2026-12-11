import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { checkComposition, checkHyperframesOnly, renderCut } from './render';
import { Toolchain, type ExecFn } from './toolchain';

interface Setup {
  checkJson?: unknown;
  /** Replaces the whole `hyperframes check` result. */
  checkOutput?: { stdout: string; stderr: string; code: number };
  /** What ffprobe reports for the rendered cut. */
  duration?: string;
  /** What ffprobe reports for the narration. */
  voiceDuration?: string;
  /** The composition's declared length. */
  videoSeconds?: string;
}

async function setup({
  checkJson = { ok: true },
  checkOutput,
  duration = '20.0',
  voiceDuration = '19.0',
  videoSeconds = '20',
}: Setup = {}) {
  const runFolder = await realpath(await mkdtemp(join(tmpdir(), 'render-test-')));
  const compositionDir = join(runFolder, 'composition');
  await mkdir(compositionDir, { recursive: true });
  await writeFile(
    join(compositionDir, 'index.html'),
    `<div id="root" data-composition-id="main" data-duration="${videoSeconds}">` +
      '<audio id="voice" data-start="0" src="voice/narration.mp3"></audio></div>'
  );
  await mkdir(join(runFolder, 'voice'), { recursive: true });
  await writeFile(join(runFolder, 'voice', 'narration.mp3'), 'mp3');
  const exec = vi.fn<ExecFn>(async (file, args) => {
    if (args.includes('check')) return checkOutput ?? { stdout: JSON.stringify(checkJson), stderr: '', code: 0 };
    if (args.includes('render')) {
      await mkdir(join(runFolder, 'out'), { recursive: true });
      await writeFile(join(runFolder, 'out', args[args.indexOf('--output') + 1]!.split('/').pop()!), 'video');
      return { stdout: '', stderr: '', code: 0 };
    }
    if (file === 'ffprobe') {
      const measured = args.at(-1)?.endsWith('.mp3') ? voiceDuration : duration;
      return { stdout: `${measured}\n`, stderr: '', code: 0 };
    }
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
    expect(s.exec.mock.calls.length).toBe(5);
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
    const stderr = Array.from({ length: 60 }, (_, index) => `line ${index}`).join('\n');
    const s = await setup({ checkOutput: { stdout: 'Error: boom', stderr, code: 2 } });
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

  it('never renders a composition whose narration leaves the end silent', async () => {
    const s = await setup({ voiceDuration: '12.3', videoSeconds: '20' });
    const beforeRender = vi.fn();

    await expect(
      renderCut(s.toolchain, s.exec, {
        compositionDir: s.compositionDir,
        runFolder: s.runFolder,
        aspect: '9:16',
        signal: s.signal,
        beforeRender,
      })
    ).rejects.toThrow(/without narration/);
    expect(beforeRender).not.toHaveBeenCalled();
    expect(s.exec.mock.calls.some(([, args]) => args.includes('render'))).toBe(false);
  });

  it('runs beforeRender once the check passes and stops the render when it throws', async () => {
    const s = await setup();
    const beforeRender = vi.fn(() => {
      throw new Error('Refused: this run has used its 6 renders.');
    });

    await expect(
      renderCut(s.toolchain, s.exec, {
        compositionDir: s.compositionDir,
        runFolder: s.runFolder,
        aspect: '9:16',
        signal: s.signal,
        beforeRender,
      })
    ).rejects.toThrow(/6 renders/);

    expect(beforeRender).toHaveBeenCalledOnce();
    expect(s.exec.mock.calls.some(([, args]) => args.includes('render'))).toBe(false);
  });

  it('never runs beforeRender when the check fails', async () => {
    const s = await setup({ checkJson: { ok: false, lint: { findings: [{ severity: 'error', message: 'bad' }] } } });
    const beforeRender = vi.fn();

    await expect(
      renderCut(s.toolchain, s.exec, {
        compositionDir: s.compositionDir,
        runFolder: s.runFolder,
        aspect: '9:16',
        signal: s.signal,
        beforeRender,
      })
    ).rejects.toThrow(/lint: bad/);
    expect(beforeRender).not.toHaveBeenCalled();
  });
});

describe('checkComposition', () => {
  it('copies the run screens and voice into the composition, then only checks it', async () => {
    const s = await setup();
    await mkdir(join(s.runFolder, 'screens'), { recursive: true });
    await writeFile(join(s.runFolder, 'screens', 'home-1080x1920.png'), 'png');

    await checkComposition(s.toolchain, s.exec, {
      compositionDir: s.compositionDir,
      runFolder: s.runFolder,
      signal: s.signal,
    });

    expect(await readFile(join(s.compositionDir, 'screens', 'home-1080x1920.png'), 'utf8')).toBe('png');
    expect(await readFile(join(s.compositionDir, 'voice', 'narration.mp3'), 'utf8')).toBe('mp3');
    expect(s.exec.mock.calls.map(([file]) => file)).toEqual(['ffprobe', 'npx']);
    expect(s.exec.mock.calls[0]?.[1].at(-1)).toBe(join(s.compositionDir, 'voice', 'narration.mp3'));
    expect(s.exec.mock.calls[1]?.[1]).toEqual(expect.arrayContaining(['check', '--json', s.compositionDir]));
  });

  it('refuses a narration that leaves the end silent before running hyperframes check', async () => {
    const s = await setup({ voiceDuration: '12.3', videoSeconds: '20' });

    await expect(
      checkComposition(s.toolchain, s.exec, {
        compositionDir: s.compositionDir,
        runFolder: s.runFolder,
        signal: s.signal,
      })
    ).rejects.toThrow(/leaving 7\.7 s without narration/);
    expect(s.exec.mock.calls.some(([, args]) => args.includes('check'))).toBe(false);
  });

  it('checkHyperframesOnly skips the narration gate, for the voiceless starters', async () => {
    const s = await setup({ voiceDuration: '12.3', videoSeconds: '20' });

    await checkHyperframesOnly(s.toolchain, s.exec, {
      compositionDir: s.compositionDir,
      runFolder: s.runFolder,
      signal: s.signal,
    });
    expect(s.exec.mock.calls.map(([file]) => file)).toEqual(['npx']);
  });

  it('throws the error findings', async () => {
    const s = await setup({
      checkJson: { ok: false, layout: { findings: [{ severity: 'error', message: 'hidden' }] } },
    });

    await expect(
      checkComposition(s.toolchain, s.exec, {
        compositionDir: s.compositionDir,
        runFolder: s.runFolder,
        signal: s.signal,
      })
    ).rejects.toThrow(/layout: hidden/);
  });

  it('refuses a composition dir outside the run folder without running anything', async () => {
    const s = await setup();
    const outside = await mkdtemp(join(tmpdir(), 'check-outside-'));

    await expect(
      checkComposition(s.toolchain, s.exec, { compositionDir: outside, runFolder: s.runFolder, signal: s.signal })
    ).rejects.toThrow(/not inside the run folder/);
    expect(s.exec).not.toHaveBeenCalled();
  });
});
