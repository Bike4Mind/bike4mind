import { promises as fsPromises } from 'fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { modelSavePatch } from '../utils/performModelSwitch.js';
import { DEFAULT_SANDBOX_CONFIG } from '../sandbox/types.js';
import { ConfigStore } from './ConfigStore.js';

const signIn = {
  accessToken: 'a',
  refreshToken: 'r',
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
  userId: 'u',
};

let dir: string;
let configPath: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'b4m-invalid-config-'));
  configPath = path.join(dir, 'config.json');
  vi.stubEnv('HOME', dir);
  vi.stubEnv('B4M_NO_PROJECT_CONFIG', '1');
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

const readJson = async () => JSON.parse(await readFile(configPath, 'utf-8')) as Record<string, unknown>;

describe('saving over a config this build cannot validate', () => {
  it.each([
    ['temperature', 0.2, 0.7],
    ['autoSave', false, true],
    ['postEditDiagnostics', true, false],
  ] as const)('persists an explicit default value for %s', async (key, saved, requested) => {
    await writeFile(configPath, JSON.stringify({ preferences: { theme: 'sepia', [key]: saved } }), {
      mode: 0o600,
    });

    await new ConfigStore(configPath).save({ preferences: { [key]: requested } });

    expect(await readJson()).toEqual({ preferences: { theme: 'sepia', [key]: requested } });
  });

  it('persists an explicitly chosen model equal to the fallback default', async () => {
    await writeFile(configPath, JSON.stringify({ defaultModel: 'another-model', newerSetting: true }), {
      mode: 0o600,
    });
    const store = new ConfigStore(configPath);
    const config = await store.load();

    await store.save({ defaultModel: config.defaultModel });

    expect(await readJson()).toEqual({ defaultModel: config.defaultModel, newerSetting: true });
  });

  it('keeps unchanged fallback defaults out of a whole-config save', async () => {
    const saved = {
      preferences: { theme: 'sepia', temperature: 0.2, autoSave: false, postEditDiagnostics: true },
      newerSetting: true,
    };
    await writeFile(configPath, JSON.stringify(saved), { mode: 0o600 });
    const store = new ConfigStore(configPath);
    const config = await store.load();

    await store.save({ ...config, defaultModel: 'chosen-model' });

    expect(await readJson()).toEqual({ ...saved, defaultModel: 'chosen-model' });
  });

  it('clears an explicitly removed optional setting absent from the fallback defaults', async () => {
    await writeFile(configPath, JSON.stringify({ localDefaultModel: 'old-model', newerSetting: true }), {
      mode: 0o600,
    });

    await new ConfigStore(configPath).save({ localDefaultModel: undefined });

    expect(await readJson()).toEqual({ newerSetting: true });
  });

  it('refuses an explicit default that would replace an object with a scalar', async () => {
    const saved = { preferences: { theme: 'sepia', temperature: { future: 0.2 } } };
    await writeFile(configPath, JSON.stringify(saved), { mode: 0o600 });

    await expect(new ConfigStore(configPath).save({ preferences: { temperature: 0.7 } })).rejects.toThrow(
      `${configPath} failed validation`
    );

    expect(await readJson()).toEqual(saved);
  });

  it('keeps sign-in and backend fields out of explicit generic save intent', async () => {
    const saved = {
      auth: signIn,
      authByEnv: { 'https://saved.example.com': signIn },
      apiConfig: { customUrl: 'https://saved.example.com' },
      preferences: { theme: 'sepia', temperature: 0.2 },
    };
    await writeFile(configPath, JSON.stringify(saved), { mode: 0o600 });
    const patch = {
      auth: { ...signIn, refreshToken: 'replacement' },
      authByEnv: {},
      apiConfig: {},
      preferences: { temperature: 0.7 },
    };

    await new ConfigStore(configPath).save(patch);

    expect(await readJson()).toEqual({ ...saved, preferences: { theme: 'sepia', temperature: 0.7 } });
  });

  it('keeps a partial config and adds only the model a /model save chose', async () => {
    await writeFile(configPath, JSON.stringify({ auth: signIn }), { mode: 0o600 });
    const store = new ConfigStore(configPath);
    const config = await store.load();

    await store.save(modelSavePatch({ id: 'llama3.2' }, config, null));

    expect(await readJson()).toEqual({ auth: signIn, defaultModel: 'llama3.2' });
  });

  it('keeps an invalid value and unknown keys exactly, and adds the trusted tool to the saved list', async () => {
    const preferences = { theme: 'sepia', temperature: 0.4, autoSave: true, exportFormat: 'markdown' };
    const newerSetting = { level: 3, modes: ['a', 'b'] };
    await writeFile(
      configPath,
      JSON.stringify({ userId: 'user-1', defaultModel: 'm', preferences, trustedTools: ['web_search'], newerSetting }),
      { mode: 0o600 }
    );

    await new ConfigStore(configPath).trustTool('file_read');

    const file = await readJson();
    expect(JSON.stringify(file.preferences)).toBe(JSON.stringify(preferences));
    expect(JSON.stringify(file.newerSetting)).toBe(JSON.stringify(newerSetting));
    expect(file).toEqual({
      userId: 'user-1',
      defaultModel: 'm',
      preferences,
      trustedTools: ['web_search', 'file_read'],
      newerSetting,
    });
  });

  it('keeps keys named like object internals as plain data', async () => {
    await writeFile(
      configPath,
      '{"preferences": {"theme": "sepia"}, "__proto__": {"polluted": true}, "features": {"constructor": true}}',
      { mode: 0o600 }
    );

    await new ConfigStore(configPath).save({ defaultModel: 'llama3.2' });

    const text = await readFile(configPath, 'utf-8');
    expect(text).toContain('"__proto__": {\n    "polluted": true\n  }');
    expect(text).toContain('"constructor": true');
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
  });

  it('refuses a change that would replace a value of another shape, and leaves the file unchanged', async () => {
    const contents = JSON.stringify({ preferences: { theme: 'sepia' }, trustedTools: { bash: true } }, null, 2);
    await writeFile(configPath, contents, { mode: 0o600 });

    await expect(new ConfigStore(configPath).trustTool('file_read')).rejects.toThrow(`${configPath} failed validation`);
    expect(await readFile(configPath, 'utf-8')).toBe(contents);
  });

  it('drops a refused change, so a later unrelated save writes only its own change', async () => {
    await writeFile(configPath, JSON.stringify({ preferences: { theme: 'sepia' }, trustedTools: 'notalist' }), {
      mode: 0o600,
    });
    const store = new ConfigStore(configPath);

    await expect(store.trustTool('file_read')).rejects.toThrow(`${configPath} failed validation`);
    await store.save({ preferences: { exportFormat: 'json' } });

    expect(await readJson()).toEqual({
      preferences: { theme: 'sepia', exportFormat: 'json' },
      trustedTools: 'notalist',
    });
  });

  it('writes an item once when the in-memory copy holds an undefined key', async () => {
    await writeFile(configPath, JSON.stringify({ preferences: { theme: 'sepia' }, mcpServers: [] }), { mode: 0o600 });
    const store = new ConfigStore(configPath);
    await store.addMcpServer({
      name: 'local',
      command: 'local-mcp',
      args: [],
      env: {},
      enabled: true,
      headers: undefined,
    });

    await store.toggleMcpServer('local', false);

    expect((await readJson()).mcpServers).toEqual([
      { name: 'local', command: 'local-mcp', args: [], env: {}, enabled: false },
    ]);
  });

  it('toggles a server only the file defines and keeps every other key', async () => {
    const listed = { name: 'local', command: 'local-mcp', enabled: true, futureField: 'x' };
    await writeFile(configPath, JSON.stringify({ toolApiKeys: 'bad', newerSetting: 1, mcpServers: [listed] }), {
      mode: 0o600,
    });
    const store = new ConfigStore(configPath);

    await store.toggleMcpServer('local', false);
    expect(await readJson()).toEqual({
      toolApiKeys: 'bad',
      newerSetting: 1,
      mcpServers: [{ ...listed, enabled: false }],
    });

    await writeFile(configPath, JSON.stringify({ toolApiKeys: 'bad', mcpServers: { remote: { url: 'u' } } }), {
      mode: 0o600,
    });
    await new ConfigStore(configPath).toggleMcpServer('remote', false);
    expect(await readJson()).toEqual({ toolApiKeys: 'bad', mcpServers: { remote: { url: 'u', enabled: false } } });

    await writeFile(configPath, JSON.stringify({ toolApiKeys: 'bad', mcpServers: [{ name: 'local', command: 'c' }] }), {
      mode: 0o600,
    });
    await new ConfigStore(configPath).toggleMcpServer('local', true);
    expect((await readJson()).mcpServers).toEqual([{ name: 'local', command: 'c', enabled: true }]);

    const contents = await readFile(configPath, 'utf-8');
    await expect(new ConfigStore(configPath).toggleMcpServer('toString', true)).rejects.toThrow(
      'MCP server "toString" was not found in'
    );
    expect(await readFile(configPath, 'utf-8')).toBe(contents);
  });

  it('clears a model server secret from the file', async () => {
    const credentials = { a: { secret: 'secret-a' }, b: { secret: 'secret-b' } };
    const contents = JSON.stringify({ preferences: { theme: 'sepia' }, modelServerCredentials: credentials });
    await writeFile(configPath, contents, { mode: 0o600 });

    await new ConfigStore(configPath).clearModelServerCredential('a');

    expect(await readJson()).toEqual({
      preferences: { theme: 'sepia' },
      modelServerCredentials: { b: { secret: 'secret-b' } },
    });
  });

  it('leaves a folder untrusted, with no repo layers loaded, when saving the trust fails', async () => {
    const projectDir = path.join(dir, 'proj');
    await mkdir(path.join(projectDir, '.git'), { recursive: true });
    await mkdir(path.join(projectDir, '.bike4mind'));
    await writeFile(path.join(projectDir, '.bike4mind', 'config.json'), JSON.stringify({ defaultModel: 'repo-model' }));
    await writeFile(configPath, JSON.stringify({ preferences: { theme: 'sepia' }, trustedProjects: 'notalist' }), {
      mode: 0o600,
    });
    vi.stubEnv('B4M_NO_PROJECT_CONFIG', '0');
    const originalCwd = process.cwd();
    process.chdir(projectDir);
    try {
      const store = new ConfigStore(configPath);
      await store.load();
      expect(store.getProjectConfigDir()).not.toBeNull();

      await expect(store.trustProject()).rejects.toThrow(`${configPath} failed validation`);

      expect(store.isProjectTrusted()).toBe(false);
      expect((store as unknown as { rawProjectConfig: unknown }).rawProjectConfig).toBeNull();
    } finally {
      process.chdir(originalCwd);
    }
  });

  it('refuses a save over a file that does not hold a JSON object, and leaves it unchanged', async () => {
    await writeFile(configPath, '["not", "a", "config"]', { mode: 0o600 });

    await expect(new ConfigStore(configPath).save({ defaultModel: 'x' })).rejects.toThrow(
      `${configPath} failed validation`
    );
    expect(await readFile(configPath, 'utf-8')).toBe('["not", "a", "config"]');
  });
});

