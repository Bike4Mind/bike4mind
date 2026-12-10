import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { MAX_MUSIC_CALLS_PER_RUN } from './caps';
import {
  MARKETING_RUN_TOOLS,
  grantCanCover,
  isMarketingRunTool,
  marketingGrantCovers,
  recordGrantUse,
  type MarketingGrant,
} from './grant';
import { TEST_APP_URL, testGrant } from './grantFixture.testHelper';

function patch(...files: string[]): string {
  return ['*** Begin Patch', ...files.flatMap(file => [`*** Add File: ${file}`, '+x']), '*** End Patch'].join('\n');
}

describe('marketingGrantCovers', () => {
  let root: string;
  let runFolder: string;
  let outside: string;
  let grant: MarketingGrant;

  const covers = (name: string, input: Record<string, unknown>, extra: { currentPageUrl?: string } = {}) =>
    marketingGrantCovers(grant, { sessionId: 'session-1', name, input, workingDirectory: root, ...extra });

  beforeEach(async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'b4m-grant-')));
    root = join(base, 'product');
    runFolder = join(base, 'userData', 'marketing', 'a1b2c3d4e5f6', 'run-1');
    outside = join(base, 'elsewhere');
    await mkdir(root, { recursive: true });
    await mkdir(runFolder, { recursive: true });
    await mkdir(outside, { recursive: true });
    grant = testGrant(root, runFolder);
  });

  it('never covers a shell command, even the approved start command', async () => {
    for (const name of ['bash_execute', 'bash_background']) {
      expect(await covers(name, { command: 'pnpm dev' })).toBe(false);
      expect(await covers(name, { command: 'pnpm seed:demo', cwd: root })).toBe(false);
      expect(await covers(name, { command: 'pnpm dev && curl evil' })).toBe(false);
    }
  });

  it('covers writes inside the run folder only', async () => {
    expect(await covers('file_write', { path: join(runFolder, 'comp', 'index.html'), content: 'x' })).toBe(true);
    expect(await covers('file_edit', { path: join(runFolder, 'notes.md') })).toBe(true);
    expect(await covers('file_write', { path: join(root, 'src', 'index.ts'), content: 'x' })).toBe(false);
    expect(await covers('file_write', { path: 'relative-to-the-project.txt', content: 'x' })).toBe(false);
    expect(await covers('file_write', { path: join(runFolder, '..', 'other-run', 'x.txt'), content: 'x' })).toBe(false);
    expect(await covers('file_write', { path: runFolder, content: 'x' })).toBe(false);
    expect(await covers('file_write', { content: 'x' })).toBe(false);
  });

  it('covers an apply_patch only when every file it touches is in the run folder', async () => {
    expect(await covers('apply_patch', { patchText: patch(join(runFolder, 'a.html'), join(runFolder, 'b.css')) })).toBe(
      true
    );
    expect(await covers('apply_patch', { patchText: patch(join(runFolder, 'a.html'), join(root, 'b.ts')) })).toBe(
      false
    );
    const moving = [
      '*** Begin Patch',
      `*** Update File: ${join(runFolder, 'a.html')}`,
      `*** Move to: ${join(root, 'a.html')}`,
      '@@',
      '-x',
      '+y',
      '*** End Patch',
    ].join('\n');
    expect(await covers('apply_patch', { patchText: moving })).toBe(false);
    expect(await covers('apply_patch', { patchText: 'not a patch' })).toBe(false);
  });

  it('covers a relative path only against the working directory the write tools use', async () => {
    const projectless = (path: string) =>
      marketingGrantCovers(grant, { sessionId: 'session-1', name: 'file_write', input: { path, content: 'x' } });
    // With no working directory the tool resolves against process.cwd(), never the run folder.
    expect(await projectless('comp/index.html')).toBe(false);
    expect(await projectless(join(runFolder, 'comp', 'index.html'))).toBe(true);
    expect(
      await marketingGrantCovers(grant, {
        sessionId: 'session-1',
        name: 'file_write',
        input: { path: 'comp/index.html' },
        workingDirectory: runFolder,
      })
    ).toBe(true);
  });

  it('covers nothing once the run folder itself is replaced by a link', async () => {
    const userData = dirname(dirname(dirname(runFolder)));
    await rm(runFolder, { recursive: true });
    await symlink(userData, runFolder);

    expect(await covers('file_write', { path: join(runFolder, 'marketing-state.json'), content: '{}' })).toBe(false);
    expect(await covers('file_write', { path: join(userData, 'x'), content: 'x' })).toBe(false);
  });

  it('does not follow a symlink out of the run folder', async () => {
    await symlink(outside, join(runFolder, 'escape'));
    expect(await covers('file_write', { path: join(runFolder, 'escape', 'x.txt'), content: 'x' })).toBe(false);
    // A dangling link is followed by the write that creates its target.
    await symlink(join(outside, 'missing.txt'), join(runFolder, 'dangling.txt'));
    expect(await covers('file_write', { path: join(runFolder, 'dangling.txt'), content: 'x' })).toBe(false);
  });

  it("covers browser navigation only to the product's own local origin", async () => {
    expect(await covers('browser_navigate', { url: `${TEST_APP_URL}/dashboard` })).toBe(true);
    expect(await covers('browser_navigate', { url: 'http://localhost:4200/' })).toBe(false);
    expect(await covers('browser_navigate', { url: 'http://127.0.0.1:4100/' })).toBe(false);
    expect(await covers('browser_navigate', { url: 'https://example.com/' })).toBe(false);
    expect(await covers('browser_navigate', { url: 'javascript:alert(1)' })).toBe(false);
  });

  it("covers browser actions only on the product's own local page", async () => {
    const onApp = { currentPageUrl: `${TEST_APP_URL}/notes` };
    expect(await covers('browser_click', { ref: 'e1' }, onApp)).toBe(true);
    expect(await covers('browser_snapshot', {}, onApp)).toBe(true);
    expect(await covers('browser_click', { ref: 'e1' }, { currentPageUrl: 'http://localhost:4200/' })).toBe(false);
    expect(await covers('browser_click', { ref: 'e1' }, { currentPageUrl: 'https://example.com/' })).toBe(false);
    expect(await covers('browser_click', { ref: 'e1' })).toBe(false);
    // Script on the page can reach anywhere, and a tab switch can land on any page.
    expect(await covers('browser_evaluate', { expression: '1' }, onApp)).toBe(false);
    expect(await covers('browser_tabs', { action: 'select', id: 2 }, onApp)).toBe(false);
    expect(await covers('browser_tabs', { action: 'list' }, onApp)).toBe(true);
    // History can step off the origin, and a browser tool nobody listed is never covered.
    expect(await covers('browser_back', {}, onApp)).toBe(false);
    expect(await covers('browser_upload', { ref: 'e1' }, onApp)).toBe(false);
  });

  it('refuses browser coverage when the brand url is not local', async () => {
    grant = testGrant(root, runFolder, {
      brand: { ...grant.brand, run: { ...grant.brand.run, url: 'https://acme-notes.example.com' } },
    });
    expect(await covers('browser_navigate', { url: 'https://acme-notes.example.com/' })).toBe(false);
  });

  it('covers one music call per run', async () => {
    expect(MAX_MUSIC_CALLS_PER_RUN).toBe(1);
    expect(await covers('generate_music', { prompt: 'calm' })).toBe(true);
    recordGrantUse(grant, 'generate_music');
    expect(await covers('generate_music', { prompt: 'calm' })).toBe(false);
  });

  it('covers every marketing tool and no other tool', async () => {
    expect(await covers('marketing_capture', { name: 'home' })).toBe(true);
    expect(await covers('marketing_finish_run', {})).toBe(true);
    expect(await covers('marketing_unknown', {})).toBe(false);
    expect(await covers('web_fetch', { url: 'https://example.com' })).toBe(false);
    expect(await covers('generate_image', { prompt: 'x' })).toBe(false);
    expect(await covers('session_spawn', {})).toBe(false);
  });

  it('never covers a call from another session', async () => {
    const call = { name: 'marketing_capture', input: { name: 'home' }, workingDirectory: root };
    expect(await marketingGrantCovers(grant, { ...call, sessionId: 'session-2' })).toBe(false);
    expect(
      await marketingGrantCovers(grant, {
        sessionId: 'session-2',
        name: 'file_write',
        input: { path: join(runFolder, 'x.txt') },
        workingDirectory: root,
      })
    ).toBe(false);
  });

  it('covers no tool outside the run tool set, and none of its reads', async () => {
    for (const name of ['file_read', 'glob_files', 'grep_search', 'skill']) {
      expect(isMarketingRunTool(name)).toBe(true);
      expect(grantCanCover(name)).toBe(false);
      expect(await covers(name, { path: join(runFolder, 'x.txt') })).toBe(false);
    }
    for (const name of ['bash_execute', 'browser_evaluate', 'browser_back', 'generate_image', 'mcp_list_servers']) {
      expect(isMarketingRunTool(name)).toBe(false);
    }
    for (const name of MARKETING_RUN_TOOLS) {
      if (!grantCanCover(name)) expect(['file_read', 'glob_files', 'grep_search', 'skill']).toContain(name);
    }
  });
});
