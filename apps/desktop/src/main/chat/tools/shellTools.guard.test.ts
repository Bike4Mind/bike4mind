import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { launchCommand } from './commandLaunch';
import { sandboxAvailable } from './sandbox';
import { rememberSandboxPlan, takeSandboxPlan, type SandboxPlan } from './sandboxRouting';
import { shellApproval } from './shellTools';
import type { ToolContext } from './types';

// Real sandbox-exec: a protected-location write the user approved runs with no profile, and fails under the guard.
describe.skipIf(!sandboxAvailable())('a protected write approved on its floor card', () => {
  let project: string;
  let data: string;
  let context: ToolContext;
  const command = () => `echo approved > "${join(data, 'out.txt')}"`;
  const key = () => ({ sessionId: 's1', callId: 'c1', tool: 'bash_execute', cwd: '', command: command() });

  beforeAll(async () => {
    const scratch = await realpath(await mkdtemp(join(tmpdir(), 'b4m-guard-approval-')));
    project = join(scratch, 'project');
    data = join(scratch, 'data');
    await mkdir(project);
    await mkdir(data);
    context = {
      roots: [project],
      workingDirectory: project,
      signal: new AbortController().signal,
      sessionId: 's1',
      callId: 'c1',
      protectedPaths: [data],
    };
  });
  afterAll(() => rm(join(project, '..'), { recursive: true, force: true }));

  const run = async (plan: SandboxPlan) => {
    const launch = await launchCommand(command(), [project], [data], project, {
      sandboxed: plan === 'full',
      guarded: plan === 'guard',
    });
    try {
      await promisify(execFile)(launch.executable, launch.args, { cwd: project });
      return true;
    } catch {
      return false;
    } finally {
      await launch.cleanup();
    }
  };

  it('is held by the floor and records the plan none, which runs the write', async () => {
    const prompt = await shellApproval('bash_execute', { command: command() }, context);
    expect(prompt.reasonCodes).toContain('protected-location');
    const plan = takeSandboxPlan(key(), false, true);
    expect(plan).toBe('none');
    expect(await run(plan)).toBe(true);
    expect(await readFile(join(data, 'out.txt'), 'utf8')).toBe('approved\n');
  });

  it('fails the same write under the guard', async () => {
    rememberSandboxPlan(key(), 'guard');
    const plan = takeSandboxPlan(key(), false, true);
    expect(plan).toBe('guard');
    await rm(join(data, 'out.txt'), { force: true });
    expect(await run(plan)).toBe(false);
  });
});