describe('MCP servers in a config this build cannot validate', () => {
  // The bad theme is what fails validation; the servers themselves are fine.
  const preferences = { theme: 'sepia' };
  const github = { command: 'gh-mcp', env: { TOKEN: 'token-1' } };
  const local = { name: 'local', command: 'local-mcp', args: [], env: {}, enabled: true };
  const listBefore = [
    { name: 'local', command: 'old-mcp' },
    { name: 'github', ...github },
  ];

  it('adds a server to the name-keyed form and keeps the others with their env', async () => {
    await writeFile(configPath, JSON.stringify({ preferences, mcpServers: { github } }), { mode: 0o600 });

    await new ConfigStore(configPath).addMcpServer(local);

    const { name: _name, ...localEntry } = local;
    expect(await readJson()).toEqual({ preferences, mcpServers: { github, local: localEntry } });
  });

  it.each([
    ['list', listBefore, [{ name: 'github', ...github }, local]],
    [
      'name-keyed',
      { local: { command: 'old-mcp' }, github },
      { local: { command: 'local-mcp', args: [], env: {}, enabled: true }, github },
    ],
  ])('replaces a server of the same name in the %s form', async (_form, before, after) => {
    await writeFile(configPath, JSON.stringify({ preferences, mcpServers: before }), { mode: 0o600 });

    await new ConfigStore(configPath).addMcpServer(local);

    expect((await readJson()).mcpServers).toEqual(after);
  });

  it.each([
    ['list', listBefore, [{ name: 'github', ...github }]],
    ['name-keyed', { local: { command: 'old-mcp' }, github }, { github }],
  ])('removes a server by name in the %s form', async (_form, before, after) => {
    await writeFile(configPath, JSON.stringify({ preferences, mcpServers: before }), { mode: 0o600 });

    await new ConfigStore(configPath).removeMcpServer('local');

    expect(await readJson()).toEqual({ preferences, mcpServers: after });
  });
});

