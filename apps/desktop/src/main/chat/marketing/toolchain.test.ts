import { describe, expect, it, vi } from 'vitest';
import { HYPERFRAMES_VERSION, Toolchain, type ExecFn } from './toolchain';

type Reply = { stdout?: string; stderr?: string; code?: number } | Error;

function fakeExec(replies: Record<string, Reply>) {
  const exec = vi.fn<ExecFn>(async (file, args) => {
    const reply = replies[file === 'npx' && args.includes('doctor') ? 'doctor' : file] ?? { stdout: 'ok' };
    if (reply instanceof Error) throw reply;
    return { stdout: reply.stdout ?? '', stderr: reply.stderr ?? '', code: reply.code ?? 0 };
  });
  return exec;
}

const healthy = {
  node: { stdout: 'v22.3.0' },
  npx: { stdout: '10.0.0' },
  ffmpeg: { stdout: 'ffmpeg version 7.0\nmore' },
  ffprobe: { stdout: 'ffprobe version 7.0' },
  doctor: { stdout: JSON.stringify({ ok: true, checks: [] }) },
};

describe('Toolchain', () => {
  it('reports node < 22 and missing ffmpeg as two problems', async () => {
    const exec = fakeExec({
      ...healthy,
      node: { stdout: 'v20.11.0' },
      ffmpeg: Object.assign(new Error('spawn ffmpeg ENOENT'), { code: 'ENOENT' }),
    });
    const report = await new Toolchain(exec, () => '/usr/bin').preflight();
    expect(report.ok).toBe(false);
    if (report.ok) return;
    expect(report.problems).toHaveLength(2);
    expect(report.problems[0]).toMatch(/Node\.js v20\.11\.0 is too old/);
    expect(report.problems[1]).toBe('ffmpeg is not on your PATH. Install ffmpeg: brew install ffmpeg');
    expect(exec.mock.calls.some(([, args]) => args.includes('doctor'))).toBe(false);
  });

  it('runs doctor once per app run', async () => {
    const exec = fakeExec(healthy);
    const toolchain = new Toolchain(exec, () => '/usr/bin');
    expect(await toolchain.preflight()).toMatchObject({ ok: true, node: 'v22.3.0', ffmpeg: 'ffmpeg version 7.0' });
    await toolchain.preflight();
    expect(exec.mock.calls.filter(([, args]) => args.includes('doctor'))).toHaveLength(1);
  });

  it('uses the user PATH for every probe', async () => {
    const exec = fakeExec(healthy);
    await new Toolchain(exec, () => '/custom/bin').preflight();
    for (const [, , options] of exec.mock.calls) expect(options.env?.PATH).toBe('/custom/bin');
  });

  it('turns a failing doctor check into a problem', async () => {
    const doctor = {
      stdout: JSON.stringify({ ok: false, checks: [{ name: 'Chrome', ok: false, detail: 'missing' }] }),
    };
    const report = await new Toolchain(fakeExec({ ...healthy, doctor }), () => '/usr/bin').preflight();
    expect(report).toMatchObject({ ok: false });
    if (!report.ok) expect(report.problems[0]).toContain('Chrome (missing)');
  });

  it('invocations pin the hyperframes version', () => {
    const lines = new Toolchain(fakeExec(healthy), () => '').invocations();
    expect(lines.filter(line => line.includes('hyperframes'))).not.toHaveLength(0);
    for (const line of lines.filter(line => line.includes('hyperframes'))) {
      expect(line).toContain(`hyperframes@${HYPERFRAMES_VERSION}`);
    }
  });

  it('invocations list the git commands the candidates step runs', () => {
    const lines = new Toolchain(fakeExec(healthy), () => '').invocations();
    expect(lines.filter(line => line.startsWith('git '))).toEqual([
      'git fetch origin <default branch>',
      'git log --first-parent origin/<default branch>',
      'git show --stat <commit>',
    ]);
  });

  it.each([
    ['v22.1.0', true],
    ['v21.9.0', false],
    ['v100.0.0', true],
    ['not-a-version', false],
  ])('judges node %s (ok: %s)', async (version, ok) => {
    const report = await new Toolchain(
      fakeExec({ ...healthy, node: { stdout: version } }),
      () => '/usr/bin'
    ).preflight();
    expect(report.ok).toBe(ok);
  });

  it('ignores stderr noise when reading the node version', async () => {
    const node = { stdout: 'v22.1.0', stderr: 'v18.0.0 warning' };
    expect((await new Toolchain(fakeExec({ ...healthy, node }), () => '/usr/bin').preflight()).ok).toBe(true);
  });

  it('passes the abort signal to every probe and to doctor', async () => {
    const exec = fakeExec(healthy);
    const controller = new AbortController();
    await new Toolchain(exec, () => '/usr/bin').preflight(controller.signal);
    expect(exec.mock.calls).toHaveLength(5);
    for (const [, , options] of exec.mock.calls) expect(options.signal).toBe(controller.signal);
  });

  it('drops relative PATH entries', () => {
    const toolchain = new Toolchain(fakeExec(healthy), () =>
      ['/usr/bin', '', '.', 'node_modules/.bin', '/opt/bin'].join(':')
    );
    expect(toolchain.env().PATH).toBe('/usr/bin:/opt/bin');
  });
});
