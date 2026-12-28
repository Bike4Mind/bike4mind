import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'path';
import { promises as fs, existsSync } from 'fs';
import { tmpdir } from 'os';
import { ConfigStore } from '../../../storage/ConfigStore.js';
import { PermissionManager } from '../../../utils/PermissionManager.js';
import { ToolCatalog } from '../toolCatalog.js';
import {
  applyPromptResponse,
  canRunWithoutPrompt,
  disabledToolRefusal,
  persistToolTrust,
} from './permissionDecision.js';
import { __resetHostAllowlistCacheForTests } from './hostAllowlist.js';

describe('persistToolTrust (folder-trust gate)', () => {
  let base: string;
  let projectDir: string;
  let globalConfigPath: string;
  let originalCwd: string;

  beforeEach(async () => {
    originalCwd = process.cwd();
    base = await fs.mkdtemp(path.join(tmpdir(), 'b4m-persist-trust-'));
    projectDir = path.join(base, 'proj');
    await fs.mkdir(path.join(projectDir, '.git'), { recursive: true }); // findProjectConfigDir marker
    globalConfigPath = path.join(base, 'global', 'config.json');
    await fs.mkdir(path.dirname(globalConfigPath), { recursive: true });
    process.chdir(projectDir);
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    await fs.rm(base, { recursive: true, force: true }).catch(() => {});
  });

  it('falls back to global (and writes no repo file) in an untrusted folder', async () => {
    const store = new ConfigStore(globalConfigPath);
    await store.load(); // untrusted is the default
    const pm = new PermissionManager(new ToolCatalog());

    await persistToolTrust('file_read', pm, store);

    // No .bike4mind/ dropped into the repo the user never trusted.
    expect(existsSync(path.join(projectDir, '.bike4mind'))).toBe(false);

    // The decision is honored on next launch: it landed in the global layer.
    const reloaded = await new ConfigStore(globalConfigPath).load();
    expect(reloaded.trustedTools).toContain('file_read');
    const pmReloaded = new PermissionManager(new ToolCatalog(), reloaded.trustedTools);
    expect(pmReloaded.needsPermission('file_read')).toBe(false);
  });

  it('persists to project-local when the folder IS trusted', async () => {
    const store = new ConfigStore(globalConfigPath);
    await store.load();
    expect(await store.trustProject()).toBe(true);
    const pm = new PermissionManager(new ToolCatalog());

    await persistToolTrust('file_read', pm, store);

    const localRaw = JSON.parse(await fs.readFile(path.join(projectDir, '.bike4mind', 'local.json'), 'utf-8'));
    expect(localRaw.trustedTools).toContain('file_read');
    // Trusted-path persistence must NOT also write it to the global layer.
    const reloadedGlobal = JSON.parse(await fs.readFile(globalConfigPath, 'utf-8'));
    expect(reloadedGlobal.trustedTools ?? []).not.toContain('file_read');
  });
});

describe('canRunWithoutPrompt', () => {
  const base = {
    toolName: 'file_read',
    isMcpTool: false,
    forcePrompt: false,
    isSandboxed: false,
    interactionMode: 'normal' as const,
  };

  it('runs a tool that needs no permission', () => {
    const permissionManager = new PermissionManager(new ToolCatalog());
    expect(canRunWithoutPrompt({ ...base, toolName: 'math_evaluate', permissionManager })).toBe(true);
  });

  it('prompts for a tool that needs permission in normal mode', () => {
    const permissionManager = new PermissionManager(new ToolCatalog());
    expect(canRunWithoutPrompt({ ...base, permissionManager })).toBe(false);
  });

  it('runs a trusted tool', () => {
    expect(
      canRunWithoutPrompt({ ...base, permissionManager: new PermissionManager(new ToolCatalog(), ['file_read']) })
    ).toBe(true);
  });

  it('prompts whenever a gate forced it, even for an auto-approved tool in auto-accept mode', () => {
    expect(
      canRunWithoutPrompt({
        ...base,
        toolName: 'math_evaluate',
        forcePrompt: true,
        interactionMode: 'auto-accept',
        permissionManager: new PermissionManager(new ToolCatalog()),
      })
    ).toBe(false);
  });
});

