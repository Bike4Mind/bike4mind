/**
 * The Slack read tools are offered only on a session turn whose host resolved a Slack backend,
 * explicitly: isToolOfferable fails open on a tool availability does not mention.
 */
import { describe, it, expect, vi } from 'vitest';
import { Logger } from '@bike4mind/observability';
import type { ICompletionBackend } from '@bike4mind/llm-adapters';
import { SLACK_ASSISTANT_READ_TOOL_NAMES, type IUserDocument, type SlackAssistantBackend } from '@bike4mind/common';
import { buildSharedTools, type ToolBuilderDeps, type ToolBuilderCallbacks } from './sharedToolBuilder';
import { ServerAgentStore } from './agents/ServerAgentStore';
import { createDelegateToAgentTool } from './tools/implementation/delegateToAgent';

// Captures the subagents' tool pool (parentTools) without a working subagent backend.
vi.mock('./tools/implementation/delegateToAgent', () => ({
  createDelegateToAgentTool: vi.fn(() => ({
    toolFn: async () => 'stub',
    toolSchema: { name: 'delegate_to_agent', description: 'stub', parameters: { type: 'object', properties: {} } },
  })),
}));

vi.mock('@bike4mind/llm-adapters', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/llm-adapters')>()),
  getLlmByModel: vi.fn(() => ({ complete: vi.fn(), currentModel: '' })),
}));

const fakeStorage = {
  upload: vi.fn(),
  getSignedUrl: vi.fn(),
  getPublicUrl: vi.fn(),
} as unknown as ToolBuilderDeps['storage'];

const slackAssistant: SlackAssistantBackend = {
  searchMessages: vi.fn(async () => ({ messages: [], total: 0 })),
  readMessage: vi.fn(async () => null),
  readThread: vi.fn(async () => ({ messages: [], total: 0 })),
  findUser: vi.fn(async () => ({ users: [], total: 0, searchedAllMembers: true })),
};

const baseDeps: ToolBuilderDeps = {
  userId: 'test-user',
  user: { _id: 'test-user', id: 'test-user' } as unknown as IUserDocument,
  logger: new Logger(),
  db: {} as ToolBuilderDeps['db'],
  storage: fakeStorage,
  imageGenerateStorage: fakeStorage,
  llm: { complete: vi.fn(), currentModel: 'test-model' } as unknown as ICompletionBackend,
  model: 'test-model',
  agentStore: new ServerAgentStore({}),
  authOrigin: 'session',
};

const callbacks: ToolBuilderCallbacks = {
  onStatusUpdate: async () => {},
  onToolStart: async () => {},
  onToolFinish: async () => {},
};

function offeredSlackTools(deps: ToolBuilderDeps): string[] {
  const tools = buildSharedTools(deps, callbacks, {
    enabledTools: [...SLACK_ASSISTANT_READ_TOOL_NAMES],
    toolAvailability: {},
  });
  const slackNames = new Set<string>(SLACK_ASSISTANT_READ_TOOL_NAMES);
  return (tools ?? []).map(tool => tool.toolSchema.name).filter(name => slackNames.has(name));
}

describe('buildSharedTools: Slack read tools', () => {
  it('offers all four on a session turn with a Slack backend, and they reach it', async () => {
    expect(offeredSlackTools({ ...baseDeps, slackAssistant }).sort()).toEqual(
      [...SLACK_ASSISTANT_READ_TOOL_NAMES].sort()
    );
    const tools = buildSharedTools({ ...baseDeps, slackAssistant }, callbacks, {
      enabledTools: [...SLACK_ASSISTANT_READ_TOOL_NAMES],
    });
    await tools?.find(tool => tool.toolSchema.name === 'find_user')?.toolFn({ query: 'sam' });
    expect(slackAssistant.findUser).toHaveBeenCalledWith({ query: 'sam', limit: 5 });
  });

  it('offers none without a backend, even when a caller names them', () => {
    expect(offeredSlackTools(baseDeps)).toEqual([]);
  });

  it('offers none on an API-key or internal turn, even with a backend', () => {
    expect(offeredSlackTools({ ...baseDeps, slackAssistant, authOrigin: 'apiKey', apiKeyId: 'key-1' })).toEqual([]);
    expect(offeredSlackTools({ ...baseDeps, slackAssistant, authOrigin: 'internal' })).toEqual([]);
  });

  it('keeps them away from subagents, whose answers are stored as delegate_to_agent output', () => {
    buildSharedTools({ ...baseDeps, slackAssistant, apiKeyTable: {} as ToolBuilderDeps['apiKeyTable'] }, callbacks, {
      enabledTools: ['dice_roll', ...SLACK_ASSISTANT_READ_TOOL_NAMES],
    });
    const parentTools = vi.mocked(createDelegateToAgentTool).mock.calls.at(-1)?.[0]?.parentTools ?? [];
    const names = parentTools.map(tool => tool.toolSchema.name);
    expect(names).toContain('dice_roll');
    for (const name of SLACK_ASSISTANT_READ_TOOL_NAMES) expect(names).not.toContain(name);
  });
});
