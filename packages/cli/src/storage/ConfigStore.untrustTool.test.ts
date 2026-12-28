/**
 * `/untrust <tool>` removes the tool from both trusted-tools lists the CLI can
 * write: the global config and the project's `.bike4mind/local.json`. Also checks
 * that a trust saved to either list lasts across a restart. Uses real
 * project discovery (a `.git` marker in a temp dir) like ConfigStore.trust.test.ts.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'fs';
import path from 'path';
import { tmpdir } from 'os';
import { ConfigStore } from './ConfigStore';
import { PermissionManager } from '../utils/PermissionManager';
import { ToolCatalog } from '../tools/gateway/toolCatalog';

const TOOL = 'web_search';
const OTHER = 'file_read';

describe('ConfigStore.untrustTool', () => {
  let originalCwd: string;
  let projectDir: string;
  let globalConfigPath: string;
  let localConfigPath: string;
  let savedNoProjectConfig: string | undefined;

  async function writeGlobal(trustedTools: string[], trustedProjects: string[]) {
    await fs.writeFile(
      globalConfigPath,
      JSON.stringify({
        version: '1.0.0',
        userId: 'test-user',
        defaultModel: 'claude-sonnet-4-6',
        mcpServers: [],
        preferences: { temperature: 0.7, autoSave: true, theme: 'dark', exportFormat: 'markdown' },
        tools: { enabled: [], disabled: [], config: {} },
        trustedTools,
        trustedProjects,
      }),
      { mode: 0o600 }
    );
  }

  async function writeLocal(trustedTools: string[]) {
    await fs.mkdir(path.dirname(localConfigPath), { recursive: true });
    await fs.writeFile(localConfigPath, JSON.stringify({ trustedTools, preferences: { theme: 'light' } }));
  }

  async function readJson(file: string): Promise<Record<string, unknown>> {
    return JSON.parse(await fs.readFile(file, 'utf-8'));
  }

  /** What a fresh CLI start would see, through the same gate the tool prompt uses. */
  async function promptsOnRestart(tool: string): Promise<boolean> {
    const config = await new ConfigStore(globalConfigPath).load();
    return new PermissionManager(new ToolCatalog(), config.trustedTools).needsPermission(tool);
  }

  beforeEach(async () => {
    savedNoProjectConfig = process.env.B4M_NO_PROJECT_CONFIG;
    delete process.env.B4M_NO_PROJECT_CONFIG;
    originalCwd = process.cwd();
    const base = await fs.mkdtemp(path.join(tmpdir(), 'b4m-untrust-'));
    projectDir = path.join(base, 'proj');
    await fs.mkdir(path.join(projectDir, '.git'), { recursive: true });
    globalConfigPath = path.join(base, 'global', 'config.json');
    await fs.mkdir(path.dirname(globalConfigPath), { recursive: true });
    localConfigPath = path.join(projectDir, '.bike4mind', 'local.json');
    process.chdir(projectDir);
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    if (savedNoProjectConfig === undefined) delete process.env.B4M_NO_PROJECT_CONFIG;
    else process.env.B4M_NO_PROJECT_CONFIG = savedNoProjectConfig;
    await fs.rm(path.dirname(projectDir), { recursive: true, force: true });
  });

  async function trustedFolder(): Promise<string[]> {
    return [await fs.realpath(projectDir)];
  }

  it('keeps a project-local trust across a restart', async () => {
    await writeGlobal([], await trustedFolder());
    expect(await promptsOnRestart(TOOL)).toBe(true);

    const store = new ConfigStore(globalConfigPath);
    await store.load();
    await store.saveProjectLocalConfig({ trustedTools: [TOOL] });

    expect(await promptsOnRestart(TOOL)).toBe(false);
  });

  it('keeps a global trust across a restart', async () => {
    await writeGlobal([], await trustedFolder());
    expect(await promptsOnRestart(TOOL)).toBe(true);

    await new ConfigStore(globalConfigPath).trustTool(TOOL);

    expect(await promptsOnRestart(TOOL)).toBe(false);
  });

  it('removes a tool trusted only globally from the global list', async () => {
    await writeGlobal([TOOL, OTHER], await trustedFolder());
    expect(await promptsOnRestart(TOOL)).toBe(false);

    const result = await new ConfigStore(globalConfigPath).untrustTool(TOOL);

    expect(result).toEqual({ global: true, projectLocal: false });
    expect((await readJson(globalConfigPath)).trustedTools).toEqual([OTHER]);
    expect(await promptsOnRestart(TOOL)).toBe(true);
  });

  it('removes a tool trusted only project-locally from local.json, keeping its other fields', async () => {
    await writeGlobal([], await trustedFolder());
    await writeLocal([TOOL, OTHER]);
    expect(await promptsOnRestart(TOOL)).toBe(false);

    const store = new ConfigStore(globalConfigPath);
    const result = await store.untrustTool(TOOL);

    expect(result).toEqual({ global: false, projectLocal: true });
    expect(await readJson(localConfigPath)).toEqual({ trustedTools: [OTHER], preferences: { theme: 'light' } });
    expect((await store.load()).trustedTools).not.toContain(TOOL);
    expect(await promptsOnRestart(TOOL)).toBe(true);
  });

  it('removes a tool trusted in both lists from both', async () => {
    await writeGlobal([TOOL], await trustedFolder());
    await writeLocal([TOOL]);

    const store = new ConfigStore(globalConfigPath);
    const result = await store.untrustTool(TOOL);

    expect(result).toEqual({ global: true, projectLocal: true });
    expect((await readJson(globalConfigPath)).trustedTools).toEqual([]);
    expect((await readJson(localConfigPath)).trustedTools).toEqual([]);
    expect((await store.load()).trustedTools).not.toContain(TOOL);
    expect(await promptsOnRestart(TOOL)).toBe(true);
  });

  it('reports neither list when the tool was not trusted, and leaves local.json alone', async () => {
    await writeGlobal([OTHER], await trustedFolder());
    await writeLocal([OTHER]);
    const before = await fs.readFile(localConfigPath, 'utf-8');

    const result = await new ConfigStore(globalConfigPath).untrustTool(TOOL);

    expect(result).toEqual({ global: false, projectLocal: false });
    expect(await fs.readFile(localConfigPath, 'utf-8')).toBe(before);
  });

  it('also clears local.json in an untrusted folder, so trusting the folder later does not restore it', async () => {
    await writeGlobal([], []);
    await writeLocal([TOOL]);

    const store = new ConfigStore(globalConfigPath);
    expect(await store.untrustTool(TOOL)).toEqual({ global: false, projectLocal: true });
    await store.trustProject();

    expect((await store.load()).trustedTools).not.toContain(TOOL);
    expect(await promptsOnRestart(TOOL)).toBe(true);
  });

  it('fails loudly when local.json is not valid JSON', async () => {
    await writeGlobal([TOOL], await trustedFolder());
    await fs.mkdir(path.dirname(localConfigPath), { recursive: true });
    await fs.writeFile(localConfigPath, '{ not json');

    await expect(new ConfigStore(globalConfigPath).untrustTool(TOOL)).rejects.toThrow(
      /^Removed 'web_search' from the global trusted list, but: Could not update .*\.bike4mind\/local\.json: it is not valid JSON/
    );
    expect((await readJson(globalConfigPath)).trustedTools).toEqual([]);
  });

  it('reports the global removal while the global config fails validation', async () => {
    await fs.writeFile(globalConfigPath, JSON.stringify({ preferences: { theme: 'sepia' }, trustedTools: [TOOL] }), {
      mode: 0o600,
    });

    const result = await new ConfigStore(globalConfigPath).untrustTool(TOOL);

    expect(result).toEqual({ global: true, projectLocal: false });
    expect((await readJson(globalConfigPath)).trustedTools).toEqual([]);
  });

  it('does not report the global list when an invalid global config does not hold the tool', async () => {
    const raw = { preferences: { theme: 'sepia' }, trustedTools: [OTHER] };
    await fs.writeFile(globalConfigPath, JSON.stringify(raw), { mode: 0o600 });
    await writeLocal([TOOL]);

    const result = await new ConfigStore(globalConfigPath).untrustTool(TOOL);

    expect(result).toEqual({ global: false, projectLocal: true });
    expect(await readJson(globalConfigPath)).toEqual(raw);
  });

  it('reports the global removal of a trust another process saved after this store loaded', async () => {
    await writeGlobal([], await trustedFolder());
    const store = new ConfigStore(globalConfigPath);
    await store.load();
    await writeGlobal([TOOL], await trustedFolder());

    expect(await store.untrustTool(TOOL)).toEqual({ global: true, projectLocal: false });
    expect((await readJson(globalConfigPath)).trustedTools).toEqual([]);
  });

  it('keeps local.json at mode 0600 and fields the schema does not know', async () => {
    await writeGlobal([], await trustedFolder());
    await fs.mkdir(path.dirname(localConfigPath), { recursive: true });
    await fs.writeFile(localConfigPath, JSON.stringify({ trustedTools: [TOOL, OTHER, TOOL], future: { a: 1 } }), {
      mode: 0o644,
    });

    await new ConfigStore(globalConfigPath).untrustTool(TOOL);

    expect(await readJson(localConfigPath)).toEqual({ trustedTools: [OTHER], future: { a: 1 } });
    expect((await fs.stat(localConfigPath)).mode & 0o777).toBe(0o600);
  });

  it.each(['["web_search"]', 'null', '"web_search"'])(
    'names local.json when it holds %s, not an object',
    async text => {
      await writeGlobal([], await trustedFolder());
      await fs.mkdir(path.dirname(localConfigPath), { recursive: true });
      await fs.writeFile(localConfigPath, text);

      await expect(new ConfigStore(globalConfigPath).untrustTool(TOOL)).rejects.toThrow(
        /^Could not update .*local\.json: it is not a JSON object/
      );
      expect(await fs.readFile(localConfigPath, 'utf-8')).toBe(text);
    }
  );

  it('fails rather than reporting success when local.json exists but cannot be read', async () => {
    await writeGlobal([], await trustedFolder());
    await fs.mkdir(localConfigPath, { recursive: true });

    await expect(new ConfigStore(globalConfigPath).untrustTool(TOOL)).rejects.toThrow('EISDIR');
  });
});