describe('sandbox settings in a config this build cannot validate', () => {
  const preferences = { theme: 'sepia' };
  const sandbox = {
    enabled: true,
    mode: 'permissions',
    network: { enabled: true, allowedDomains: ['a.com'] },
    allowUnsandboxedCommands: false,
    newerSetting: 1,
  };

  it.each([
    [{ mode: 'auto-allow' as const }, { mode: 'auto-allow' }],
    [
      { mode: 'disabled' as const, networkEnabled: false },
      { enabled: false, mode: 'disabled', network: { enabled: false, allowedDomains: ['a.com'] } },
    ],
    [{ networkEnabled: false }, { network: { enabled: false, allowedDomains: ['a.com'] } }],
    [
      { addAllowedDomains: ['x.com', 'a.com', 'x.com'] },
      { network: { enabled: true, allowedDomains: ['a.com', 'x.com'] } },
    ],
  ])('%j changes only the keys it owns, and a later save keeps them', async (change, owned) => {
    await writeFile(configPath, JSON.stringify({ preferences, sandbox }), { mode: 0o600 });
    const store = new ConfigStore(configPath);

    await store.saveSandboxConfig(change);
    expect(await readJson()).toEqual({ preferences, sandbox: { ...sandbox, ...owned } });

    await store.save({ defaultModel: 'other-model' });
    expect(await readJson()).toEqual({
      preferences,
      sandbox: { ...sandbox, ...owned },
      defaultModel: 'other-model',
    });
  });

  it('writes only the owned keys when the file has no sandbox block', async () => {
    await writeFile(configPath, JSON.stringify({ preferences }), { mode: 0o600 });

    await new ConfigStore(configPath).saveSandboxConfig({ mode: 'permissions' });

    expect(await readJson()).toEqual({ preferences, sandbox: { enabled: true, mode: 'permissions' } });
  });

  it('adds a domain to the default list when the file has none', async () => {
    const defaults = [...DEFAULT_SANDBOX_CONFIG.network.allowedDomains];
    await writeFile(configPath, JSON.stringify({ preferences }), { mode: 0o600 });

    await new ConfigStore(configPath).saveSandboxConfig({ addAllowedDomains: ['x.com'] });

    expect(await readJson()).toEqual({ preferences, sandbox: { network: { allowedDomains: [...defaults, 'x.com'] } } });
    expect(DEFAULT_SANDBOX_CONFIG.network.allowedDomains).toEqual(defaults);
  });

  it.each([
    ['sandbox', 'on'],
    ['network', { ...sandbox, network: ['a.com'] }],
    ['allowedDomains', { ...sandbox, network: { allowedDomains: 'a.com' } }],
  ])('refuses a %s of the wrong shape, and a later save leaves the block alone', async (_what, saved) => {
    const contents = JSON.stringify({ preferences, sandbox: saved });
    await writeFile(configPath, contents, { mode: 0o600 });
    const store = new ConfigStore(configPath);

    await expect(store.saveSandboxConfig({ networkEnabled: false, addAllowedDomains: ['x.com'] })).rejects.toThrow(
      `${configPath} failed validation`
    );
    expect(await readFile(configPath, 'utf-8')).toBe(contents);

    await store.save({ defaultModel: 'other-model' });
    expect(await readJson()).toEqual({ preferences, sandbox: saved, defaultModel: 'other-model' });
  });
});

