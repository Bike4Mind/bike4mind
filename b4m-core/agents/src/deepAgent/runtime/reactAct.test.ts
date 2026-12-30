import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Logger } from '@bike4mind/observability';
import type { AgentResult } from '../../types';
import type { Charter, DriveVector } from '../schemas';
import {
  agentResultToActResult,
  applyAgentToolPolicy,
  createReActRunAct,
  type LinkedAgentContext,
  type ToolMaterializer,
} from './reactAct';
import type { ActContext } from './types';
import {
  resolveToolbeltProfile,
  registerToolbelts,
  registerToolbeltAdditions,
  DEFAULT_TOOLBELT_ROLE,
  TOOLBELT_PROFILES,
} from './toolbelts';

// Hoisted so the vi.mock factories (hoisted above imports) can reference them.
const {
  mockReplSessionCtor,
  mockMakeCodeExecuteTool,
  mockAgentRun,
  mockAgentCtor,
  mockSessionDispose,
  mockRecordReplSandboxUnavailable,
} = vi.hoisted(() => ({
  mockAgentCtor: vi.fn(),
  // Captures the options the wake path asks for. Which executor it picks is the
  // security posture of the whole deep-agent runtime, so it has to be observable.
  mockReplSessionCtor: vi.fn(),
  mockMakeCodeExecuteTool: vi.fn(() => ({ toolSchema: { name: 'code_execute' } })),
  mockAgentRun: vi.fn(),
  mockSessionDispose: vi.fn(),
  mockRecordReplSandboxUnavailable: vi.fn(),
}));

// Spread the real modules rather than replacing them: these files export more
// than the one symbol each (registry helpers, BudgetExceededError, ...) and a
// bare factory would break any of them reached transitively.
vi.mock('../../rlm/ReplSession', async importOriginal => ({
  ...(await importOriginal<typeof import('../../rlm/ReplSession')>()),
  ReplSession: class {
    constructor(opts: unknown) {
      mockReplSessionCtor(opts);
    }
    setTools = vi.fn();
    dispose = mockSessionDispose;
  },
}));
vi.mock('../../rlm/codeExecuteTool', async importOriginal => ({
  ...(await importOriginal<typeof import('../../rlm/codeExecuteTool')>()),
  makeCodeExecuteTool: mockMakeCodeExecuteTool,
}));
vi.mock('../../rlm/replSandboxMetrics', async importOriginal => ({
  ...(await importOriginal<typeof import('../../rlm/replSandboxMetrics')>()),
  recordReplSandboxUnavailable: mockRecordReplSandboxUnavailable,
}));
vi.mock('../../ReActAgent', async importOriginal => ({
  ...(await importOriginal<typeof import('../../ReActAgent')>()),
  ReActAgent: class {
    constructor(context: unknown) {
      mockAgentCtor(context);
    }
    on = vi.fn();
    run = mockAgentRun;
  },
}));

function agentResult(overrides: Partial<AgentResult> = {}): AgentResult {
  return {
    finalAnswer: 'done',
    steps: [],
    completionInfo: {
      totalTokens: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      iterations: 1,
      toolCalls: 0,
      reachedMaxIterations: false,
    },
    ...overrides,
  };
}

describe('agentResultToActResult', () => {
  it('maps action steps to actionsTaken with tool name + input', () => {
    const result = agentResult({
      steps: [
        {
          type: 'action',
          content: 'calling bash_execute',
          metadata: { toolName: 'bash_execute', toolInput: { cmd: 'ls' }, timestamp: 1 },
        },
      ],
    });
    const act = agentResultToActResult(result);
    expect(act.actionsTaken).toEqual([{ tool: 'bash_execute', input: { cmd: 'ls' }, succeeded: true }]);
  });

  it('maps observation steps and appends the final answer as an observation', () => {
    const result = agentResult({
      finalAnswer: 'reproduced the figure',
      steps: [{ type: 'observation', content: 'exit 0', metadata: { timestamp: 1 } }],
    });
    const act = agentResultToActResult(result);
    expect(act.observations).toEqual([
      { kind: 'tool_result', summary: 'exit 0' },
      { kind: 'final_answer', summary: 'reproduced the figure' },
    ]);
  });

  it('carries token spend from completionInfo', () => {
    const act = agentResultToActResult(
      agentResult({ completionInfo: { ...agentResult().completionInfo, totalTokens: 4096 } })
    );
    expect(act.tokensSpent).toBe(4096);
  });

  it('falls back to "unknown" when an action step lacks a tool name', () => {
    const result = agentResult({ steps: [{ type: 'action', content: '?', metadata: { timestamp: 1 } }] });
    expect(agentResultToActResult(result).actionsTaken[0].tool).toBe('unknown');
  });

  it('omits the final-answer observation when there is no final answer', () => {
    const act = agentResultToActResult(agentResult({ finalAnswer: '' }));
    expect(act.observations).toEqual([]);
  });
});

