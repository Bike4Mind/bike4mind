import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Callback = (error: (Error & { code?: unknown; killed?: boolean }) | null, stdout: string, stderr: string) => void;

const execFile = vi.fn();
const findOnPath = vi.fn();
const loginVariables: Record<string, string> = {};

vi.mock('node:child_process', () => ({ execFile: (...args: unknown[]) => execFile(...args) }));
vi.mock('../../tools/userPath', () => ({
  resolveUserPath: async () => '/usr/bin',
  resolveLoginShellVariables: async () => loginVariables,
  findOnPath: (name: string) => findOnPath(name),
}));

const { findHyperframes, forgetHyperframes, HyperframesExitError, runHyperframes, resetHyperframesLookupForTests } =
  await import('./hyperframesCli');

function answer(error: Parameters<Callback>[0], stdout = '', stderr = '') {
  execFile.mockImplementationOnce((_file: string, _args: string[], _opts: unknown, callback: Callback) =>
    callback(error, stdout, stderr)
  );
}

beforeEach(() => {
  execFile.mockReset();
  findOnPath.mockReset();
  resetHyperframesLookupForTests();
  for (const key of Object.keys(loginVariables)) delete loginVariables[key];
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('findHyperframes', () => {
  it('prefers a hyperframes binary on PATH', async () => {
    findOnPath.mockImplementation(async (name: string) => (name === 'hyperframes' ? '/bin/hyperframes' : '/bin/npx'));
    expect(await findHyperframes()).toEqual({ command: '/bin/hyperframes', args: [] });
    expect(execFile).not.toHaveBeenCalled();
  });

  it('falls back to a copy npx resolves without installing', async () => {
    findOnPath.mockImplementation(async (name: string) => (name === 'npx' ? '/bin/npx' : null));
    answer(null, '0.10.46');
    expect(await findHyperframes()).toEqual({ command: '/bin/npx', args: ['--no-install', 'hyperframes'] });
    expect(execFile.mock.calls[0][0]).toBe('/bin/npx');
    expect(execFile.mock.calls[0][1]).toEqual(['--no-install', 'hyperframes', '--version']);
  });

  it('returns null when neither is there, and remembers it for a while', async () => {
    findOnPath.mockImplementation(async (name: string) => (name === 'npx' ? '/bin/npx' : null));
    answer(new Error('npx canceled due to missing packages'));
    expect(await findHyperframes()).toBeNull();
    expect(await findHyperframes()).toBeNull();
    expect(findOnPath).toHaveBeenCalledTimes(2);
  });

  it('caches a found CLI and shares one lookup between concurrent callers', async () => {
    findOnPath.mockImplementation(async (name: string) => (name === 'hyperframes' ? '/bin/hyperframes' : null));
    await Promise.all([findHyperframes(), findHyperframes()]);
    const copy = await findHyperframes();
    copy?.args.push('mutated');
    expect(await findHyperframes()).toEqual({ command: '/bin/hyperframes', args: [] });
    expect(findOnPath).toHaveBeenCalledTimes(1);
  });
});

describe('forgetHyperframes', () => {
  it('makes the next lookup look again, whether the CLI was found or missing', async () => {
    findOnPath.mockResolvedValue('/bin/hyperframes');
    await findHyperframes();
    forgetHyperframes();
    findOnPath.mockResolvedValue(null);
    expect(await findHyperframes()).toBeNull();
    forgetHyperframes();
    findOnPath.mockImplementation(async (name: string) => (name === 'hyperframes' ? '/bin/hyperframes' : null));
    expect(await findHyperframes()).toEqual({ command: '/bin/hyperframes', args: [] });
  });
});

describe('runHyperframes', () => {
  beforeEach(() => {
    findOnPath.mockImplementation(async (name: string) => (name === 'npx' ? '/bin/npx' : null));
    answer(null, '0.10.46');
  });

  it('runs the CLI with an argument array, the cwd, the signal and a timeout', async () => {
    answer(null, 'done', 'warn');
    const signal = new AbortController().signal;
    const args = ['render', '/tmp/a b; rm -rf x', '--output', '/tmp/o.mp4'];
    expect(await runHyperframes(args, { cwd: '/tmp', signal, timeoutMs: 5_000 })).toEqual({
      stdout: 'done',
      stderr: 'warn',
    });
    const [file, passed, opts] = execFile.mock.calls[1];
    expect(file).toBe('/bin/npx');
    expect(passed).toEqual(['--no-install', 'hyperframes', ...args]);
    expect(opts).toMatchObject({ cwd: '/tmp', signal, timeout: 5_000 });
    expect(opts).not.toHaveProperty('shell');
  });

  it("passes the login shell's variables, so a Finder launch still finds HYPERFRAMES_PYTHON", async () => {
    vi.stubEnv('HYPERFRAMES_PYTHON', undefined);
    loginVariables.HYPERFRAMES_PYTHON = '/venv/bin/python';
    answer(null, 'done');
    await runHyperframes(['tts'], { cwd: '/tmp', signal: new AbortController().signal });
    const env = (execFile.mock.calls[1][2] as { env: NodeJS.ProcessEnv }).env;
    expect(env.HYPERFRAMES_PYTHON).toBe('/venv/bin/python');
    expect(env.PATH).toBe('/usr/bin');
  });

  it('rejects with the tail of stderr when the CLI fails', async () => {
    answer(Object.assign(new Error('Command failed'), { code: 1 }), '', 'Chrome not found\n');
    await expect(runHyperframes(['render'], { cwd: '/tmp', signal: new AbortController().signal })).rejects.toThrow(
      'hyperframes render exited with code 1: Chrome not found'
    );
  });

  it('reports stdout beside stderr, taking the message out of --json output', async () => {
    const run = () => runHyperframes(['snapshot'], { cwd: '/tmp', signal: new AbortController().signal });
    const failed = () => Object.assign(new Error('Command failed'), { code: 1 });
    answer(failed(), '{"ok":false,"error":{"message":"Navigation failed"}}', 'warning: slow font\n');
    await expect(run()).rejects.toThrow(
      'hyperframes snapshot exited with code 1: warning: slow font\nstdout: Navigation failed'
    );
    answer(failed(), 'Capturing 1 frame\nBrowser closed', 'warning: slow font\n');
    await expect(run()).rejects.toThrow(/warning: slow font\nstdout: Capturing 1 frame\nBrowser closed/);
  });

  it('marks only a run that exited by itself as an exit failure', async () => {
    const run = () => runHyperframes(['snapshot'], { cwd: '/tmp', signal: new AbortController().signal });
    answer(Object.assign(new Error('Command failed'), { code: 1 }));
    await expect(run()).rejects.toBeInstanceOf(HyperframesExitError);
    for (const other of [{ killed: true }, { code: 'ENOENT' }, { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }]) {
      forgetHyperframes();
      findOnPath.mockResolvedValue('/bin/hyperframes');
      answer(Object.assign(new Error('stopped'), other));
      const error: unknown = await run().catch((reason: unknown) => reason);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(HyperframesExitError);
    }
  });

  it('says when the CLI timed out', async () => {
    answer(Object.assign(new Error('killed'), { killed: true }));
    await expect(runHyperframes(['render'], { cwd: '/tmp', signal: new AbortController().signal })).rejects.toThrow(
      /render timed out/
    );
  });

  it('does not call an output overflow a timeout', async () => {
    answer(
      Object.assign(new Error('stdout maxBuffer length exceeded'), {
        code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
        killed: true,
      })
    );
    await expect(runHyperframes(['render'], { cwd: '/tmp', signal: new AbortController().signal })).rejects.toThrow(
      /render printed too much output/
    );
  });

  it('looks for the CLI again after the found one disappears', async () => {
    answer(Object.assign(new Error('spawn /bin/npx ENOENT'), { code: 'ENOENT' }));
    await expect(runHyperframes(['render'], { cwd: '/tmp', signal: new AbortController().signal })).rejects.toThrow();
    findOnPath.mockImplementation(async (name: string) => (name === 'hyperframes' ? '/bin/hyperframes' : null));
    expect(await findHyperframes()).toEqual({ command: '/bin/hyperframes', args: [] });
  });

  it('rejects with the abort reason once the signal aborts', async () => {
    const controller = new AbortController();
    execFile.mockImplementationOnce((_f: string, _a: string[], _o: unknown, callback: Callback) => {
      controller.abort();
      callback(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }), '', '');
    });
    await expect(runHyperframes(['render'], { cwd: '/tmp', signal: controller.signal })).rejects.toMatchObject({
      name: 'AbortError',
    });
  });

  it('does not start when the signal has already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(runHyperframes(['render'], { cwd: '/tmp', signal: controller.signal })).rejects.toThrow();
    expect(execFile).not.toHaveBeenCalled();
  });

  it('rejects when there is no CLI', async () => {
    resetHyperframesLookupForTests();
    findOnPath.mockReset();
    findOnPath.mockResolvedValue(null);
    await expect(runHyperframes(['render'], { cwd: '/tmp', signal: new AbortController().signal })).rejects.toThrow(
      /not installed/
    );
  });
});