describe('revoking in a config this build cannot validate', () => {
  const preferences = { theme: 'sepia' };

  it('/untrust removes the tool from the saved list', async () => {
    await writeFile(configPath, JSON.stringify({ preferences, trustedTools: ['bash', 'file_read'] }), { mode: 0o600 });

    await new ConfigStore(configPath).untrustTool('bash');

    expect(await readJson()).toEqual({ preferences, trustedTools: ['file_read'] });
  });

  it('clearing trusted tools empties the saved list', async () => {
    await writeFile(configPath, JSON.stringify({ preferences, trustedTools: ['bash', 'file_read'] }), { mode: 0o600 });

    await new ConfigStore(configPath).clearTrustedTools();

    expect(await readJson()).toEqual({ preferences, trustedTools: [] });
  });

  it('untrusting a folder removes it and its MCP approvals', async () => {
    const root = await realpath(dir);
    const other = path.join(root, 'other');
    await writeFile(
      configPath,
      JSON.stringify({
        preferences,
        trustedProjects: [root, other],
        trustedMcpDefinitions: { [root]: { files: 'hash-1' }, [other]: { files: 'hash-2' } },
      }),
      { mode: 0o600 }
    );

    await new ConfigStore(configPath).untrustProject(root);

    expect(await readJson()).toEqual({
      preferences,
      trustedProjects: [other],
      trustedMcpDefinitions: { [other]: { files: 'hash-2' } },
    });
  });

  it('removing a directory drops it from the saved list', async () => {
    const kept = path.join(dir, 'kept');
    const removed = path.join(dir, 'removed');
    await writeFile(configPath, JSON.stringify({ preferences, additionalDirectories: [kept, removed] }), {
      mode: 0o600,
    });

    await new ConfigStore(configPath).removeDirectory(removed);

    expect(await readJson()).toEqual({ preferences, additionalDirectories: [kept] });
  });
});

