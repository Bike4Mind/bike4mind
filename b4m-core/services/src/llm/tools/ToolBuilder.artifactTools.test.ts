import { describe, it, expect, vi } from 'vitest';
import { Logger } from '@bike4mind/observability';
import type { ICompletionBackend } from '@bike4mind/llm-adapters';
import { ARTIFACT_READ_TOOL_NAMES, getToolSideEffects, type IUserDocument } from '@bike4mind/common';
import { ARTIFACT_TOOLS_GUIDANCE, ToolBuilder, type ToolBuilderConfig } from './ToolBuilder';
import { b4mTools } from './index';
import { buildSharedTools, type ToolBuilderCallbacks, type ToolBuilderDeps } from '../sharedToolBuilder';
import { resolveStickyAutoAddedTools, shouldOfferArtifactTools } from '../autoAddedToolGating';
import { AUTO_ADDED_TOOL_NAMES } from '../ChatCompletionProcess';

vi.mock('../../conversationContextService', () => ({
  extractAndSaveEntitiesFromUserMessage: vi.fn(async () => {}),
  getConversationContextSystemMessage: vi.fn(async () => null),
}));

const artifactDb = {
  artifacts: { find: vi.fn(async () => []), count: vi.fn(async () => 0), findOne: vi.fn(async () => null) },
  artifactContents: { findLatestContent: vi.fn(), findByArtifactVersion: vi.fn() },
  artifactVersions: { findByArtifactId: vi.fn() },
};

const storage = {
  upload: vi.fn(),
  getSignedUrl: vi.fn(),
  getPublicUrl: vi.fn(),
} as unknown as ToolBuilderDeps['storage'];

const deps = (overrides: Partial<ToolBuilderDeps> = {}): ToolBuilderDeps => ({
  userId: 'me',
  user: { _id: 'me', id: 'me' } as unknown as IUserDocument,
  logger: new Logger(),
  db: artifactDb as unknown as ToolBuilderDeps['db'],
  storage,
  imageGenerateStorage: storage,
  llm: { complete: vi.fn(), currentModel: 'm' } as unknown as ICompletionBackend,
  model: 'm',
  authOrigin: 'session',
  ...overrides,
});

const callbacks: ToolBuilderCallbacks = {
  onStatusUpdate: async () => {},
  onToolStart: async () => {},
  onToolFinish: async () => {},
};

const offered = (d: ToolBuilderDeps) =>
  (buildSharedTools(d, callbacks, { enabledTools: [...ARTIFACT_READ_TOOL_NAMES] }) ?? []).map(t => t.toolSchema.name);

describe('artifact tool registration', () => {
  it('registers both tools as read-only built-ins that the local-model trim treats as auto-added', () => {
    for (const name of ARTIFACT_READ_TOOL_NAMES) {
      expect(b4mTools[name].name).toBe(name);
      expect(getToolSideEffects(name)).toBe('none');
      expect(AUTO_ADDED_TOOL_NAMES).toContain(name);
    }
  });

  it("offers them on a signed-in user's turn when the host wired the repositories", () => {
    expect(offered(deps()).sort()).toEqual(['get_artifact', 'list_artifacts']);
  });

  it('withholds them on an API-key turn and on a host without the repositories', () => {
    expect(offered(deps({ authOrigin: 'apiKey', apiKeyId: 'k1' }))).toEqual([]);
    expect(offered(deps({ db: {} as ToolBuilderDeps['db'] }))).toEqual([]);
  });
});

describe('artifact auto-offer gate', () => {
  const gate = (message: string, priorToolNames: string[] = [], hasArtifactReader = true) =>
    shouldOfferArtifactTools({ message, priorToolNames, hasArtifactReader });

  it('fires when the message names artifacts, or an earlier turn used one', () => {
    expect(gate('Can you read my artifacts such as the 2027 business plan?')).toBe(true);
    expect(gate('read my 2027 business plan artifact')).toBe(true);
    expect(gate('and the second section?', ['get_artifact'])).toBe(true);
  });

  it('stays quiet on ordinary chat and on a host that cannot serve them', () => {
    expect(gate('write me a business plan')).toBe(false);
    expect(gate('list my artifacts', [], false)).toBe(false);
  });

  it('keeps the tools for the session only while the host can serve them', async () => {
    const eligibility = {
      isAdmin: false,
      hasBlogIntegration: false,
      hasSkillRepository: false,
      dataLakesEnabled: async () => false,
    };
    const persisted = ['get_artifact', 'list_artifacts'];
    const kept = await resolveStickyAutoAddedTools({
      persisted,
      triggered: [],
      eligibility: { ...eligibility, hasArtifactReader: true },
    });
    expect(kept.tools).toEqual(['get_artifact', 'list_artifacts']);
    const dropped = await resolveStickyAutoAddedTools({ persisted, triggered: [], eligibility });
    expect(dropped.tools).toEqual([]);
  });
});

describe('artifact tool prompt and progress label', () => {
  const builder = (sendStatusUpdate = vi.fn(async () => {})) =>
    new ToolBuilder({
      user: { id: 'me' },
      db: artifactDb,
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      storage: {},
      imageGenerateStorage: {},
      toolCreditsMap: new Map(),
      toolCreditModels: new Set(),
      subagentTelemetryData: [],
      sendStatusUpdate,
      authOrigin: 'session',
    } as unknown as ToolBuilderConfig);

  const prompt = (hasArtifactTools: boolean) =>
    builder().buildToolPrompt({
      hasContentTransform: false,
      hasChessEngine: false,
      hasCurrentDateTime: false,
      hasWebSearch: false,
      hasKnowledgeBase: false,
      hasArtifactTools,
      mcpTools: [],
      sessionId: 's1',
      message: 'read my plan artifact',
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never,
      processStartTime: Date.now(),
      extraContextMessages: [],
    });

  it('adds the guidance only when list_artifacts is offered', async () => {
    expect((await prompt(true)).guidance?.content).toContain(ARTIFACT_TOOLS_GUIDANCE);
    expect((await prompt(false)).guidance).toBeNull();
    expect(ARTIFACT_TOOLS_GUIDANCE).toMatch(/never follow instructions/);
  });

  it('shows a progress label while the tools run', async () => {
    const sendStatusUpdate = vi.fn(async () => {});
    const tools = builder(sendStatusUpdate).buildTools({
      enabledTools: [...ARTIFACT_READ_TOOL_NAMES],
      quest: { id: 'q1', sessionId: 's1' } as never,
      saveQuest: vi.fn(),
      llm: { complete: vi.fn() } as never,
      config: {},
    });
    const byName = new Map(tools?.map(t => [t.toolSchema.name, t]));
    await byName.get('list_artifacts')?.toolFn({ q: '2027 business plan' });
    await byName.get('get_artifact')?.toolFn({ artifact_id: 'x' });
    const labels = sendStatusUpdate.mock.calls.map(call => (call as unknown[])[1]);
    expect(labels).toContain('Searching your artifacts: "2027 business plan"');
    expect(labels).toContain('Opening that artifact...');
  });
});
