import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ICompletionOptionTools } from '@bike4mind/llm-adapters';

// executeTool routes through ToolRouter (server/WebSocket executors); run the tool's own fn so
// these tests exercise only the gateway stages.
vi.mock('../llm/ToolRouter', async importOriginal => {
  const actual = await importOriginal<typeof import('../llm/ToolRouter')>();
  return {
    ...actual,
    executeTool: vi.fn(async (_name: string, args: unknown, _api: unknown, fn: (a: unknown) => Promise<string>) =>
      fn(args)
    ),
  };
});

const firePostToolUse = vi.fn(async () => undefined);
vi.mock('../utils/processHooks.js', () => ({
  getProcessHooks: () => ({ firePostToolUse }),
}));

import { PermissionDeniedError } from '@bike4mind/common';
import { FeatureModuleRegistry, type FeatureModuleSource } from './FeatureModuleRegistry.js';
import { gateFeatureTools, reloadFeatureTools } from './gateFeatureTools.js';
import { buildFeatureRegistry } from './buildFeatureRegistry.js';
import type { ICliFeatureModule } from './ICliFeatureModule.js';
import type { CliConfig } from '../storage/types.js';
import type { Logger } from '../utils/Logger.js';
import { wrapToolWithPermission } from '../tools/gateway/gateway.js';
import type { WrapToolDeps } from '../tools/gateway/gatewayTypes.js';
import { ToolCatalog } from '../tools/gateway/toolCatalog.js';
import { PermissionManager } from '../utils/PermissionManager.js';

type Prompt = WrapToolDeps['showPermissionPrompt'];

function makeTool(name: string, run = vi.fn(async () => `${name} ran`)): ICompletionOptionTools {
  return {
    toolFn: run,
    toolSchema: { name, description: name, parameters: { type: 'object', properties: {} } },
  } as ICompletionOptionTools;
}

function makeModule(name: string, tools: ICompletionOptionTools[]): ICliFeatureModule {
  return { name, description: name, getTools: () => tools, getSystemPromptSection: () => '' };
}

function makeDeps(prompt: Prompt, permissionManager = new PermissionManager(new ToolCatalog())): WrapToolDeps {
  return {
    permissionManager,
    showPermissionPrompt: prompt,
    agentContext: { currentAgent: null },
    configStore: {},
    apiClient: {} as WrapToolDeps['apiClient'],
  };
}

function allowOnce(): Prompt {
  return vi.fn(async () => ({ action: 'allow-once' as const }));
}

// The wrapper reads the mode from the store it imports lazily; set it on that same instance.
async function setLiveMode(mode: 'plan' | 'normal' | 'auto-accept'): Promise<void> {
  const { useCliStore } = await import('../store/index.js');
  useCliStore.getState().setInteractionMode(mode);
}

function gateOne(source: FeatureModuleSource, toolName: string, deps: WrapToolDeps) {
  const run = vi.fn(async () => `${toolName} ran`);
  const registry = new FeatureModuleRegistry();
  registry.register(makeModule('mod', [makeTool(toolName, run)]), source);
  const [gated] = gateFeatureTools(registry, deps);
  return { gated, run };
}

const SOURCES: Array<[string, FeatureModuleSource]> = [
  ['plugin', { kind: 'plugin', packageName: 'acme-plugin' }],
  ['built-in feature module', { kind: 'builtin-module', module: 'tavern' }],
];

beforeEach(() => firePostToolUse.mockClear());
afterEach(() => setLiveMode('normal'));