describe('a save that cannot read the file part way through', () => {
  // A save reads the file for the sign-in fields, then the feature map, then the model fields.
  it.each([
    ['the feature map', 2, 'EBUSY'],
    ['the feature map', 2, 'EACCES'],
    ['the model fields', 3, 'EBUSY'],
  ])('fails when %s cannot be read (%s, %s) and leaves the file unchanged', async (_what, failingRead, code) => {
    const setup = new ConfigStore(configPath);
    await setup.save({ features: { alpha: true } });
    const contents = await readFile(configPath, 'utf-8');
    const store = new ConfigStore(configPath);
    await store.load();
    const realRead = fsPromises.readFile.bind(fsPromises);
    let reads = 0;
    vi.spyOn(fsPromises, 'readFile').mockImplementation((async (...args: Parameters<typeof realRead>) => {
      if (String(args[0]) === configPath && ++reads === failingRead) {
        throw Object.assign(new Error('read failed'), { code });
      }
      return realRead(...args);
    }) as typeof fsPromises.readFile);

    await expect(store.save({ defaultModel: 'other-model' })).rejects.toThrow(`Could not read ${configPath}: ${code}`);
    vi.mocked(fsPromises.readFile).mockRestore();

    expect(await readFile(configPath, 'utf-8')).toBe(contents);
  });
});