describe('auto-accept scope', () => {
  const autoAccept = {
    isMcpTool: false,
    forcePrompt: false,
    isSandboxed: false,
    interactionMode: 'auto-accept' as const,
  };
  const runsUnprompted = (toolName: string, permissionManager = new PermissionManager(new ToolCatalog())) =>
    canRunWithoutPrompt({ ...autoAccept, toolName, permissionManager });

  it.each(['create_file', 'edit_local_file', 'delete_file'])('auto-accepts the checkpointed file edit %s', toolName => {
    expect(runsUnprompted(toolName)).toBe(true);
  });

  it.each(['file_read', 'grep_search', 'web_fetch', 'git_status', 'lattice_query'])(
    'auto-accepts the prompt_default tool %s that has no rule',
    toolName => {
      expect(runsUnprompted(toolName)).toBe(true);
    }
  );

  it('still prompts for a tool the catalog cannot resolve', () => {
    expect(runsUnprompted('some_unregistered_tool')).toBe(false);
  });

  it.each([
    'bash_execute',
    'shell_execute',
    'write_shell_stdin',
    'kill_background_shell',
    'git_commit',
    'git_push',
    'skill',
    'edit_file',
  ])('still prompts for the prompt_always tool %s', toolName => {
    expect(runsUnprompted(toolName)).toBe(false);
  });

  it('still prompts for an MCP tool and a hook', () => {
    const catalog = new ToolCatalog();
    catalog.markMcpTool('github__create_issue');
    const permissionManager = new PermissionManager(catalog);
    expect(
      canRunWithoutPrompt({ ...autoAccept, toolName: 'github__create_issue', isMcpTool: true, permissionManager })
    ).toBe(false);
    expect(runsUnprompted('agent_hook:pre_tool', permissionManager)).toBe(false);
  });

  it('a session trust still lets a prompt_always tool skip the prompt, as in normal mode', () => {
    const permissionManager = new PermissionManager(new ToolCatalog());
    permissionManager.trustToolForSession('bash_execute');
    expect(runsUnprompted('bash_execute', permissionManager)).toBe(true);
  });

  it.each(['create_file', 'file_read', 'math_evaluate'])(
    'never auto-accepts the disabled or denied tool %s, even one that is otherwise covered',
    toolName => {
      const permissionManager = new PermissionManager(new ToolCatalog(), [toolName], [toolName]);
      expect(runsUnprompted(toolName, permissionManager)).toBe(false);
      expect(canRunWithoutPrompt({ ...autoAccept, interactionMode: 'normal', toolName, permissionManager })).toBe(
        false
      );
    }
  );
});

describe('disabledToolRefusal', () => {
  let base: string;
  let projectDir: string;
  let globalConfigPath: string;
  let originalCwd: string;

  beforeEach(async () => {
    originalCwd = process.cwd();
    base = await fs.mkdtemp(path.join(tmpdir(), 'b4m-disabled-tools-'));
    projectDir = path.join(base, 'proj');
    await fs.mkdir(path.join(projectDir, '.git'), { recursive: true }); // findProjectConfigDir marker
    await fs.mkdir(path.join(projectDir, '.bike4mind'), { recursive: true });
    await fs.writeFile(
      path.join(projectDir, '.bike4mind', 'config.json'),
      JSON.stringify({ tools: { denied: ['delete_file'] } })
    );
    globalConfigPath = path.join(base, 'global', 'config.json');
    await fs.mkdir(path.dirname(globalConfigPath), { recursive: true });
    process.chdir(projectDir);
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    await fs.rm(base, { recursive: true, force: true }).catch(() => {});
  });

  async function permissionManagerFromConfig(): Promise<PermissionManager> {
    const store = new ConfigStore(globalConfigPath);
    await store.load();
    expect(await store.trustProject()).toBe(true);
    const globalRaw = JSON.parse(await fs.readFile(globalConfigPath, 'utf-8'));
    globalRaw.tools.disabled = [...globalRaw.tools.disabled, 'web_fetch'];
    await fs.writeFile(globalConfigPath, JSON.stringify(globalRaw));
    const config = await new ConfigStore(globalConfigPath).load();
    expect(config.tools.disabled).toEqual(expect.arrayContaining(['delete_file', 'web_fetch']));
    return new PermissionManager(new ToolCatalog(), config.trustedTools ?? [], config.tools.disabled);
  }

  it('refuses a project-denied tool and a globally disabled tool', async () => {
    const permissionManager = await permissionManagerFromConfig();
    expect(disabledToolRefusal('delete_file', permissionManager)).toMatch(/"delete_file" is disabled/);
    expect(disabledToolRefusal('web_fetch', permissionManager)).toMatch(/"web_fetch" is disabled/);
  });

  it('lets a tool with no disable or deny rule through', async () => {
    const permissionManager = await permissionManagerFromConfig();
    expect(disabledToolRefusal('create_file', permissionManager)).toBeNull();
  });
});

