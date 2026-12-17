import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Logger } from '@bike4mind/observability';
import { BedrockGuardrailsService, FlaggedContentError, OpenaiModerationsService } from './index';

const mockSend = vi.hoisted(() => vi.fn());
const mockModerationsCreate = vi.hoisted(() => vi.fn());

vi.mock('openai', () => ({
  default: vi.fn(function (this: { moderations: { create: typeof mockModerationsCreate } }) {
    this.moderations = { create: mockModerationsCreate };
  }),
}));

vi.mock('@aws-sdk/client-bedrock-runtime', () => ({
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  BedrockRuntimeClient: vi.fn(function (this: any) {
    this.send = mockSend;
  }),
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ApplyGuardrailCommand: vi.fn(function (this: any, input: unknown) {
    this.input = input;
  }),
}));

vi.mock('@bike4mind/common', () => ({
  bedrockClientConfig: vi.fn().mockReturnValue({}),
}));

const mockLogger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
  log: vi.fn(),
  updateMetadata: vi.fn(),
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe('BedrockGuardrailsService', () => {
  it('does not throw when guardrail does not intervene', async () => {
    mockSend.mockResolvedValue({ action: 'NONE', assessments: [] });

    const svc = new BedrockGuardrailsService('gid', 'DRAFT', mockLogger as any);
    await expect(svc.checkPrompt('hello')).resolves.toBeUndefined();
  });

  it('throws FlaggedContentError with topic name when a topic is blocked', async () => {
    mockSend.mockResolvedValue({
      action: 'GUARDRAIL_INTERVENED',
      assessments: [{ topicPolicy: { topics: [{ name: 'Violence', action: 'BLOCKED' }] } }],
    });

    const svc = new BedrockGuardrailsService('gid', 'DRAFT', mockLogger as any);
    const err = await svc.checkPrompt('hurt someone').catch(e => e);
    expect(err).toBeInstanceOf(FlaggedContentError);
    expect((err as FlaggedContentError).categories).toEqual(['Violence']);
  });

  it('logs a block once at warn with the categories, never at error or with the prompt', async () => {
    mockSend.mockResolvedValue({
      action: 'GUARDRAIL_INTERVENED',
      assessments: [{ topicPolicy: { topics: [{ name: 'Violence', action: 'BLOCKED' }] } }],
    });

    const svc = new BedrockGuardrailsService('gid', 'DRAFT', mockLogger as unknown as Logger);
    await svc.checkPrompt('hurt someone').catch(() => undefined);

    expect(mockLogger.error).not.toHaveBeenCalled();
    expect(mockLogger.warn).toHaveBeenCalledOnce();
    expect(mockLogger.warn).toHaveBeenCalledWith('Prompt flagged by moderation', {
      provider: 'bedrock',
      categories: ['Violence'],
      guardrailId: 'gid',
      guardrailVersion: 'DRAFT',
    });
    expect(JSON.stringify(mockLogger.warn.mock.calls)).not.toContain('hurt someone');
  });

  it('throws FlaggedContentError with filter type when a content-filter is blocked', async () => {
    mockSend.mockResolvedValue({
      action: 'GUARDRAIL_INTERVENED',
      assessments: [{ contentPolicy: { filters: [{ type: 'HATE', action: 'BLOCKED' }] } }],
    });

    const svc = new BedrockGuardrailsService('gid', '1', mockLogger as any);
    const err = await svc.checkPrompt('bad content').catch(e => e);
    expect(err).toBeInstanceOf(FlaggedContentError);
    expect((err as FlaggedContentError).categories).toContain('HATE');
  });

  it('does NOT throw when GUARDRAIL_INTERVENED has no BLOCKED entries (e.g. PII anonymization)', async () => {
    mockSend.mockResolvedValue({
      action: 'GUARDRAIL_INTERVENED',
      assessments: [
        {
          sensitiveInformationPolicy: {
            piiEntities: [{ type: 'EMAIL', action: 'ANONYMIZED' }],
          },
        },
      ],
    });

    const svc = new BedrockGuardrailsService('gid', 'DRAFT', mockLogger as any);
    await expect(svc.checkPrompt('my email is x@y.com')).resolves.toBeUndefined();
    expect(mockLogger.info).toHaveBeenCalledWith(expect.stringContaining('no BLOCKED entries'), expect.any(Object));
  });

  it('collects categories from wordPolicy, sensitiveInformationPolicy, and contextualGroundingPolicy', async () => {
    mockSend.mockResolvedValue({
      action: 'GUARDRAIL_INTERVENED',
      assessments: [
        {
          wordPolicy: {
            customWords: [{ match: 'badword', action: 'BLOCKED' }],
            managedWordLists: [{ type: 'PROFANITY', action: 'BLOCKED' }],
          },
          sensitiveInformationPolicy: {
            piiEntities: [{ type: 'SSN', action: 'BLOCKED' }],
            regexes: [{ name: 'my-regex', action: 'BLOCKED' }],
          },
          contextualGroundingPolicy: {
            filters: [{ type: 'GROUNDING', action: 'BLOCKED' }],
          },
        },
      ],
    });

    const svc = new BedrockGuardrailsService('gid', 'DRAFT', mockLogger as any);
    const err = await svc.checkPrompt('secret text').catch(e => e);
    expect(err).toBeInstanceOf(FlaggedContentError);
    expect((err as FlaggedContentError).categories).toEqual(
      expect.arrayContaining(['word:badword', 'word:PROFANITY', 'pii:SSN', 'regex:my-regex', 'grounding:GROUNDING'])
    );
  });

  it('sends the prompt with correct guardrail identifier, version, and source INPUT', async () => {
    mockSend.mockResolvedValue({ action: 'NONE', assessments: [] });

    const svc = new BedrockGuardrailsService('my-id', '3', mockLogger as any);
    await svc.checkPrompt('test prompt');

    expect(mockSend).toHaveBeenCalledOnce();
    const [cmd] = mockSend.mock.calls[0];
    expect(cmd.input).toMatchObject({
      guardrailIdentifier: 'my-id',
      guardrailVersion: '3',
      source: 'INPUT',
      content: [{ text: { text: 'test prompt' } }],
    });
  });
});

