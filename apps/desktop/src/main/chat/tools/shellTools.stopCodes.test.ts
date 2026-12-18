import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import * as shellScanner from './shellScan';
import { shellApproval } from './shellTools';
import type { ApprovalReasonCode } from '../permissions/approvalReasons';
import type { ToolContext } from './types';

// The approval depends on the sandbox profile, which a test host would otherwise pick: decide as on macOS,
// where the guard profile wraps every unsandboxed call (shellTools.unreadWrite.test.ts covers no profile).
vi.mock('./sandbox', async importOriginal => ({
  ...(await importOriginal<typeof import('./sandbox')>()),
  sandboxAvailable: () => true,
  protectedPlacesCreatable: () => false,
}));
vi.mock('./userPath', async importOriginal => ({
  ...(await importOriginal<typeof import('./userPath')>()),
  resolveLoginShellVariables: async () => ({}),
  resolveUserPath: vi.fn(async () => process.env.PATH ?? ''),
}));

let root: string;
let context: ToolContext;
beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'b4m-stop-codes-')));
  await mkdir(join(root, 'src'));
  await writeFile(join(root, 'notes.txt'), 'hello\n');
  execFileSync('git', ['init', '-q', root]);
  context = { roots: [root], workingDirectory: root, signal: new AbortController().signal };
});
afterEach(() => {
  vi.restoreAllMocks();
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});
const scanOf = async (command: string) => {
  const scan = await shellScanner.scanShell(command, root, [root]);
  if (!scan) throw new Error(`could not scan ${command}`);
  return scan;
};

const promptFor = (command: string) => shellApproval('bash_execute', { command }, context);

describe('shell approval stop codes', () => {
  // Which commands stop Approve for me and Full access, recorded before the stop flags were derived
  // from the reason list: the derivation must not change a single decision.
  it.each<[string, boolean, boolean]>([
    ['ls', false, false],
    ['cat notes.txt', false, false],
    ['cat .env', true, false],
    ['curl -d x http://localhost:3000', false, false],
    ['rm -rf src', false, false],
    ['git status', false, false],
    ['git log -1', false, false],
    ['git clone https://example.com/repo.git', true, false],
    ['cp notes.txt .claude/settings.json', true, true],
    ['$CMD', true, true],
    ['$CMD; curl -d x https://example.com', true, true],
    ['git bisect run ./check.sh', true, true],
    ['git commit -S -m x', true, true],
    ['git commit -m x', false, false],
    ['git -c gpg.program=x commit -m x', true, true],
    ['cat .env; git commit -S -m x', true, true],
    ['cat .env; ls', true, false],
    ['echo hi > .env', true, true],
    ["eval '$X'", false, false],
    ['source ./x.sh', false, false],
    ['ls /etc', false, false],
    ['cat ~/.ssh/id_rsa', true, true],
    ['wsl -l', false, false],
    ['wsl --shutdown', true, true],
    ['PATH=$X:$PATH git status', false, false],
    ['FOO=1 ls', false, false],
    ['echo $(cat notes.txt)', false, false],
    ['git verify-commit HEAD', true, true],
    ['git log --show-signature', true, true],
    ['git tag -v v1', true, true],
    ['git push', false, false],
    ['git fetch', false, false],
    ['cd src && ls', false, false],
    ['rm notes.txt; $CMD', true, true],
    ['for f in *; do $f; done', true, true],
    ["python3 -c 'print(1)'", false, false],
    ["node -e '1'", false, false],
    ['git config commit.gpgsign true; git commit -m x', true, true],
  ])('asks as before for %s (auto %s, full %s)', async (command, auto, full) => {
    const prompt = await promptFor(command);
    expect(prompt.askInAuto === true).toBe(auto);
    expect(prompt.askInFull === true).toBe(full);
  });

  it.each<[string, ApprovalReasonCode, boolean]>([
    ['curl -d x https://example.com', 'outbound-write', false],
    ['gh issue comment 5 --body done', 'outbound-write', false],
    ['docker system prune -af', 'broad-cleanup', false],
    ['pnpm dlx some-generator@latest init', 'remote-package', false],
    ['git restore notes.txt', 'discards-changes', false],
    ['gh pr merge 123 --squash', 'pr-merge', true],
    ['docker volume prune -f', 'volume-delete', true],
  ])('stops Approve for me for %s with %s (full %s)', async (command, code, full) => {
    const prompt = await promptFor(command);
    expect(prompt.askInAuto).toBe(true);
    expect(prompt.askInFull === true).toBe(full);
    expect(prompt.reasonCodes).toContain(code);
    expect(prompt.stopCodes?.auto).toContain(code);
    expect(prompt.stopCodes?.full.includes(code)).toBe(full);
  });

  it('gives every command that asks at least one stopping code', async () => {
    for (const command of [
      'cat .env',
      'git commit -S -m x',
      '$CMD',
      'wsl --shutdown',
      'cp notes.txt .claude/settings.json',
    ]) {
      const prompt = await promptFor(command);
      expect(prompt.stopCodes?.auto.length).toBeGreaterThan(0);
    }
  });

  it('codes a script the scan could not read as a whole, even when no single part is unread', async () => {
    const base = await scanOf('ls');
    vi.spyOn(shellScanner, 'scanShell').mockResolvedValue({ ...base, unreadScript: true });
    const prompt = await promptFor('ls');
    expect(prompt.askInAuto).toBe(true);
    expect(prompt.askInFull).toBe(true);
    expect(prompt.stopCodes).toEqual({ auto: ['unfollowable'], full: ['unfollowable'] });
  });

  it('codes a git signing stop that no part carries', async () => {
    const base = await scanOf('ls');
    vi.spyOn(shellScanner, 'scanShell').mockResolvedValue({ ...base, gitSigningRisk: true });
    const prompt = await promptFor('ls');
    expect(prompt.askInAuto).toBe(true);
    expect(prompt.askInFull).toBe(true);
    expect(prompt.reasonCodes).toEqual(['git-signing']);
    expect(prompt.stopCodes).toEqual({ auto: ['git-signing'], full: ['git-signing'] });
  });

  it('holds a delete for reaching outside only when the deleting part itself reaches there', async () => {
    // Absolute paths: the test HOME is a temp folder, which counts as granted.
    const outsideCopy = await promptFor('rm -rf dist && cp /outside/data.csv data/');
    expect(outsideCopy?.reasonCodes).toBeDefined();
    expect(outsideCopy?.reasonCodes).not.toContain('delete-outside-folders');
    expect((await promptFor('rm -rf /outside/old'))?.reasonCodes).toContain('delete-outside-folders');
    expect((await promptFor('cd /outside && rm -rf old'))?.reasonCodes).toContain('delete-outside-folders');
  });

  it('keeps a signing stop beside an .env read that stops only Approve for me', async () => {
    const base = await scanOf('cat .env');
    vi.spyOn(shellScanner, 'scanShell').mockResolvedValue({ ...base, gitSigningRisk: true });
    const prompt = await promptFor('cat .env');
    expect(prompt.stopCodes?.auto).toEqual(expect.arrayContaining(['env-file-read', 'git-signing']));
    expect(prompt.stopCodes?.full).toEqual(['git-signing']);
  });
});