describe('after a refused save in a config this build cannot validate', () => {
  it('keeps a sign-in read from the file', async () => {
    await writeFile(configPath, JSON.stringify({ auth: signIn, trustedTools: 'notalist' }), { mode: 0o600 });
    const store = new ConfigStore(configPath);
    await store.reloadAuthTokens();

    await expect(store.trustTool('file_read')).rejects.toThrow(`${configPath} failed validation`);

    expect(await store.getAuthTokens()).toEqual(signIn);
  });

  it('keeps a backend address that was saved', async () => {
    await writeFile(configPath, JSON.stringify({ trustedTools: 'notalist' }), { mode: 0o600 });
    const store = new ConfigStore(configPath);
    await store.setCustomApiUrl('https://self.example.com');

    await expect(store.trustTool('file_read')).rejects.toThrow(`${configPath} failed validation`);

    expect((await store.load()).apiConfig?.customUrl).toBe('https://self.example.com');
  });

  it('keeps the sign-in and backend address after a save that failed reading the file', async () => {
    await writeFile(configPath, JSON.stringify({ auth: signIn, preferences: { theme: 'sepia' } }), { mode: 0o600 });
    const store = new ConfigStore(configPath);
    await store.reloadAuthTokens();
    await store.setCustomApiUrl('https://self.example.com');
    const realRead = fsPromises.readFile.bind(fsPromises);
    let failed = false;
    vi.spyOn(fsPromises, 'readFile').mockImplementation((async (...args: Parameters<typeof realRead>) => {
      if (!failed && String(args[0]) === configPath) {
        failed = true;
        throw Object.assign(new Error('resource busy'), { code: 'EBUSY' });
      }
      return realRead(...args);
    }) as typeof fsPromises.readFile);

    await expect(store.save({ preferences: { exportFormat: 'json' } })).rejects.toThrow('EBUSY');

    expect(await store.getAuthTokens()).toEqual(signIn);
    expect((await store.load()).apiConfig?.customUrl).toBe('https://self.example.com');
    expect((await store.load()).preferences.exportFormat).toBe('markdown');
  });

  it('keeps changes other callers made while the refused save was in flight', async () => {
    await writeFile(configPath, JSON.stringify({ toolApiKeys: 'bad' }), { mode: 0o600 });
    const store = new ConfigStore(configPath);
    await store.trustTool('t1');
    const internals = store as unknown as { mergeOverInvalidConfig: (...args: unknown[]) => Promise<unknown> };
    const merge = internals.mergeOverInvalidConfig.bind(store);
    let entered!: () => void;
    const inside = new Promise<void>(resolve => (entered = resolve));
    let release!: () => void;
    const held = new Promise<void>(resolve => (release = resolve));
    let calls = 0;
    internals.mergeOverInvalidConfig = async (...args: unknown[]) => {
      if (++calls === 1) {
        entered();
        await held;
      }
      return merge(...args);
    };

    const refused = store.save({ toolApiKeys: { serper: 'key-1' } });
    await inside;
    const untrusted = store.untrustTool('t1');
    const trusted = store.trustTool('t2');
    release();

    await expect(refused).rejects.toThrow(`${configPath} failed validation`);
    await untrusted;
    await trusted;
    expect(await readJson()).toEqual({ toolApiKeys: 'bad', trustedTools: ['t2'] });
    expect((await store.load()).trustedTools).toEqual(['t2']);
  });

  it('saves a change made while an earlier save was writing', async () => {
    await writeFile(configPath, JSON.stringify({ toolApiKeys: 'bad' }), { mode: 0o600 });
    const store = new ConfigStore(configPath);
    const internals = store as unknown as { mergeOverInvalidConfig: (...args: unknown[]) => Promise<unknown> };
    const merge = internals.mergeOverInvalidConfig.bind(store);
    let entered!: () => void;
    const inside = new Promise<void>(resolve => (entered = resolve));
    let release!: () => void;
    const held = new Promise<void>(resolve => (release = resolve));
    let calls = 0;
    internals.mergeOverInvalidConfig = async (...args: unknown[]) => {
      const merged = await merge(...args);
      if (++calls === 1) {
        entered();
        await held;
      }
      return merged;
    };

    const first = store.save({ preferences: { theme: 'light' } });
    await inside;
    const trusted = store.trustTool('t1');
    release();

    await first;
    await trusted;
    expect(await readJson()).toEqual({ toolApiKeys: 'bad', preferences: { theme: 'light' }, trustedTools: ['t1'] });
  });

  it('keeps a change another caller made while the refused save waited its turn', async () => {
    await writeFile(configPath, JSON.stringify({ toolApiKeys: 'bad' }), { mode: 0o600 });
    const store = new ConfigStore(configPath);
    await store.trustTool('t1');
    const internals = store as unknown as { mergeOverInvalidConfig: (...args: unknown[]) => Promise<unknown> };
    const merge = internals.mergeOverInvalidConfig.bind(store);
    let entered!: () => void;
    const inside = new Promise<void>(resolve => (entered = resolve));
    let release!: () => void;
    const held = new Promise<void>(resolve => (release = resolve));
    let calls = 0;
    internals.mergeOverInvalidConfig = async (...args: unknown[]) => {
      const merged = await merge(...args);
      if (++calls === 1) {
        entered();
        await held;
      }
      return merged;
    };

    const first = store.save({ preferences: { theme: 'light' } });
    await inside;
    const refused = store.save({ toolApiKeys: { serper: 'key-1' } });
    const trusted = store.trustTool('t2');
    release();

    await first;
    await expect(refused).rejects.toThrow(`${configPath} failed validation`);
    await trusted;
    expect((await readJson()).trustedTools).toEqual(['t1', 't2']);
    expect((await store.load()).trustedTools).toEqual(['t1', 't2']);
  });

  it('keeps changes other callers made while a save that failed for another reason was in flight', async () => {
    await writeFile(configPath, JSON.stringify({ toolApiKeys: 'bad' }), { mode: 0o600 });
    const store = new ConfigStore(configPath);
    await store.trustTool('t1');
    const internals = store as unknown as { mergeOverInvalidConfig: (...args: unknown[]) => Promise<unknown> };
    const merge = internals.mergeOverInvalidConfig.bind(store);
    let entered!: () => void;
    const inside = new Promise<void>(resolve => (entered = resolve));
    let release!: () => void;
    const held = new Promise<void>(resolve => (release = resolve));
    let calls = 0;
    internals.mergeOverInvalidConfig = async (...args: unknown[]) => {
      if (++calls === 1) {
        entered();
        await held;
        throw Object.assign(new Error('resource busy'), { code: 'EBUSY' });
      }
      return merge(...args);
    };

    const failed = store.save({ preferences: { exportFormat: 'json' } });
    await inside;
    const untrusted = store.untrustTool('t1');
    const trusted = store.trustTool('t2');
    release();

    await expect(failed).rejects.toThrow('resource busy');
    await untrusted;
    await trusted;
    expect(await readJson()).toEqual({ toolApiKeys: 'bad', trustedTools: ['t2'] });
    const config = await store.load();
    expect(config.trustedTools).toEqual(['t2']);
    expect(config.preferences.exportFormat).toBe('markdown');
  });

  it('drops a change whose save failed reading the model fields', async () => {
    await writeFile(configPath, JSON.stringify({ toolApiKeys: 'bad' }), { mode: 0o600 });
    const contents = await readFile(configPath, 'utf-8');
    const store = new ConfigStore(configPath);
    await store.load();
    const internals = store as unknown as { mergeModelFields: (...args: unknown[]) => Promise<unknown> };
    const mergeModelFields = internals.mergeModelFields.bind(store);
    let readingModelFields = false;
    internals.mergeModelFields = async (...args: unknown[]) => {
      readingModelFields = true;
      try {
        return await mergeModelFields(...args);
      } finally {
        readingModelFields = false;
      }
    };
    const realRead = fsPromises.readFile.bind(fsPromises);
    vi.spyOn(fsPromises, 'readFile').mockImplementation((async (...args: Parameters<typeof realRead>) => {
      if (String(args[0]) === configPath && readingModelFields) {
        throw Object.assign(new Error('resource busy'), { code: 'EBUSY' });
      }
      return realRead(...args);
    }) as typeof fsPromises.readFile);

    await expect(store.save({ preferences: { exportFormat: 'json' } })).rejects.toThrow('EBUSY');
    vi.mocked(fsPromises.readFile).mockRestore();

    expect(await readFile(configPath, 'utf-8')).toBe(contents);
    expect((await store.load()).preferences.exportFormat).toBe('markdown');
    await store.trustTool('t1');
    expect(await readJson()).toEqual({ toolApiKeys: 'bad', trustedTools: ['t1'] });
  });
});