describe('resolveToolbeltProfile', () => {
  it('returns the paper-repro profile for that role', () => {
    const profile = resolveToolbeltProfile('paper-repro');
    expect(profile.role).toBe('paper-repro');
    expect(profile.maxIterations).toBeGreaterThan(0);
    expect(profile.enabledToolNames.length).toBeGreaterThan(0);
  });

  it('falls back to the default profile for an unknown role', () => {
    const profile = resolveToolbeltProfile('astronaut-poet');
    expect(profile.role).toBe(DEFAULT_TOOLBELT_ROLE);
    // Default is a capable general web toolbelt (web-safe tools only).
    expect(profile.enabledToolNames).toContain('web_search');
    expect(profile.enabledToolNames).not.toContain('bash_execute');
  });

  it.each([0, -1])('rejects a nonpositive contributed token ceiling: %s', maxTotalTokens => {
    const role = `invalid-token-budget-${maxTotalTokens}`;
    expect(registerToolbelts([{ ...TOOLBELT_PROFILES[DEFAULT_TOOLBELT_ROLE], role, maxTotalTokens }])).toEqual({
      taken: [],
      invalid: 1,
    });
    expect(resolveToolbeltProfile(role).role).toBe(DEFAULT_TOOLBELT_ROLE);
  });

  it('keeps a snapshot of contributed toolbelt settings and tool names', () => {
    const original = {
      ...TOOLBELT_PROFILES[DEFAULT_TOOLBELT_ROLE],
      role: 'snapshot-role',
      enabledToolNames: ['web_search'],
      maxIterations: 4,
    };
    registerToolbelts([original]);
    original.role = 'changed-role';
    original.enabledToolNames.push('bash_execute');
    original.maxIterations = 999;

    expect(resolveToolbeltProfile('snapshot-role')).toMatchObject({
      role: 'snapshot-role',
      enabledToolNames: ['web_search'],
      maxIterations: 4,
    });
    expect(resolveToolbeltProfile('changed-role').role).toBe(DEFAULT_TOOLBELT_ROLE);
  });

  it('recognizes identical toolbelts independently of property order or unrelated metadata', () => {
    const original = { ...TOOLBELT_PROFILES[DEFAULT_TOOLBELT_ROLE], role: 'ordered-registration' };
    registerToolbelts([original]);
    const reversed = Object.fromEntries(Object.entries(original).reverse()) as unknown as typeof original;
    const cyclicMetadata: Record<string, unknown> = { bigint: 1n };
    cyclicMetadata.self = cyclicMetadata;

    expect(registerToolbelts([{ ...reversed, ...{ metadata: cyclicMetadata } }])).toEqual({ taken: [], invalid: 0 });
  });

  it('resolves a contributed role and drops one whose role is taken', () => {
    const contributed = { ...TOOLBELT_PROFILES[DEFAULT_TOOLBELT_ROLE], role: 'contributed-role', maxIterations: 4 };
    const clash = { ...TOOLBELT_PROFILES['paper-repro'], maxIterations: 1 };

    expect(registerToolbelts([contributed, clash, { ...contributed, maxIterations: 9 }])).toEqual({
      taken: ['paper-repro', 'contributed-role'],
      invalid: 0,
    });
    // A re-evaluated host module registers an equal copy again; that is not a collision.
    expect(registerToolbelts([{ ...contributed }])).toEqual({ taken: [], invalid: 0 });
    expect(
      registerToolbelts([
        { ...contributed, role: '' },
        { ...contributed, role: 'no-ceiling', maxIterations: undefined as never },
        { ...contributed, role: 'zero-ceiling', maxIterations: 0 },
        { ...contributed, role: 'bad-tool-name', enabledToolNames: [42] as never },
        { ...contributed, role: 'no-token-cap', maxTotalTokens: Infinity },
        { ...contributed, role: 'no-temperature', temperature: Number.NaN },
        { ...contributed, role: 'string-code-execute', codeExecute: 'false' as unknown as boolean },
        'not-a-profile' as never,
      ])
    ).toEqual({ taken: [], invalid: 8 });
    expect(resolveToolbeltProfile('string-code-execute').role).toBe(DEFAULT_TOOLBELT_ROLE);
    expect(resolveToolbeltProfile('contributed-role').maxIterations).toBe(4);
    expect(resolveToolbeltProfile('paper-repro')).toBe(TOOLBELT_PROFILES['paper-repro']);
    expect(resolveToolbeltProfile('paper-repro').enabledToolNames).toContain('wolfram_alpha');
  });
});