describe('OpenaiModerationsService', () => {
  const logger = mockLogger as unknown as Logger;

  it('checks the prompt against omni-moderation-latest', async () => {
    mockModerationsCreate.mockResolvedValue({ results: [{ flagged: false, categories: {} }] });

    await new OpenaiModerationsService('key', logger).checkPrompt('test prompt');

    expect(mockModerationsCreate).toHaveBeenCalledOnce();
    expect(mockModerationsCreate).toHaveBeenCalledWith({ model: 'omni-moderation-latest', input: 'test prompt' });
  });

  it('does not throw when the prompt is not flagged', async () => {
    mockModerationsCreate.mockResolvedValue({ results: [{ flagged: false, categories: { violence: false } }] });

    await expect(new OpenaiModerationsService('key', logger).checkPrompt('hello')).resolves.toBeUndefined();
  });

  it('throws FlaggedContentError with only the categories that were flagged', async () => {
    mockModerationsCreate.mockResolvedValue({
      results: [{ flagged: true, categories: { violence: true, hate: false, 'illicit/violent': true } }],
    });

    const err = await new OpenaiModerationsService('key', logger).checkPrompt('bad content').catch(e => e);

    expect(err).toBeInstanceOf(FlaggedContentError);
    expect((err as FlaggedContentError).categories).toEqual(['violence', 'illicit/violent']);
  });

  it('carries the scores of the flagged categories only', async () => {
    mockModerationsCreate.mockResolvedValue({
      results: [
        {
          flagged: true,
          categories: { violence: true, hate: false },
          category_scores: { violence: 0.91, hate: 0.02 },
        },
      ],
    });

    const err = await new OpenaiModerationsService('key', logger).checkPrompt('bad content').catch(e => e);

    expect((err as FlaggedContentError).scores).toEqual({ violence: 0.91 });
  });

  it('logs a flag once at warn with the categories and model, never the prompt or the raw response', async () => {
    mockModerationsCreate.mockResolvedValue({
      model: 'omni-moderation-2024-09-26',
      results: [{ flagged: true, categories: { violence: true, hate: false }, category_scores: { violence: 0.91 } }],
    });

    await new OpenaiModerationsService('key', logger).checkPrompt('secret prompt text').catch(() => undefined);

    expect(mockLogger.error).not.toHaveBeenCalled();
    expect(mockLogger.warn).toHaveBeenCalledOnce();
    expect(mockLogger.warn).toHaveBeenCalledWith('Prompt flagged by moderation', {
      provider: 'openai',
      categories: ['violence'],
      model: 'omni-moderation-2024-09-26',
    });
    const logged = JSON.stringify(mockLogger.warn.mock.calls);
    expect(logged).not.toContain('secret prompt text');
    expect(logged).not.toContain('category_scores');
  });

  it('falls back to the requested model name when the response omits it', async () => {
    mockModerationsCreate.mockResolvedValue({ results: [{ flagged: true, categories: { violence: true } }] });

    await new OpenaiModerationsService('key', logger).checkPrompt('bad content').catch(() => undefined);

    expect(mockLogger.warn).toHaveBeenCalledWith(
      'Prompt flagged by moderation',
      expect.objectContaining({ model: 'omni-moderation-latest' })
    );
  });
});