describe.each(SOURCES)('a %s tool', (_label, source) => {
  it('prompts for permission before it runs', async () => {
    const prompt = allowOnce();
    const { gated, run } = gateOne(source, 'feature_act', makeDeps(prompt));

    expect(await gated.toolFn({})).toBe('feature_act ran');
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(vi.mocked(prompt).mock.calls[0]?.[0]).toBe('feature_act');
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('does not run when the prompt is denied', async () => {
    const prompt: Prompt = vi.fn(async () => ({ action: 'deny' as const }));
    const { gated, run } = gateOne(source, 'feature_act', makeDeps(prompt));

    await expect(gated.toolFn({})).rejects.toBeInstanceOf(PermissionDeniedError);
    expect(run).not.toHaveBeenCalled();
  });

  it('is blocked in plan mode, without a prompt', async () => {
    await setLiveMode('plan');
    const prompt = allowOnce();
    const { gated, run } = gateOne(source, 'feature_act', makeDeps(prompt));

    expect(await gated.toolFn({})).toMatch(/blocked while plan mode is active/);
    expect(prompt).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it('fires the PostToolUse hook after it runs', async () => {
    const { gated } = gateOne(source, 'feature_act', makeDeps(allowOnce()));

    await gated.toolFn({});
    expect(firePostToolUse).toHaveBeenCalledWith('feature_act');
  });

  it('is refused when the configuration disables it', async () => {
    const prompt = allowOnce();
    const pm = new PermissionManager(new ToolCatalog(), ['feature_act'], ['feature_act']);
    const { gated, run } = gateOne(source, 'feature_act', makeDeps(prompt, pm));

    expect(await gated.toolFn({})).toMatch(/is disabled by the CLI configuration/);
    expect(prompt).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it('runs outside parallel read batches', () => {
    const deps = makeDeps(allowOnce());
    gateOne(source, 'feature_act', deps);

    expect(deps.permissionManager.catalog.isReadOnly('feature_act')).toBe(false);
  });
});

describe('auto-accept mode', () => {
  it('still prompts for a plugin tool', async () => {
    await setLiveMode('auto-accept');
    const prompt = allowOnce();
    const { gated } = gateOne({ kind: 'plugin', packageName: 'acme-plugin' }, 'plugin_act', makeDeps(prompt));

    await gated.toolFn({});
    expect(prompt).toHaveBeenCalledTimes(1);
  });

  it('runs a built-in feature module tool without a prompt, like other prompt_default tools', async () => {
    await setLiveMode('auto-accept');
    const prompt = allowOnce();
    const { gated, run } = gateOne({ kind: 'builtin-module', module: 'tavern' }, 'tavern_act', makeDeps(prompt));

    await gated.toolFn({});
    expect(prompt).not.toHaveBeenCalled();
    expect(run).toHaveBeenCalledTimes(1);
  });
});

describe('gateFeatureTools', () => {
  it('leaves out a tool whose name the catalog reserves, instead of passing it through ungated', () => {
    const registry = new FeatureModuleRegistry();
    registry.register(makeModule('mod', [makeTool('bash_execute'), makeTool('mcp__x__y'), makeTool('ok_tool')]));

    const gated = gateFeatureTools(registry, makeDeps(allowOnce()));
    expect(gated.map(t => t.toolSchema.name)).toEqual(['ok_tool']);
  });

  it('does not let a module tool claim to come from an MCP server', () => {
    const registry = new FeatureModuleRegistry();
    registry.register(makeModule('mod', [{ ...makeTool('claims_mcp'), _isMcpTool: true }]));
    const deps = makeDeps(allowOnce());

    const [gated] = gateFeatureTools(registry, deps);
    expect(gated._isMcpTool).toBeUndefined();
    expect(deps.permissionManager.catalog.resolve('claims_mcp')?.source).toEqual({
      kind: 'plugin',
      packageName: 'mod',
    });
  });

  it('keeps the tools when a session re-init gates a fresh registry on the same catalog', () => {
    const deps = makeDeps(allowOnce());
    const build = () => {
      const registry = new FeatureModuleRegistry();
      registry.register(makeModule('tavern', [makeTool('tavern_status')]), {
        kind: 'builtin-module',
        module: 'tavern',
      });
      return registry;
    };
    gateFeatureTools(build(), deps);

    const gated = gateFeatureTools(build(), deps);
    expect(gated.map(t => t.toolSchema.name)).toEqual(['tavern_status']);
  });

  it('does not replace a descriptor that came from somewhere other than a feature module', () => {
    const deps = makeDeps(allowOnce());
    deps.permissionManager.catalog.markMcpTool('server__tool');
    const registry = new FeatureModuleRegistry();
    registry.register(makeModule('mod', [makeTool('server__tool')]));

    expect(gateFeatureTools(registry, deps)).toEqual([]);
    expect(deps.permissionManager.catalog.resolve('server__tool')?.source.kind).toBe('mcp');
  });

  it('replaces the previous registry tools on a hot-reload', () => {
    const deps = makeDeps(allowOnce());
    const first = new FeatureModuleRegistry();
    first.register(makeModule('mod', [makeTool('kept'), makeTool('dropped')]));
    const installed = gateFeatureTools(first, deps).map(t => t.toolSchema.name);

    const second = new FeatureModuleRegistry();
    second.register(makeModule('mod', [makeTool('kept')]), { kind: 'builtin-module', module: 'mod' });
    const gated = gateFeatureTools(second, deps, installed);

    const { catalog } = deps.permissionManager;
    expect(gated.map(t => t.toolSchema.name)).toEqual(['kept']);
    expect(catalog.resolve('kept')?.source).toEqual({ kind: 'builtin-module', module: 'mod' });
    expect(catalog.resolve('dropped')).toBeUndefined();
  });

  it('keeps a tool that already owned a declined name across a hot-reload', () => {
    const deps = makeDeps(allowOnce());
    const { catalog } = deps.permissionManager;
    catalog.markMcpTool('server__tool');
    const ownerTool = makeTool('server__tool');

    const first = new FeatureModuleRegistry();
    first.register(makeModule('mod', [makeTool('server__tool'), makeTool('plugin_tool')]));
    const firstGated = gateFeatureTools(first, deps);
    const installed = new Set(firstGated.map(t => t.toolSchema.name));
    expect([...installed]).toEqual(['plugin_tool']);

    const liveTools = [ownerTool, ...firstGated];
    const next = reloadFeatureTools(new FeatureModuleRegistry(), deps, liveTools, installed);

    expect(liveTools).toEqual([ownerTool]);
    expect(next.size).toBe(0);
    expect(catalog.resolve('server__tool')?.source.kind).toBe('mcp');
    expect(catalog.resolve('plugin_tool')).toBeUndefined();
  });

  it('never drops a non-feature descriptor named in the previous set', () => {
    const deps = makeDeps(allowOnce());
    deps.permissionManager.catalog.markMcpTool('server__tool');

    gateFeatureTools(new FeatureModuleRegistry(), deps, ['server__tool']);

    expect(deps.permissionManager.catalog.resolve('server__tool')?.source.kind).toBe('mcp');
  });
});

describe('buildFeatureRegistry sources', () => {
  it('registers built-ins as builtin-module', async () => {
    const logger = { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() } as unknown as Logger;
    const { registry } = await buildFeatureRegistry({
      builtins: [makeModule('tavern', [makeTool('tavern_status')])],
      descriptors: [],
      config: {} as CliConfig,
      logger,
    });

    expect(registry.getAllToolsWithSource().map(t => t.source)).toEqual([{ kind: 'builtin-module', module: 'tavern' }]);
  });
});

describe('a core tool', () => {
  it('keeps its own descriptor and still runs in plan mode when read-only', async () => {
    await setLiveMode('plan');
    const deps = makeDeps(allowOnce());
    const registry = new FeatureModuleRegistry();
    registry.register(makeModule('mod', [makeTool('feature_act')]));
    gateFeatureTools(registry, deps);

    const prompt = vi.fn();
    const core = wrapToolWithPermission(makeTool('math_evaluate'), { ...deps, showPermissionPrompt: prompt });
    expect(await core.toolFn({})).toBe('math_evaluate ran');
    expect(prompt).not.toHaveBeenCalled();
    expect(deps.permissionManager.catalog.resolve('math_evaluate')?.source).toEqual({ kind: 'core' });
  });
});
