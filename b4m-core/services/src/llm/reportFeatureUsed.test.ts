import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ createDataLake: vi.fn(), search: vi.fn() }));
vi.mock('../dataLakeService/createDataLake', () => ({ createDataLake: m.createDataLake }));
vi.mock('./tools/implementation/webfetch/firecrawlApp', () => ({ createFirecrawlApp: () => null }));
vi.mock('./tools/implementation/webfetch/plainFetch', () => ({
  plainFetchScrape: async () => ({ markdown: 'page text' }),
  isPdfUrl: () => false,
}));
vi.mock('./tools/implementation/websearch', async importOriginal => ({
  ...(await importOriginal<typeof import('./tools/implementation/websearch')>()),
  resolveWebSearchProviders: async () => [{ name: 'searxng', search: m.search }],
}));

import type { ChatCompletionContext } from './ChatCompletionFeatures';
import { SkillsFeature } from './features/SkillsFeature';
import { reportFeatureUsed } from './reportFeatureUsed';
import type { ToolContext } from './tools/base/types';
import { createDataLakeTool } from './tools/implementation/dataLakeContent/createDataLake';
import { performDeepResearch } from './tools/implementation/deepResearch';
import { skillTool } from './tools/implementation/skill';

const onFeatureUsed = vi.fn();
const logger = { log: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
const skill = { id: 's1', name: 'summarize', description: 'd', body: 'Summarize: $ARGUMENTS', userId: 'u1' };
const flush = () => new Promise(resolve => setImmediate(resolve));

beforeEach(() => {
  vi.clearAllMocks();
  onFeatureUsed.mockReset();
});

describe('reportFeatureUsed', () => {
  it.each([
    [
      'throws',
      () => {
        throw new Error('host down');
      },
    ],
    ['rejects', () => Promise.reject(new Error('host down'))],
  ])('logs and swallows a callback that %s', async (_name, callback) => {
    expect(() => reportFeatureUsed({ onFeatureUsed: callback, logger }, 'skill_used')).not.toThrow();
    await flush();
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it('does nothing without a callback', () => {
    expect(() => reportFeatureUsed({ logger }, 'skill_used')).not.toThrow();
  });
});

describe('skill_used', () => {
  const expand = async (message: string, found: unknown[]) => {
    const feature = new SkillsFeature({
      user: { id: 'u1' },
      logger,
      onFeatureUsed,
      db: {
        skills: {
          findAccessibleByNamesForUser: vi.fn().mockResolvedValue(found),
          listAccessibleInvocableForUser: vi.fn().mockResolvedValue([skill]),
        },
      },
    } as unknown as ChatCompletionContext);
    const quest = { id: 'q1' } as never;
    await feature.beforeDataGathering({
      quest,
      message,
      session: { id: 's1' } as never,
      startParams: undefined,
      llm: undefined,
      model: 'm',
      historyCount: 0,
      fabFileIds: [],
      questId: 'q1',
    });
    await feature.getContextMessages(quest, undefined, '', undefined as never);
  };
  const callTool = (found: unknown) =>
    skillTool
      .implementation(
        {
          userId: 'u1',
          logger,
          onFeatureUsed,
          db: {
            skills: {
              findAccessibleByNameForUser: vi.fn().mockResolvedValue(found),
              listAccessibleInvocableForUser: vi.fn().mockResolvedValue([]),
            },
          },
        } as unknown as ToolContext,
        {}
      )
      .toolFn({ name: 'summarize' });

  it('reports once for a message that expands skills', async () => {
    await expand('/summarize one /summarize two', [skill]);
    expect(onFeatureUsed.mock.calls).toEqual([['skill_used']]);
  });

  it('reports nothing for an unknown skill or a listed catalog', async () => {
    await expand('/summarize one', []);
    await expand('hello', []);
    expect(onFeatureUsed).not.toHaveBeenCalled();
  });

  it('reports a tool call that expands an own or a shared skill', async () => {
    await callTool(skill);
    await callTool({ ...skill, userId: 'someone-else' });
    expect(onFeatureUsed.mock.calls).toEqual([['skill_used'], ['skill_used']]);
  });

  it('reports nothing for a tool call that expands no skill', async () => {
    await callTool(null);
    await callTool({ ...skill, disableModelInvocation: true });
    expect(onFeatureUsed).not.toHaveBeenCalled();
  });

  it('still returns the skill when the callback throws', async () => {
    onFeatureUsed.mockImplementation(() => {
      throw new Error('host down');
    });
    expect(await callTool(skill)).toContain('Skill: /summarize');
    await flush();
  });
});

describe('data_lake_created', () => {
  const create = () =>
    createDataLakeTool
      .implementation(
        {
          userId: 'u1',
          user: { id: 'u1' },
          logger,
          onFeatureUsed,
          statusUpdate: vi.fn().mockResolvedValue(undefined),
          db: {
            dataLakes: { create: vi.fn(), countCountedCreatedBy: vi.fn().mockResolvedValue(0) },
            dataLakeAccessGrants: { upsertGrant: vi.fn() },
            organizations: {
              findMembershipOrgIds: vi.fn().mockResolvedValue([]),
              findIdsWithAdminRights: vi.fn().mockResolvedValue([]),
            },
            adminSettings: {
              getSettingsValue: vi.fn(async (key: string) => key !== 'dataLakeRequirePaidPlan'),
              findBySettingNames: vi.fn().mockResolvedValue([]),
              findAll: vi.fn().mockResolvedValue([]),
            },
          },
        } as unknown as ToolContext,
        undefined
      )
      .toolFn({ name: 'Research' });

  it('reports a created lake', async () => {
    m.createDataLake.mockResolvedValue({ id: 'lake1', name: 'Research' });
    await create();
    expect(onFeatureUsed.mock.calls).toEqual([['data_lake_created']]);
  });

  it('reports nothing when the create fails', async () => {
    m.createDataLake.mockRejectedValue(new Error('no'));
    await Promise.resolve(create()).catch(() => undefined);
    expect(m.createDataLake).toHaveBeenCalled();
    expect(onFeatureUsed).not.toHaveBeenCalled();
  });
});

describe('deep_research', () => {
  const research = (onAnalysis: () => void = () => {}, signal?: AbortSignal) =>
    performDeepResearch(
      {
        userId: 'u1',
        user: {},
        logger,
        onFeatureUsed,
        getAbortSignal: () => signal,
        db: { adminSettings: { findBySettingName: vi.fn(async () => null) } },
        llm: {
          complete: async (_model: string, _messages: unknown, _options: unknown, cb: (text: string[]) => unknown) => {
            onAnalysis();
            await cb([
              JSON.stringify({ analysis: { summary: 'done', gaps: [], nextSteps: [], shouldContinue: false } }),
            ]);
          },
        },
        statusUpdate: vi.fn(),
        onFinish: vi.fn(),
      } as unknown as ToolContext,
      { topic: 'marine biology' },
      { maxDepth: 1, duration: 1 }
    );

  it('reports a run that finished with findings', async () => {
    m.search.mockResolvedValue([{ url: 'https://sx.example/1', title: 'T', snippet: 's' }]);
    await research();
    expect(onFeatureUsed.mock.calls).toEqual([['deep_research']]);
  });

  it('reports nothing when every search failed', async () => {
    m.search.mockRejectedValue(new Error('down'));
    await research();
    expect(onFeatureUsed).not.toHaveBeenCalled();
  });

  it('reports nothing for a run stopped after it found something', async () => {
    m.search.mockResolvedValue([{ url: 'https://sx.example/1', title: 'T', snippet: 's' }]);
    const controller = new AbortController();
    const result = await research(() => controller.abort(), controller.signal);
    expect(result.data.findings.length).toBeGreaterThan(0);
    expect(onFeatureUsed).not.toHaveBeenCalled();
  });
});