describe('canRunWithoutPrompt with a host allowlist (claude --allowedTools)', () => {
  const original = process.env.B4M_ALLOWED_TOOLS;
  const base = { isMcpTool: false, forcePrompt: false, isSandboxed: false, interactionMode: 'normal' as const };

  beforeEach(() => {
    process.env.B4M_ALLOWED_TOOLS = JSON.stringify(['mcp__host__*']);
    __resetHostAllowlistCacheForTests();
  });
  afterEach(() => {
    if (original === undefined) delete process.env.B4M_ALLOWED_TOOLS;
    else process.env.B4M_ALLOWED_TOOLS = original;
    __resetHostAllowlistCacheForTests();
  });

  it('runs an MCP tool the claude-form pattern names, without a prompt', () => {
    const permissionManager = new PermissionManager(new ToolCatalog());
    expect(canRunWithoutPrompt({ ...base, toolName: 'host__read_self', isMcpTool: true, permissionManager })).toBe(
      true
    );
  });

  it('still prompts for a built-in and for another server', () => {
    const permissionManager = new PermissionManager(new ToolCatalog());
    expect(canRunWithoutPrompt({ ...base, toolName: 'bash_execute', permissionManager })).toBe(false);
    expect(canRunWithoutPrompt({ ...base, toolName: 'github__create_issue', isMcpTool: true, permissionManager })).toBe(
      false
    );
  });

  it('a disabled or denied tool is not run even when the allowlist names it', () => {
    const permissionManager = new PermissionManager(new ToolCatalog(), [], ['host__read_self']);
    expect(canRunWithoutPrompt({ ...base, toolName: 'host__read_self', isMcpTool: true, permissionManager })).toBe(
      false
    );
    expect(disabledToolRefusal('host__read_self', permissionManager)).toMatch(/is disabled/);
  });

  it('a forced prompt still wins over the allowlist', () => {
    const permissionManager = new PermissionManager(new ToolCatalog());
    expect(
      canRunWithoutPrompt({
        ...base,
        toolName: 'host__read_self',
        isMcpTool: true,
        forcePrompt: true,
        permissionManager,
      })
    ).toBe(false);
  });
});

describe('applyPromptResponse', () => {
  it('throws on deny', async () => {
    const permissionManager = new PermissionManager(new ToolCatalog());
    await expect(applyPromptResponse('file_read', {}, 'deny', permissionManager, {})).rejects.toThrow();
  });

  it('trusts the tool for the session on allow-session', async () => {
    const permissionManager = new PermissionManager(new ToolCatalog());
    await applyPromptResponse('file_read', {}, 'allow-session', permissionManager, {});
    expect(permissionManager.needsPermission('file_read')).toBe(false);
  });

  it('persists trust on allow-always and leaves allow-once without side effects', async () => {
    const permissionManager = new PermissionManager(new ToolCatalog());
    const configStore = { getProjectConfigDir: () => null, trustTool: vi.fn() };
    await applyPromptResponse('file_read', {}, 'allow-once', permissionManager, configStore);
    expect(configStore.trustTool).not.toHaveBeenCalled();
    expect(permissionManager.needsPermission('file_read')).toBe(true);
    await applyPromptResponse('file_read', {}, 'allow-always', permissionManager, configStore);
    expect(configStore.trustTool).toHaveBeenCalledWith('file_read');
  });

  it('on allow-always, saves a plugin tool under its source-keyed name', async () => {
    const catalog = new ToolCatalog();
    catalog.register('deploy_preview', {
      source: { kind: 'plugin', packageName: 'plugin-a' },
      effect: 'read',
      approval: 'prompt_default',
    });
    const permissionManager = new PermissionManager(catalog);
    const configStore = { getProjectConfigDir: () => null, trustTool: vi.fn() };
    await applyPromptResponse('deploy_preview', {}, 'allow-always', permissionManager, configStore);
    expect(configStore.trustTool).toHaveBeenCalledWith('plugin:plugin-a/deploy_preview');
    expect(permissionManager.needsPermission('deploy_preview')).toBe(false);
  });

  it('on allow-always, prints a failed save and still allows the tool for the session', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const permissionManager = new PermissionManager(new ToolCatalog());
    const configStore = {
      getProjectConfigDir: () => null,
      trustTool: vi.fn().mockRejectedValue(new Error('Could not save settings: config.json failed validation')),
    };

    await expect(
      applyPromptResponse('file_read', {}, 'allow-always', permissionManager, configStore)
    ).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledWith(
      'Trusted file_read for this session only; could not save it: Could not save settings: config.json failed validation'
    );
    expect(permissionManager.needsPermission('file_read')).toBe(false);
  });
});