describe('a backend switch or sign-in that does not reach the file', () => {
  const failRenameOnce = () => {
    const realRename = fsPromises.rename.bind(fsPromises);
    let failed = false;
    vi.spyOn(fsPromises, 'rename').mockImplementation((async (...args: Parameters<typeof realRename>) => {
      if (!failed) {
        failed = true;
        throw Object.assign(new Error('no space left'), { code: 'ENOSPC' });
      }
      return realRename(...args);
    }) as typeof fsPromises.rename);
  };

  const validConfigSignedIn = async () => {
    await new ConfigStore(configPath).setAuthTokens(signIn);
    const store = new ConfigStore(configPath);
    await store.load();
    return store;
  };

  it('keeps the session on the old backend when the switch cannot be written', async () => {
    const store = await validConfigSignedIn();
    failRenameOnce();

    await expect(store.switchApiEnvironment({ customUrl: 'https://self.example.com' })).rejects.toThrow(
      'no space left'
    );
    await store.trustTool('file_read');

    expect(await store.getAuthTokens()).toEqual(signIn);
    expect((await store.load()).apiConfig?.customUrl).toBeUndefined();
    const file = await readJson();
    expect(file.auth).toEqual(signIn);
    expect(file.apiConfig).toBeUndefined();
  });

  it('keeps the session on the old backend when the switch is refused', async () => {
    await writeFile(configPath, JSON.stringify({ auth: signIn, toolApiKeys: 'bad' }), { mode: 0o600 });
    const contents = await readFile(configPath, 'utf-8');
    const store = new ConfigStore(configPath);
    await store.reloadAuthTokens();
    const internals = store as unknown as {
      mergeOverInvalidConfig: (...args: unknown[]) => Promise<unknown>;
      invalidConfigError: () => Error;
    };
    const merge = internals.mergeOverInvalidConfig.bind(store);
    let calls = 0;
    internals.mergeOverInvalidConfig = async (...args: unknown[]) => {
      if (++calls === 1) throw internals.invalidConfigError();
      return merge(...args);
    };

    await expect(store.switchApiEnvironment({ customUrl: 'https://self.example.com' })).rejects.toThrow(
      'failed validation'
    );

    expect(await readFile(configPath, 'utf-8')).toBe(contents);
    expect(await store.getAuthTokens()).toEqual(signIn);
    expect((await store.load()).apiConfig?.customUrl).toBeUndefined();
  });

  it('does not record a backend choice that could not be written', async () => {
    const store = await validConfigSignedIn();
    failRenameOnce();

    await expect(store.markEndpointChosen()).rejects.toThrow('no space left');
    await store.trustTool('file_read');

    expect((await store.load()).apiConfig?.endpointChosen).toBeUndefined();
  });

  it('does not keep a first sign-in that could not be written', async () => {
    const store = new ConfigStore(configPath);
    await store.load();
    await rm(configPath, { force: true });
    failRenameOnce();

    await expect(store.setAuthTokens(signIn)).rejects.toThrow('no space left');
    await store.trustTool('file_read');

    expect(await store.getAuthTokens()).toBeNull();
    expect((await readJson()).auth).toBeUndefined();
  });
});

