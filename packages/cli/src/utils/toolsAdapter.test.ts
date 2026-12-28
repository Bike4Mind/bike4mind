/**
 * Tests for wrapToolWithHooks function
 *
 * Tests the hook wrapper functionality that intercepts tool execution
 * with PreToolUse, PostToolUse, and PostToolUseFailure lifecycle hooks.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import path from 'path';
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import {
  wrapToolWithHooks,
  buildCliToolList,
  generateCliTools,
  type CliToolListInput,
  type HookWrapperContext,
  type ToolFilter,
} from './toolsAdapter.js';
import { ConfigStore } from '../storage/ConfigStore.js';
import { PermissionManager } from './PermissionManager.js';
import { ToolCatalog } from '../tools/gateway/toolCatalog.js';
import type { ICompletionOptionTools } from '@bike4mind/llm-adapters';
import type { ApiClient } from '../auth/ApiClient.js';
import type { AgentHooks, HookMatcher } from '../agents/types.js';
import { HookBlockedError } from '../agents/types.js';
import type { ShellCommandPermissionDeps } from './commandPermission.js';
import { useCliStore } from '../store/index.js';

// Mock the hookExecutor module
vi.mock('../agents/hookExecutor.js', () => ({
  executeHooks: vi.fn(),
  buildHookContext: vi.fn(),
}));

import { executeHooks, buildHookContext } from '../agents/hookExecutor.js';

// Helper to create a mock tool
function createMockTool(name: string, fn?: (args: unknown) => Promise<string>): ICompletionOptionTools {
  return {
    toolFn: fn ?? vi.fn().mockResolvedValue('tool result'),
    toolSchema: {
      name,
      description: `Mock ${name} tool`,
      parameters: {
        type: 'object',
        properties: {
          input: { type: 'string', description: 'Test input' },
        },
        required: ['input'],
      },
    },
  };
}

// Helper to create a mock hook matcher
function createMockHookMatcher(matcher?: string): HookMatcher[] {
  return [
    {
      matcher,
      hooks: [{ type: 'command', command: 'echo test' }],
    },
  ];
}

// executeHooks is mocked in this suite, so the permission is never consulted -
// it only has to type-check now that HookWrapperContext.permission is required.
const NOOP_PERM = {
  permissionManager: { needsPermission: () => false },
  promptFn: async () => ({ action: 'allow-once' as const }),
} as unknown as ShellCommandPermissionDeps;

// Default hook context for tests
const defaultHookContext: HookWrapperContext = {
  sessionId: 'test-session',
  agentName: 'test-agent',
  cwd: '/test/cwd',
  permission: NOOP_PERM,
};

describe('wrapToolWithHooks', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    // Default mock implementations
    vi.mocked(buildHookContext).mockImplementation(params => ({
      session_id: params.sessionId,
      agent_name: params.agentName,
      cwd: params.cwd,
      hook_event_name: params.hookEventName,
      tool_name: params.toolName,
      tool_input: params.toolInput,
      tool_result: params.toolResult,
      error: params.error,
    }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('no hooks scenarios', () => {
    it('should return original tool when hooks is undefined', () => {
      const tool = createMockTool('test_tool');

      const wrappedTool = wrapToolWithHooks(tool, undefined, defaultHookContext);

      // Should be the exact same object reference
      expect(wrappedTool).toBe(tool);
    });

    it('should return original tool when only Stop hooks defined (no PreToolUse/PostToolUse/PostToolUseFailure)', () => {
      const tool = createMockTool('test_tool');
      const hooks: AgentHooks = {
        Stop: createMockHookMatcher(),
      };

      const wrappedTool = wrapToolWithHooks(tool, hooks, defaultHookContext);

      // Should be the exact same object reference (no tool hooks means no wrapping)
      expect(wrappedTool).toBe(tool);
    });

    it('should return original tool when hooks object is empty', () => {
      const tool = createMockTool('test_tool');
      const hooks: AgentHooks = {};

      const wrappedTool = wrapToolWithHooks(tool, hooks, defaultHookContext);

      expect(wrappedTool).toBe(tool);
    });
  });

  describe('PreToolUse hook scenarios', () => {
    it('should execute tool normally when PreToolUse hook returns allow decision', async () => {
      const originalFn = vi.fn().mockResolvedValue('tool result');
      const tool = createMockTool('test_tool', originalFn);
      const hooks: AgentHooks = {
        PreToolUse: createMockHookMatcher('test_tool'),
      };

      vi.mocked(executeHooks).mockResolvedValue({ decision: 'allow' });

      const wrappedTool = wrapToolWithHooks(tool, hooks, defaultHookContext);
      const result = await wrappedTool.toolFn({ input: 'test' });

      expect(result).toBe('tool result');
      expect(originalFn).toHaveBeenCalledWith({ input: 'test' });
      expect(executeHooks).toHaveBeenCalledTimes(1);
      expect(buildHookContext).toHaveBeenCalledWith(
        expect.objectContaining({
          hookEventName: 'PreToolUse',
          toolName: 'test_tool',
          toolInput: { input: 'test' },
        })
      );
    });

    it('should return denial message without executing tool when PreToolUse hook returns deny decision', async () => {
      const originalFn = vi.fn().mockResolvedValue('tool result');
      const tool = createMockTool('test_tool', originalFn);
      const hooks: AgentHooks = {
        PreToolUse: createMockHookMatcher('test_tool'),
      };

      vi.mocked(executeHooks).mockResolvedValue({
        decision: 'deny',
        reason: 'Tool is not allowed',
      });

      const wrappedTool = wrapToolWithHooks(tool, hooks, defaultHookContext);
      const result = await wrappedTool.toolFn({ input: 'test' });

      expect(result).toBe('Tool execution denied by hook: Tool is not allowed');
      expect(originalFn).not.toHaveBeenCalled();
    });

    it('should return default denial message when PreToolUse deny has no reason', async () => {
      const originalFn = vi.fn().mockResolvedValue('tool result');
      const tool = createMockTool('test_tool', originalFn);
      const hooks: AgentHooks = {
        PreToolUse: createMockHookMatcher('test_tool'),
      };

      vi.mocked(executeHooks).mockResolvedValue({ decision: 'deny' });

      const wrappedTool = wrapToolWithHooks(tool, hooks, defaultHookContext);
      const result = await wrappedTool.toolFn({ input: 'test' });

      expect(result).toBe('Tool execution denied by hook: No reason provided');
      expect(originalFn).not.toHaveBeenCalled();
    });

    it('should throw HookBlockedError when PreToolUse hook returns block decision', async () => {
      const originalFn = vi.fn().mockResolvedValue('tool result');
      const tool = createMockTool('test_tool', originalFn);
      const hooks: AgentHooks = {
        PreToolUse: createMockHookMatcher('test_tool'),
      };

      vi.mocked(executeHooks).mockResolvedValue({
        decision: 'block',
        reason: 'Critical security violation',
      });

      const wrappedTool = wrapToolWithHooks(tool, hooks, defaultHookContext);

      await expect(wrappedTool.toolFn({ input: 'test' })).rejects.toThrow(HookBlockedError);
      await expect(wrappedTool.toolFn({ input: 'test' })).rejects.toThrow(
        'Hook blocked execution of test_tool: Critical security violation'
      );
      expect(originalFn).not.toHaveBeenCalled();
    });

    it('should throw HookBlockedError with default reason when PreToolUse block has no reason', async () => {
      const originalFn = vi.fn().mockResolvedValue('tool result');
      const tool = createMockTool('test_tool', originalFn);
      const hooks: AgentHooks = {
        PreToolUse: createMockHookMatcher('test_tool'),
      };

      vi.mocked(executeHooks).mockResolvedValue({ decision: 'block' });

      const wrappedTool = wrapToolWithHooks(tool, hooks, defaultHookContext);

      await expect(wrappedTool.toolFn({ input: 'test' })).rejects.toThrow(
        'Hook blocked execution of test_tool: No reason provided'
      );
    });

    it('should modify tool arguments when PreToolUse hook returns updatedInput', async () => {
      const originalFn = vi.fn().mockResolvedValue('tool result');
      const tool = createMockTool('test_tool', originalFn);
      const hooks: AgentHooks = {
        PreToolUse: createMockHookMatcher('test_tool'),
      };

      vi.mocked(executeHooks).mockResolvedValue({
        decision: 'allow',
        updatedInput: { input: 'modified value', extra: 'added field' },
      });

      const wrappedTool = wrapToolWithHooks(tool, hooks, defaultHookContext);
      await wrappedTool.toolFn({ input: 'original value' });

      // Original input should be merged with updatedInput
      expect(originalFn).toHaveBeenCalledWith({
        input: 'modified value',
        extra: 'added field',
      });
    });

    it('should preserve original args when updatedInput only adds new fields', async () => {
      const originalFn = vi.fn().mockResolvedValue('tool result');
      const tool = createMockTool('test_tool', originalFn);
      const hooks: AgentHooks = {
        PreToolUse: createMockHookMatcher('test_tool'),
      };

      vi.mocked(executeHooks).mockResolvedValue({
        decision: 'allow',
        updatedInput: { newField: 'new value' },
      });

      const wrappedTool = wrapToolWithHooks(tool, hooks, defaultHookContext);
      await wrappedTool.toolFn({ input: 'original' });

      expect(originalFn).toHaveBeenCalledWith({
        input: 'original',
        newField: 'new value',
      });
    });
  });

  describe('PostToolUse hook scenarios', () => {
    it('should return tool result normally when PostToolUse hook returns allow decision', async () => {
      const originalFn = vi.fn().mockResolvedValue('tool result');
      const tool = createMockTool('test_tool', originalFn);
      const hooks: AgentHooks = {
        PostToolUse: createMockHookMatcher('test_tool'),
      };

      vi.mocked(executeHooks).mockResolvedValue({ decision: 'allow' });

      const wrappedTool = wrapToolWithHooks(tool, hooks, defaultHookContext);
      const result = await wrappedTool.toolFn({ input: 'test' });

      expect(result).toBe('tool result');
      expect(executeHooks).toHaveBeenCalledTimes(1);
      expect(buildHookContext).toHaveBeenCalledWith(
        expect.objectContaining({
          hookEventName: 'PostToolUse',
          toolName: 'test_tool',
          toolInput: { input: 'test' },
          toolResult: 'tool result',
        })
      );
    });

    it('should throw HookBlockedError when PostToolUse hook returns block decision', async () => {
      const originalFn = vi.fn().mockResolvedValue('tool result');
      const tool = createMockTool('test_tool', originalFn);
      const hooks: AgentHooks = {
        PostToolUse: createMockHookMatcher('test_tool'),
      };

      vi.mocked(executeHooks).mockResolvedValue({
        decision: 'block',
        reason: 'Output validation failed',
      });

      const wrappedTool = wrapToolWithHooks(tool, hooks, defaultHookContext);

      // Tool executes but hook blocks after
      await expect(wrappedTool.toolFn({ input: 'test' })).rejects.toThrow(HookBlockedError);
      await expect(wrappedTool.toolFn({ input: 'test' })).rejects.toThrow(
        'Hook blocked execution of test_tool: Output validation failed'
      );
      // Original tool should have executed
      expect(originalFn).toHaveBeenCalled();
    });

    it('should pass tool result to PostToolUse hook context', async () => {
      const tool = createMockTool('test_tool', async () => 'specific tool output');
      const hooks: AgentHooks = {
        PostToolUse: createMockHookMatcher('test_tool'),
      };

      vi.mocked(executeHooks).mockResolvedValue({ decision: 'allow' });

      const wrappedTool = wrapToolWithHooks(tool, hooks, defaultHookContext);
      await wrappedTool.toolFn({ input: 'test' });

      expect(buildHookContext).toHaveBeenCalledWith(
        expect.objectContaining({
          toolResult: 'specific tool output',
        })
      );
    });
  });

  describe('PostToolUseFailure hook scenarios', () => {
    it('should execute PostToolUseFailure hook when tool throws an error', async () => {
      const toolError = new Error('Tool execution failed');
      const originalFn = vi.fn().mockRejectedValue(toolError);
      const tool = createMockTool('test_tool', originalFn);
      const hooks: AgentHooks = {
        PostToolUseFailure: createMockHookMatcher('test_tool'),
      };

      vi.mocked(executeHooks).mockResolvedValue({ decision: 'allow' });

      const wrappedTool = wrapToolWithHooks(tool, hooks, defaultHookContext);

      await expect(wrappedTool.toolFn({ input: 'test' })).rejects.toThrow('Tool execution failed');

      expect(executeHooks).toHaveBeenCalledTimes(1);
      expect(buildHookContext).toHaveBeenCalledWith(
        expect.objectContaining({
          hookEventName: 'PostToolUseFailure',
          toolName: 'test_tool',
          toolInput: { input: 'test' },
          error: 'Tool execution failed',
        })
      );
    });

    it('should re-throw original error after PostToolUseFailure hook executes', async () => {
      const toolError = new Error('Original error message');
      const originalFn = vi.fn().mockRejectedValue(toolError);
      const tool = createMockTool('test_tool', originalFn);
      const hooks: AgentHooks = {
        PostToolUseFailure: createMockHookMatcher('test_tool'),
      };

      vi.mocked(executeHooks).mockResolvedValue({ decision: 'allow' });

      const wrappedTool = wrapToolWithHooks(tool, hooks, defaultHookContext);

      await expect(wrappedTool.toolFn({ input: 'test' })).rejects.toThrow(toolError);
      // Ensure it's the exact same error object
      try {
        await wrappedTool.toolFn({ input: 'test' });
      } catch (e) {
        expect(e).toBe(toolError);
      }
    });

    it('should not execute PostToolUseFailure hook when tool succeeds', async () => {
      const originalFn = vi.fn().mockResolvedValue('success');
      const tool = createMockTool('test_tool', originalFn);
      const hooks: AgentHooks = {
        PostToolUseFailure: createMockHookMatcher('test_tool'),
      };

      vi.mocked(executeHooks).mockResolvedValue({ decision: 'allow' });

      const wrappedTool = wrapToolWithHooks(tool, hooks, defaultHookContext);
      await wrappedTool.toolFn({ input: 'test' });

      // executeHooks should not be called since tool succeeded
      expect(executeHooks).not.toHaveBeenCalled();
    });
  });

  describe('combined hook scenarios', () => {
    it('should execute PreToolUse and PostToolUse hooks in sequence on success', async () => {
      const originalFn = vi.fn().mockResolvedValue('tool result');
      const tool = createMockTool('test_tool', originalFn);
      const hooks: AgentHooks = {
        PreToolUse: createMockHookMatcher('test_tool'),
        PostToolUse: createMockHookMatcher('test_tool'),
      };

      vi.mocked(executeHooks).mockResolvedValue({ decision: 'allow' });

      const wrappedTool = wrapToolWithHooks(tool, hooks, defaultHookContext);
      await wrappedTool.toolFn({ input: 'test' });

      expect(executeHooks).toHaveBeenCalledTimes(2);

      // Verify order of calls
      const calls = vi.mocked(buildHookContext).mock.calls;
      expect(calls[0][0].hookEventName).toBe('PreToolUse');
      expect(calls[1][0].hookEventName).toBe('PostToolUse');
    });

    it('should execute PreToolUse and PostToolUseFailure hooks when tool fails', async () => {
      const toolError = new Error('Tool failed');
      const originalFn = vi.fn().mockRejectedValue(toolError);
      const tool = createMockTool('test_tool', originalFn);
      const hooks: AgentHooks = {
        PreToolUse: createMockHookMatcher('test_tool'),
        PostToolUseFailure: createMockHookMatcher('test_tool'),
      };

      vi.mocked(executeHooks).mockResolvedValue({ decision: 'allow' });

      const wrappedTool = wrapToolWithHooks(tool, hooks, defaultHookContext);

      await expect(wrappedTool.toolFn({ input: 'test' })).rejects.toThrow('Tool failed');

      expect(executeHooks).toHaveBeenCalledTimes(2);

      const calls = vi.mocked(buildHookContext).mock.calls;
      expect(calls[0][0].hookEventName).toBe('PreToolUse');
      expect(calls[1][0].hookEventName).toBe('PostToolUseFailure');
    });

    it('should not execute PostToolUse or PostToolUseFailure when PreToolUse denies', async () => {
      const originalFn = vi.fn().mockResolvedValue('tool result');
      const tool = createMockTool('test_tool', originalFn);
      const hooks: AgentHooks = {
        PreToolUse: createMockHookMatcher('test_tool'),
        PostToolUse: createMockHookMatcher('test_tool'),
        PostToolUseFailure: createMockHookMatcher('test_tool'),
      };

      vi.mocked(executeHooks).mockResolvedValue({ decision: 'deny', reason: 'Denied' });

      const wrappedTool = wrapToolWithHooks(tool, hooks, defaultHookContext);
      await wrappedTool.toolFn({ input: 'test' });

      // Only PreToolUse should be called
      expect(executeHooks).toHaveBeenCalledTimes(1);
      expect(buildHookContext).toHaveBeenCalledWith(expect.objectContaining({ hookEventName: 'PreToolUse' }));
    });

    it('should pass modified args from PreToolUse to PostToolUse', async () => {
      const originalFn = vi.fn().mockResolvedValue('result');
      const tool = createMockTool('test_tool', originalFn);
      const hooks: AgentHooks = {
        PreToolUse: createMockHookMatcher('test_tool'),
        PostToolUse: createMockHookMatcher('test_tool'),
      };

      // First call (PreToolUse) returns modified input
      // Second call (PostToolUse) returns allow
      vi.mocked(executeHooks)
        .mockResolvedValueOnce({ decision: 'allow', updatedInput: { modified: true } })
        .mockResolvedValueOnce({ decision: 'allow' });

      const wrappedTool = wrapToolWithHooks(tool, hooks, defaultHookContext);
      await wrappedTool.toolFn({ original: true });

      // PostToolUse should receive the modified args
      const postToolUseCall = vi.mocked(buildHookContext).mock.calls[1];
      expect(postToolUseCall[0].toolInput).toEqual({ original: true, modified: true });
    });
  });

  describe('tool schema preservation', () => {
    it('should preserve tool schema in wrapped tool', () => {
      const tool = createMockTool('preserved_tool');
      const hooks: AgentHooks = {
        PreToolUse: createMockHookMatcher('preserved_tool'),
      };

      const wrappedTool = wrapToolWithHooks(tool, hooks, defaultHookContext);

      expect(wrappedTool.toolSchema).toEqual(tool.toolSchema);
      expect(wrappedTool.toolSchema.name).toBe('preserved_tool');
      expect(wrappedTool.toolSchema.description).toBe('Mock preserved_tool tool');
    });

    it('should not modify original tool object', () => {
      const originalFn = vi.fn().mockResolvedValue('original');
      const tool = createMockTool('test_tool', originalFn);
      const hooks: AgentHooks = {
        PreToolUse: createMockHookMatcher('test_tool'),
      };

      const wrappedTool = wrapToolWithHooks(tool, hooks, defaultHookContext);

      // Original tool should be unchanged
      expect(tool.toolFn).toBe(originalFn);
      // Wrapped tool should have different function
      expect(wrappedTool.toolFn).not.toBe(originalFn);
    });
  });

  describe('hook context building', () => {
    it('should pass correct context to buildHookContext', async () => {
      const tool = createMockTool('context_test');
      const hooks: AgentHooks = {
        PreToolUse: createMockHookMatcher('context_test'),
      };
      const customContext: HookWrapperContext = {
        sessionId: 'custom-session-123',
        agentName: 'custom-agent',
        cwd: '/custom/working/dir',
        permission: NOOP_PERM,
      };

      vi.mocked(executeHooks).mockResolvedValue({ decision: 'allow' });

      const wrappedTool = wrapToolWithHooks(tool, hooks, customContext);
      await wrappedTool.toolFn({ param: 'value' });

      expect(buildHookContext).toHaveBeenCalledWith({
        sessionId: 'custom-session-123',
        agentName: 'custom-agent',
        cwd: '/custom/working/dir',
        hookEventName: 'PreToolUse',
        toolName: 'context_test',
        toolInput: { param: 'value' },
      });
      // permission is not a hook-context field; it must NOT leak into buildHookContext.
      expect(buildHookContext).not.toHaveBeenCalledWith(expect.objectContaining({ permission: expect.anything() }));
    });

    it('threads the required permission deps to executeHooks (not undefined)', async () => {
      // The reviewer's mutation reverted this arg to `undefined`, silently disabling
      // the hook-command gate while the suite stayed green. Pin it: executeHooks
      // must receive the context's permission as its third argument.
      const tool = createMockTool('perm_test');
      const hooks: AgentHooks = { PreToolUse: createMockHookMatcher('perm_test') };
      vi.mocked(executeHooks).mockResolvedValue({ decision: 'allow' });

      const wrappedTool = wrapToolWithHooks(tool, hooks, defaultHookContext);
      await wrappedTool.toolFn({ input: 'x' });

      expect(executeHooks).toHaveBeenCalledWith(hooks.PreToolUse, expect.anything(), NOOP_PERM);
    });
  });
});

describe('buildCliToolList', () => {
  // An earlier test calls vi.resetModules(), so the wrapper's lazy store import can resolve
  // to a fresh instance; set the mode on the instance the wrapper actually reads.
  async function setLiveMode(mode: 'plan' | 'normal'): Promise<void> {
    const { useCliStore: liveStore } = await import('../store/index.js');
    liveStore.getState().setInteractionMode(mode);
  }
  afterEach(() => setLiveMode('normal'));

  function makeDeps() {
    const prompt = vi.fn(async () => ({ action: 'allow-once' as const }));
    const wrapDeps = {
      permissionManager: new PermissionManager(new ToolCatalog(), [], []),
      showPermissionPrompt: prompt,
      agentContext: { currentAgent: null },
      configStore: {} as ConfigStore,
      apiClient: {} as ApiClient,
    };
    return { prompt, wrapDeps };
  }

  function makeTools(overrides: Partial<CliToolListInput> = {}): CliToolListInput {
    return {
      agentDelegateTool: createMockTool('agent_delegate'),
      backgroundTools: [createMockTool('check_agent_status')],
      resumeAgentTool: createMockTool('resume_agent'),
      writeTodosTool: createMockTool('write_todos'),
      findDefinitionTool: createMockTool('find_definition'),
      getFileStructureTool: createMockTool('get_file_structure'),
      ...overrides,
    };
  }

  function inOrder(input: CliToolListInput): ICompletionOptionTools[] {
    return [
      ...(input.toolSearchTool ? [input.toolSearchTool] : []),
      input.agentDelegateTool,
      ...input.backgroundTools,
      input.resumeAgentTool,
      input.writeTodosTool,
      ...(input.decisionLogTool ? [input.decisionLogTool] : []),
      ...(input.blockerTools ?? []),
      ...(input.reviewGateTool ? [input.reviewGateTool] : []),
      input.findDefinitionTool,
      input.getFileStructureTool,
      ...(input.workItemTools ?? []),
      ...(input.skillTool ? [input.skillTool] : []),
      ...(input.dynamicAgentTool ? [input.dynamicAgentTool] : []),
      ...(input.coordinateTaskTool ? [input.coordinateTaskTool] : []),
    ];
  }

  it('wraps every tool it returns, in the order the entry point passed them', () => {
    const raw = makeTools({
      toolSearchTool: createMockTool('tool_search'),
      decisionLogTool: createMockTool('log_decision'),
      blockerTools: [createMockTool('track_blocker')],
      reviewGateTool: createMockTool('request_review_gate'),
      workItemTools: [createMockTool('work_item_create')],
      skillTool: createMockTool('skill'),
      dynamicAgentTool: createMockTool('create_dynamic_agent'),
      coordinateTaskTool: createMockTool('coordinate_task'),
    });
    const expected = inOrder(raw);

    const wrapped = buildCliToolList(raw, makeDeps().wrapDeps);

    expect(wrapped.map(t => t.toolSchema.name)).toEqual(expected.map(t => t.toolSchema.name));
    // A wrapped tool's toolFn is a new function; an unwrapped one still is the original.
    wrapped.forEach((tool, i) => expect(tool.toolFn).not.toBe(expected[i].toolFn));
  });

  it('omits every optional group the entry point did not pass', () => {
    const wrapped = buildCliToolList(makeTools(), makeDeps().wrapDeps);

    expect(wrapped.map(t => t.toolSchema.name)).toEqual([
      'agent_delegate',
      'check_agent_status',
      'resume_agent',
      'write_todos',
      'find_definition',
      'get_file_structure',
    ]);
  });

  it('blocks a writing tool in plan mode, proving the whole list is wrapped', async () => {
    await setLiveMode('plan');
    const wrapped = buildCliToolList(makeTools({ skillTool: createMockTool('skill') }), makeDeps().wrapDeps);

    const skill = wrapped.find(t => t.toolSchema.name === 'skill');
    expect(await skill!.toolFn({})).toMatch(/blocked while plan mode is active/);
  });

  it('runs an auto-approved tool in plan mode without prompting', async () => {
    await setLiveMode('plan');
    const { prompt, wrapDeps } = makeDeps();
    const wrapped = buildCliToolList(makeTools(), wrapDeps);

    const delegate = wrapped.find(t => t.toolSchema.name === 'agent_delegate');
    expect(await delegate!.toolFn({})).toBe('tool result');
    expect(prompt).not.toHaveBeenCalled();
  });

  it.each([
    ['the interactive entry point', '../index.tsx'],
    ['the headless entry point', '../commands/headlessCommand.ts'],
    ['the ACP entry point', '../acp/AcpServer.ts'],
  ])('builds its CLI tools through buildCliToolList: %s', async (_label, relPath) => {
    // Every entry point must call the builder rather than assembling a raw CLI tool list,
    // which would skip the permission gate. Behavioral coverage lives above; this pins the
    // call sites, which are the wiring the builder tests cannot reach.
    const source = await fs.readFile(new URL(relPath, import.meta.url), 'utf-8');
    expect(source).toContain('buildCliToolList(');
  });
});

describe('generateCliTools checkpoint wiring', () => {
  afterEach(() => useCliStore.setState({ interactionMode: 'normal' }));

  it('snapshots an approved file write through the checkpoint store', async () => {
    useCliStore.setState({ interactionMode: 'auto-accept' });
    const dir = await fs.mkdtemp(path.join(tmpdir(), 'b4m-gen-'));
    const createCheckpoint = vi.fn().mockResolvedValue(undefined);

    try {
      const { tools } = await generateCliTools(
        'user-1',
        {} as never, // llm: not exercised while tool schemas are built
        'test-model',
        new PermissionManager(new ToolCatalog(), [], []),
        vi.fn(async () => ({ action: 'allow-once' as const })),
        { currentAgent: null },
        {} as ConfigStore,
        {} as ApiClient,
        undefined, // toolFilter
        undefined, // showUserQuestion
        { createCheckpoint } as never, // checkpointStore
        undefined, // sandboxOrchestrator
        [dir]
      );

      const createFile = tools.find(t => t.toolSchema.name === 'create_file');
      expect(createFile).toBeDefined();
      const target = path.join(dir, 'made.txt');
      await createFile!.toolFn({ path: target, content: 'hello' });

      expect(createCheckpoint).toHaveBeenCalledWith('create_file', [target], 'before-create_file-made.txt');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('generateCliTools decide availability', () => {
  const modelProbeClient = (models: unknown[]) => ({ get: vi.fn(async () => ({ models })) }) as unknown as ApiClient;

  const build = (apiClient: ApiClient, toolFilter?: ToolFilter) =>
    generateCliTools(
      'user-1',
      {} as never, // llm: not exercised while tool schemas are built
      'test-model',
      new PermissionManager(new ToolCatalog(), [], []),
      vi.fn(async () => ({ action: 'allow-once' as const })),
      { currentAgent: null },
      {} as ConfigStore,
      apiClient,
      toolFilter,
      undefined // showUserQuestion
    );

  it.each([
    { deniedTools: ['decide'] },
    { allowedTools: ['file_read'] },
    { allowedTools: ['decide'], deniedTools: ['decide'] },
  ])('skips the decision-model lookup when the filter excludes decide: %j', async toolFilter => {
    const apiClient = modelProbeClient([{ id: 'gpt-6-luna' }]);
    const { tools } = await build(apiClient, toolFilter);

    const requested = vi.mocked(apiClient.get).mock.calls.map(([url]) => url);
    expect(requested).not.toContain('/api/v1/decision-models');
    expect(tools.map(tool => tool.toolSchema.name)).not.toContain('decide');
  });

  it('offers decide only when the deployment reports a callable decision model', async () => {
    // The probe caches a yes for the process, so the empty-list case has to run first.
    const none = await build(modelProbeClient([]));
    expect(none.tools.map(t => t.toolSchema.name)).not.toContain('decide');

    const some = await build(modelProbeClient([{ id: 'gpt-6-luna' }]));
    expect(some.tools.map(t => t.toolSchema.name)).toContain('decide');
  });
});

describe('generateCliTools Slack availability', () => {
  const SLACK_TOOLS = ['search_messages', 'read_message', 'read_thread', 'find_user'];
  const clientWith = (status: string) =>
    ({
      get: vi.fn(async (url: string) =>
        url === '/api/slack/connection-status' ? { status, workspaceName: null, toolCount: 4 } : { models: [] }
      ),
    }) as unknown as ApiClient;
  const offered = async (apiClient: ApiClient, toolFilter?: ToolFilter) => {
    const { tools } = await generateCliTools(
      'user-1',
      {} as never, // llm: not exercised while tool schemas are built
      'test-model',
      new PermissionManager(new ToolCatalog(), [], []),
      vi.fn(async () => ({ action: 'allow-once' as const })),
      { currentAgent: null },
      {} as ConfigStore,
      apiClient,
      toolFilter
    );
    return tools.map(tool => tool.toolSchema.name).filter(name => SLACK_TOOLS.includes(name));
  };

  it('offers the four tools when Slack is connected', async () => {
    expect((await offered(clientWith('connected'))).sort()).toEqual([...SLACK_TOOLS].sort());
  });

  it.each(['not_connected', 'needs_reconnect'])('hides them for a %s link', async status => {
    expect(await offered(clientWith(status))).toEqual([]);
  });

  it('respects the tool filter, and does not ask when it leaves no Slack tool', async () => {
    expect(await offered(clientWith('connected'), { deniedTools: ['read_thread'] })).not.toContain('read_thread');

    const denied = clientWith('connected');
    expect(await offered(denied, { deniedTools: SLACK_TOOLS })).toEqual([]);
    expect(denied.get).not.toHaveBeenCalledWith('/api/slack/connection-status', expect.anything());
  });
});

describe('generateCliTools while signed out', () => {
  const SERVER_TOOLS = ['weather_info', 'web_search', 'web_fetch', 'decide'];
  const client = (signedOut: boolean) =>
    ({ signedOut, get: vi.fn(async () => ({ models: [{ id: 'gpt-6-luna' }] })) }) as unknown as ApiClient;
  const build = (apiClient: ApiClient) =>
    generateCliTools(
      'user-1',
      {} as never,
      'test-model',
      new PermissionManager(new ToolCatalog(), [], []),
      vi.fn(async () => ({ action: 'allow-once' as const })),
      { currentAgent: null },
      {} as ConfigStore,
      apiClient
    );

  it('offers no tool that runs on the server and asks the server nothing', async () => {
    const apiClient = client(true);
    const names = (await build(apiClient)).tools.map(tool => tool.toolSchema.name);

    expect(apiClient.get).not.toHaveBeenCalled();
    for (const name of SERVER_TOOLS) expect(names).not.toContain(name);
    expect(names).toEqual(expect.arrayContaining(['file_read', 'bash_execute', 'math_evaluate']));
  });

  it('still offers the server tools when signed in', async () => {
    const names = (await build(client(false))).tools.map(tool => tool.toolSchema.name);
    expect(names).toEqual(expect.arrayContaining(['weather_info', 'web_search', 'web_fetch']));
  });
});
