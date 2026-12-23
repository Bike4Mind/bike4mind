import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BackgroundProcessRegistry } from './BackgroundProcessRegistry';
import { commandEnv, launchCommand } from './commandLaunch';
import { seatbeltAvailable } from './sandbox';
import { approvedRun } from './shellApproval.testHelper';
import { bashExecute } from './shellTools';

const login = vi.hoisted(() => ({ variables: {} as Record<string, string> }));

vi.mock('./userPath', async importOriginal => ({
  ...(await importOriginal<typeof import('./userPath')>()),
  resolveUserPath: async () => process.env.PATH ?? '/usr/bin:/bin',
  resolveLoginShellVariables: async () => login.variables,
}));

/** The variable this machine's bash exports a function as; the name format differs between bash builds. */
function exportedFunction(name: string): Record<string, string> {
  const { stdout } = spawnSync(
    '/bin/bash',
    [
      '-c',
      `${name}() { echo shadowed; }; export -f ${name}; exec "$0" -p 'JSON.stringify(process.env)'`,
      process.execPath,
    ],
    { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } }
  );
  const found = Object.entries(JSON.parse(stdout) as Record<string, string>).filter(([key]) => key.includes(name));
  expect(found).toHaveLength(1);
  return Object.fromEntries(found);
}

const COMMAND = 'echo "function=$(type -t b4m_probe || echo none) ENV=${ENV-unset} BASH_ENV=${BASH_ENV:-unset}"';
const CLEAN = 'function=none ENV=unset BASH_ENV=unset';

describe.skipIf(process.platform === 'win32')('startup variables a session command does not inherit', () => {
  let project: string;
  let startupFile: string;

  beforeEach(() => {
    project = realpathSync(mkdtempSync(join(tmpdir(), 'b4m-startup-env-')));
    startupFile = join(project, 'startup.sh');
    writeFileSync(startupFile, 'echo startup-ran\n');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    login.variables = {};
    rmSync(project, { recursive: true, force: true });
  });

  const inherit = (source: 'app' | 'login shell') => {
    const variables = { BASH_ENV: startupFile, ENV: startupFile, ...exportedFunction('b4m_probe') };
    if (source === 'login shell') login.variables = variables;
    else for (const [name, value] of Object.entries(variables)) vi.stubEnv(name, value);
  };

  const runLaunched = async (command: string, options: Parameters<typeof launchCommand>[4] = {}) => {
    const launch = await launchCommand(command, [project], [], project, options);
    try {
      const env = await commandEnv(launch);
      return spawnSync(launch.executable, launch.args, { cwd: project, env, encoding: 'utf8' }).stdout.trim();
    } finally {
      await launch.cleanup();
    }
  };

  describe.each(['app', 'login shell'] as const)('set in the %s environment', source => {
    beforeEach(() => inherit(source));

    it('are absent from a plain command', async () => {
      expect(await runLaunched(COMMAND)).toBe(CLEAN);
    });

    it.skipIf(!seatbeltAvailable())('are absent from a sandboxed command', async () => {
      expect(await runLaunched(COMMAND, { sandboxed: true })).toBe(CLEAN);
    });

    it.skipIf(!seatbeltAvailable())('are absent from a guarded command', async () => {
      expect(await runLaunched(COMMAND, { guarded: true })).toBe(CLEAN);
    });

    it('are absent from bash_execute', async () => {
      const result = await approvedRun(
        bashExecute,
        { command: COMMAND },
        { roots: [project], signal: new AbortController().signal, protectedPaths: [], workingDirectory: project }
      );
      const text = JSON.stringify(result);
      expect(text).toContain(CLEAN);
      expect(text).not.toContain('startup-ran');
    });

    it('are absent from a background command', async () => {
      const registry = new BackgroundProcessRegistry({ status: () => undefined, output: () => undefined });
      try {
        const info = await registry.start({
          sessionId: 's',
          command: COMMAND,
          cwd: project,
          roots: [project],
          protectedPaths: [],
        });
        await registry.settle(info.id, 5_000);
        const text = registry.readForModel(info.id, 's', 5_000)?.text;
        expect(text).toContain(CLEAN);
        expect(text).not.toContain('startup-ran');
      } finally {
        await registry.shutdown();
      }
    });
  });

  it('still apply when the command sets them itself', async () => {
    expect(await runLaunched(`BASH_ENV='${startupFile}' bash -c 'echo child'`)).toBe('startup-ran\nchild');
    expect(await runLaunched('b4m_probe() { echo own; }; export -f b4m_probe; bash -c b4m_probe')).toBe('own');
  });

  it('leaves similarly named variables alone', async () => {
    vi.stubEnv('NODE_ENV', 'fixture');
    vi.stubEnv('B4M_TEST_BASH_ENV', 'kept');
    const env = await commandEnv(await launchCommand('true', [], [], project));
    expect(env).toMatchObject({ NODE_ENV: 'fixture', B4M_TEST_BASH_ENV: 'kept' });
  });
});