// --- createReActRunAct: the wake path's sandbox wiring -----------------------
// The `rlm-answer` route has the same pair of tests. Mirrored here because the
// invariant is one identifier wide: flipping 'isolated' to 'in-process-unsafe'
// compiles fine and would put LLM-authored code in the wake runtime's own realm,
// next to the platform credentials this process holds.

const NEUTRAL: DriveVector = {
  curiosity: 0.5,
  progress: 0.5,
  social: 0.5,
  novelty: 0.5,
  caution: 0.5,
  aesthetic: 0.5,
};
const ISO = '2026-06-08T12:00:00.000Z';

function makeCharter(): Charter {
  return {
    identity: {
      agentId: 'agent-1',
      ownerUserId: 'owner-1',
      name: 'Reproducer',
      role: 'paper-repro',
      instantiatedAt: ISO,
      schemaVersion: 1,
    },
    goal: { description: 'Reproduce the target paper', successCriteria: [], deadlineKind: 'none' },
    drives: { ...NEUTRAL },
    subgoals: [],
    semanticMemory: [],
    currentTier: 'engineering-proxy',
    openQuestions: [],
    blockers: [],
    sizeBudgetBytes: 8192,
    version: 1,
    updatedAt: ISO,
  };
}

function makeLogger() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
}

function actContext(): ActContext {
  return {
    charter: makeCharter(),
    policy: { actionKind: 'ideate', rationale: 'novelty low' },
    drives: { ...NEUTRAL },
  } as ActContext;
}