describe('a write that reaches the file', () => {
  const signedInStore = async () => {
    await new ConfigStore(configPath).setAuthTokens(signIn);
    const store = new ConfigStore(configPath);
    await store.load();
    return store;
  };

  it('keeps the sign-in and backend when it marks a backend chosen after the file was removed', async () => {
    await new ConfigStore(configPath).setAuthTokens(signIn);
    const saved = await readJson();
    await writeFile(configPath, JSON.stringify({ ...saved, apiConfig: { customUrl: 'https://self.example.com' } }), {
      mode: 0o600,
    });
    const store = new ConfigStore(configPath);
    await store.load();
    await rm(configPath);

    await store.markEndpointChosen();

    const file = await readJson();
    expect(file.auth).toEqual(signIn);
    expect(file.apiConfig).toEqual({ customUrl: 'https://self.example.com', endpointChosen: true });
    expect(await store.getAuthTokens()).toEqual(signIn);
  });

  it('moves the session to the new backend when setting permissions fails after the write', async () => {
    const store = await signedInStore();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(fsPromises, 'chmod').mockImplementationOnce(async () => {
      throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
    });

    await store.switchApiEnvironment({ customUrl: 'https://self.example.com' });

    expect((await readJson()).apiConfig).toEqual({ customUrl: 'https://self.example.com', endpointChosen: true });
    expect((await store.load()).apiConfig?.customUrl).toBe('https://self.example.com');
    expect(await store.getAuthTokens()).toBeNull();
  });

  it('reports a save as committed and warns when setting permissions fails after the write', async () => {
    const store = await signedInStore();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(fsPromises, 'chmod').mockImplementationOnce(async () => {
      throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
    });

    await store.save({ preferences: { exportFormat: 'json' } });

    expect((await readJson()).preferences).toMatchObject({ exportFormat: 'json' });
    expect((await store.load()).preferences.exportFormat).toBe('json');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not set its permissions to 0600'));
  });

  it('serves the saved settings when rebuilding the merged config fails after the write', async () => {
    const store = await signedInStore();
    const internals = store as unknown as { computeMerged: () => Promise<unknown> };
    const computeMerged = internals.computeMerged.bind(store);
    let calls = 0;
    internals.computeMerged = async () => {
      if (++calls === 1) throw new Error('merge failed');
      return computeMerged();
    };

    await expect(store.save({ preferences: { exportFormat: 'json' } })).rejects.toThrow('merge failed');

    expect((await readJson()).preferences).toMatchObject({ exportFormat: 'json' });
    expect((await store.load()).preferences.exportFormat).toBe('json');
  });

  it('serves the file when rebuilding the merged config fails on a switch that writes nothing', async () => {
    await new ConfigStore(configPath).setCustomApiUrl('https://self.example.com');
    const store = new ConfigStore(configPath);
    await store.load();
    await new ConfigStore(configPath).setAuthTokens(signIn);
    const contents = await readFile(configPath, 'utf-8');
    const internals = store as unknown as { computeMerged: () => Promise<unknown> };
    const computeMerged = internals.computeMerged.bind(store);
    let calls = 0;
    internals.computeMerged = async () => {
      if (++calls === 1) throw new Error('merge failed');
      return computeMerged();
    };

    await expect(store.switchApiEnvironment({ customUrl: 'https://self.example.com' })).rejects.toThrow('merge failed');

    expect(await readFile(configPath, 'utf-8')).toBe(contents);
    expect(await store.getAuthTokens()).toEqual(signIn);
  });
});

describe('loading from a working directory that was removed', () => {
  it('leaves a valid config file as it is', async () => {
    await new ConfigStore(configPath).setAuthTokens(signIn);
    const contents = await readFile(configPath, 'utf-8');
    vi.stubEnv('B4M_NO_PROJECT_CONFIG', '');
    vi.spyOn(process, 'cwd').mockImplementation(() => {
      throw Object.assign(new Error('uv_cwd: no such file or directory'), { code: 'ENOENT' });
    });

    const config = await new ConfigStore(configPath).load();
    vi.mocked(process.cwd).mockRestore();

    expect(config.auth).toEqual(signIn);
    expect(await readFile(configPath, 'utf-8')).toBe(contents);
  });
});
