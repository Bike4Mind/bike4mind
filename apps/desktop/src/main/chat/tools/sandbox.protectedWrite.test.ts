import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { launchCommand } from './commandLaunch';
import { buildProfile, buildProtectedOnlyProfile, registerProtectedWrite, seatbeltAvailable } from './sandbox';

describe('registerProtectedWrite', () => {
  const store = '/Users/test/Library/Application Support/b4m/sandbox-network.json';
  const rule = `(deny file-write* (prefix "${store}"))`;

  it('is absent until a file is registered', () => {
    expect(buildProfile([], [])).not.toContain('sandbox-network.json');
    expect(buildProtectedOnlyProfile([])).not.toContain('sandbox-network.json');
  });

  it.each([
    ['the full profile', () => buildProfile([], [])],
    ['the protected-locations profile', () => buildProtectedOnlyProfile([])],
  ])('is denied writes by %s even when its folder is not listed as protected', (_name, build) => {
    registerProtectedWrite(store);
    expect(build()).toContain(rule);
  });
});

describe.skipIf(!seatbeltAvailable())('a guarded command with the store file registered', () => {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'b4m-store-')));
  const project = join(scratch, 'project');
  const store = join(scratch, 'config', 'sandbox-network.json');
  const outside = mkdtempSync('/tmp/b4m-store-tmp-');
  mkdirSync(project);
  mkdirSync(join(scratch, 'config'));
  writeFileSync(store, '{}');
  beforeAll(() => registerProtectedWrite(store));
  afterAll(() => {
    rmSync(scratch, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  async function run(command: string): Promise<boolean> {
    const launch = await launchCommand(command, [project], [], project, { guarded: true });
    try {
      await promisify(execFile)(launch.executable, launch.args, { cwd: project });
      return true;
    } catch {
      return false;
    } finally {
      await launch.cleanup();
    }
  }

  it('still writes in the project and in /tmp', async () => {
    expect(await run(`echo ok > in-project.txt && echo ok > ${outside}/file.txt`)).toBe(true);
    expect(readFileSync(join(project, 'in-project.txt'), 'utf8')).toBe('ok\n');
    expect(existsSync(join(outside, 'file.txt'))).toBe(true);
  });

  it('refuses a write to the store file and to a sibling temp file, and leaves it unchanged', async () => {
    expect(await run(`echo x > ${store}`)).toBe(false);
    expect(await run(`echo x > ${store}.tmp`)).toBe(false);
    expect(readFileSync(store, 'utf8')).toBe('{}');
    expect(existsSync(`${store}.tmp`)).toBe(false);
  });
});