describe('createReActRunAct sandbox wiring', () => {
  let logger: ReturnType<typeof makeLogger>;

  beforeEach(() => {
    vi.clearAllMocks();
    logger = makeLogger();
    mockMakeCodeExecuteTool.mockReturnValue({ toolSchema: { name: 'code_execute' } });
    mockAgentRun.mockResolvedValue({
      finalAnswer: 'done',
      steps: [],
      completionInfo: {
        totalTokens: 0,
        totalInputTokens: 0,
        totalOutputTokens: 0,
        iterations: 1,
        toolCalls: 0,
        reachedMaxIterations: false,
      },
    });
  });

  function runAct() {
    return createReActRunAct({
      llm: {} as never,
      model: 'global.anthropic.claude-sonnet-4-6',
      logger: logger as unknown as Logger,
      buildTools: async () => [],
    })(actContext());
  }

  it('hands the charter goal to the tool materializer as trusted URL text', async () => {
    const buildTools = vi.fn(async () => []);
    await createReActRunAct({
      llm: {} as never,
      model: 'global.anthropic.claude-sonnet-4-6',
      logger: logger as unknown as Logger,
      buildTools,
    })(actContext());

    expect(buildTools).toHaveBeenCalledWith(
      expect.any(Array),
      actContext().charter.identity.ownerUserId,
      [actContext().charter.goal.description],
      undefined,
      undefined
    );
  });

  it('tells the tool materializer that an API key created the mission', async () => {
    const ctx = actContext();
    ctx.charter.apiKeyModelAdmission = { adminRoleWithheld: true };
    const buildTools = vi.fn<ToolMaterializer>(async () => []);
    await createReActRunAct({
      llm: {} as never,
      model: 'global.anthropic.claude-sonnet-4-6',
      logger: logger as unknown as Logger,
      buildTools,
    })(ctx);

    expect(buildTools.mock.calls[0][3]).toEqual({ adminRoleWithheld: true });
  });

  it.each(['org-1', null])('hands the tool materializer the stored payer %s', async payer => {
    const ctx = actContext();
    ctx.charter.billingOrganizationId = payer;
    const buildTools = vi.fn<ToolMaterializer>(async () => []);
    await createReActRunAct({
      llm: {} as never,
      model: 'global.anthropic.claude-sonnet-4-6',
      logger: logger as unknown as Logger,
      buildTools,
    })(ctx);

    expect(buildTools.mock.calls[0][4]).toBe(payer);
  });

  it('materializes the names an addition appended to the role', async () => {
    registerToolbelts([{ ...TOOLBELT_PROFILES[DEFAULT_TOOLBELT_ROLE], role: 'additions-role' }]);
    registerToolbeltAdditions([{ role: 'additions-role', toolNames: ['extra_tool'] }]);
    const ctx = actContext();
    ctx.charter.identity.role = 'additions-role';
    const buildTools = vi.fn(async () => []);
    await createReActRunAct({
      llm: {} as never,
      model: 'global.anthropic.claude-sonnet-4-6',
      logger: logger as unknown as Logger,
      buildTools,
    })(ctx);

    expect(buildTools).toHaveBeenCalledWith(
      [...TOOLBELT_PROFILES[DEFAULT_TOOLBELT_ROLE].enabledToolNames, 'extra_tool'],
      ctx.charter.identity.ownerUserId,
      expect.any(Array),
      undefined,
      undefined
    );
  });

  it('applies the linked agent policy and the orphaned-link fail-closed to an added name', async () => {
    registerToolbelts([{ ...TOOLBELT_PROFILES[DEFAULT_TOOLBELT_ROLE], role: 'additions-policy-role' }]);
    registerToolbeltAdditions([{ role: 'additions-policy-role', toolNames: ['extra_tool'] }]);
    const toolNamesFor = async (linked: LinkedAgentContext | null) => {
      const ctx = actContext();
      ctx.charter.identity.role = 'additions-policy-role';
      ctx.charter.identity.linkedAgentId = 'linked-agent';
      const buildTools = vi.fn(async (_names: string[]) => []);
      await createReActRunAct({
        llm: {} as never,
        model: 'global.anthropic.claude-sonnet-4-6',
        logger: logger as unknown as Logger,
        buildTools,
        loadLinkedAgent: async () => linked,
      })(ctx);
      return buildTools.mock.calls[0][0];
    };

    expect(await toolNamesFor({ deniedTools: ['web_search'] })).toContain('extra_tool');
    expect(await toolNamesFor({ deniedTools: ['extra_tool'] })).not.toContain('extra_tool');
    expect(await toolNamesFor({ allowedTools: ['web_search'] })).toEqual(['web_search']);
    expect(await toolNamesFor(null)).toEqual([]);
  });

  it('runs guest code in an isolated-vm isolate, never a shared-realm backend', async () => {
    await runAct();

    expect(mockReplSessionCtor).toHaveBeenCalledTimes(1);
    // The literal 25_000 rather than an import of WAKE_PER_CALL_REPL_TIMEOUT_MS:
    // importing the constant would assert it equals itself and move with any
    // edit. A wake step has to stay under the 55s request cap to be observable
    // at all, so the number is the invariant and belongs written out here.
    expect(mockReplSessionCtor.mock.calls[0][0]).toMatchObject({
      executor: 'isolated',
      perCallTimeoutMs: 25_000,
    });
    expect(mockMakeCodeExecuteTool).toHaveBeenCalledTimes(1);
  });

  it('drops code_execute but still completes the wake when the sandbox cannot be constructed', async () => {
    // A missing native addon is the realistic cause. Dropping the tool costs the
    // agent a capability; running it unsandboxed would cost the platform its
    // secrets - so this must fail closed, not fall back to another backend.
    mockReplSessionCtor.mockImplementationOnce(() => {
      throw new Error('No native build was found for isolated-vm');
    });

    const result = await runAct();

    expect(result.observations).toEqual([{ kind: 'final_answer', summary: 'done' }]);
    expect(mockMakeCodeExecuteTool).not.toHaveBeenCalled();
    expect(mockReplSessionCtor).toHaveBeenCalledTimes(1);
    const starting = logger.info.mock.calls.find(c => String(c[0]).includes('starting'));
    expect(starting?.[1]).toMatchObject({ codeExecute: false, tools: [] });
    // The wake still answers, so the run itself reports nothing amiss. The
    // metric is what makes a build-wide loss of the sandbox alarmable.
    expect(mockRecordReplSandboxUnavailable).toHaveBeenCalledWith('wake', logger);
  });

  it('emits nothing when the sandbox builds, so the alarm tracks the degrade and not traffic', async () => {
    await runAct();

    expect(mockRecordReplSandboxUnavailable).not.toHaveBeenCalled();
  });

  // An isolate is an OS-level resource (its own V8 heap, plus host-side
  // Reference handles that the guest isolate's own disposal does not reclaim).
  // The wake runtime is long-lived, so a leak here accumulates per wake rather
  // than being cleaned up by process exit.
  it("runs the act at the owner's thinking visibility", async () => {
    const resolveThinkingVisibility = vi.fn(async () => 'none' as const);
    await createReActRunAct({
      llm: {} as never,
      model: 'global.anthropic.claude-sonnet-4-6',
      logger: logger as unknown as Logger,
      buildTools: async () => [],
      resolveThinkingVisibility,
    })(actContext());

    expect(resolveThinkingVisibility).toHaveBeenCalledWith(actContext().charter.identity.ownerUserId);
    expect(mockAgentCtor).toHaveBeenCalledWith(expect.objectContaining({ thinkingVisibility: 'none' }));
  });

  it('disposes the isolate when the wake completes', async () => {
    await runAct();

    expect(mockSessionDispose).toHaveBeenCalledTimes(1);
  });

  it('disposes the isolate even when the agent run throws', async () => {
    mockAgentRun.mockRejectedValueOnce(new Error('llm exploded mid-trajectory'));

    await expect(runAct()).rejects.toThrow('llm exploded mid-trajectory');

    // The failure path is the one that matters: a wake that throws is exactly
    // when nobody is around to clean up after it.
    expect(mockSessionDispose).toHaveBeenCalledTimes(1);
  });

  it('does not attempt disposal when the sandbox was never constructed', async () => {
    mockReplSessionCtor.mockImplementationOnce(() => {
      throw new Error('No native build was found for isolated-vm');
    });

    await runAct();

    expect(mockSessionDispose).not.toHaveBeenCalled();
  });
});

describe('applyAgentToolPolicy - data lake pairing', () => {
  const SAVE = 'save_content_to_data_lake';

  it('pairs only list with save: a mission act has no approval gate for create', () => {
    const expected = ['web_search', SAVE, 'list_my_data_lakes'];
    expect(applyAgentToolPolicy(['web_search', SAVE])).toEqual(expected);
    expect(applyAgentToolPolicy(['web_search', SAVE], { deniedTools: ['bash_execute'] })).toEqual(expected);
  });

  it('keeps create when the profile names it itself', () => {
    expect(applyAgentToolPolicy([SAVE, 'create_data_lake'])).toEqual([SAVE, 'create_data_lake', 'list_my_data_lakes']);
  });

  it('never pairs a companion past the linked agent whitelist', () => {
    expect(applyAgentToolPolicy(['web_search', SAVE], { allowedTools: ['web_search', SAVE] })).toEqual([
      'web_search',
      SAVE,
    ]);
    expect(applyAgentToolPolicy([SAVE], { allowedTools: [SAVE, 'list_my_data_lakes', 'create_data_lake'] })).toEqual([
      SAVE,
      'list_my_data_lakes',
    ]);
  });

  it('keeps a denied companion denied and pairs nothing when save is denied or not allowed', () => {
    expect(applyAgentToolPolicy([SAVE], { deniedTools: ['list_my_data_lakes'] })).toEqual([SAVE]);
    expect(applyAgentToolPolicy(['web_search', SAVE], { deniedTools: [SAVE] })).toEqual(['web_search']);
    expect(applyAgentToolPolicy(['web_search', SAVE], { allowedTools: ['web_search'] })).toEqual(['web_search']);
  });

  it('leaves a profile without save unchanged', () => {
    expect(applyAgentToolPolicy(['web_search', 'web_fetch'], {})).toEqual(['web_search', 'web_fetch']);
  });
});
