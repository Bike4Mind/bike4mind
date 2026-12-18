// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ForbiddenError, RESEARCH_RELEVANCE_MODEL_DEFAULT, insufficientCreditsError } from '@bike4mind/common';

const h = vi.hoisted(() => ({
  post: undefined as ((req: unknown, res: unknown) => Promise<unknown>) | undefined,
  uses: [] as unknown[],
  rateLimitOptions: undefined as { limit: number; windowMs: number; bucket: string } | undefined,
  outbound: vi.fn(),
  reserve: vi.fn(),
  settle: vi.fn(),
  refund: vi.fn(),
  requestMeter: vi.fn(),
  llmText: '',
  complete: vi.fn(),
}));

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const chain: Record<string, unknown> = {};
    chain.use = (mw: unknown) => (h.uses.push(mw), chain);
    chain.post = (fn: (req: unknown, res: unknown) => Promise<unknown>) => ((h.post = fn), chain);
    return chain;
  },
}));
vi.mock('@bike4mind/server-utils/middlewares/featureFlag', () => ({
  requireFeatureEnabled: (flag: string) => ({ flag }),
}));
vi.mock('@bike4mind/server-utils/middlewares/rateLimit', () => ({
  rateLimit: (options: { limit: number; windowMs: number; bucket: string }) => {
    h.rateLimitOptions = options;
    return { rateLimit: options };
  },
}));
vi.mock('@server/auth/assertOutboundActionAllowed', () => ({ assertOutboundActionAllowed: h.outbound }));
vi.mock('@bike4mind/server-utils/auth/assertAiAccessAllowed', () => ({ assertAiAccessAllowed: vi.fn() }));
vi.mock('@server/utils/withRequestCompletionQuota', () => ({ withRequestCompletionQuota: (fn: unknown) => fn }));
vi.mock('@bike4mind/server-utils/billing/meterPlatformCompletion', () => ({
  createRequestCompletionMeter: (...args: unknown[]) => {
    h.requestMeter(...args);
    return async () => {
      h.reserve();
      return { settle: h.settle, refund: h.refund };
    };
  },
}));
vi.mock('@bike4mind/database', () => ({ apiKeyRepository: {}, adminSettingsRepository: {} }));
vi.mock('@bike4mind/utils', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/utils')>()),
  getSettingsByNames: async () => ({}),
}));
vi.mock('@bike4mind/auth/apiKeyService', () => ({ getEffectiveLLMApiKeys: async () => ({}) }));
vi.mock('@bike4mind/llm-adapters', async importOriginal => {
  const original = await importOriginal<typeof import('@bike4mind/llm-adapters')>();
  const modelInfo = { id: RESEARCH_RELEVANCE_MODEL_DEFAULT, backend: 'bedrock', max_tokens: 4096 };
  return {
    ...original,
    getAvailableModels: async () => [modelInfo],
    getLlmByModel: () => ({
      complete: async (
        _model: string,
        _messages: unknown,
        options: unknown,
        cb: (t: string[], info: { inputTokens: number; outputTokens: number }) => Promise<void>
      ) => {
        h.complete(options);
        await cb([h.llmText], { inputTokens: 10, outputTokens: 5 });
      },
    }),
  };
});

await import('../research-assist');

const call = (body: unknown) => {
  const res = { json: vi.fn() };
  const req = {
    body,
    user: { id: 'u1' },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  };
  return { req, res, done: h.post!(req, res) };
};

const improveBody = { op: 'improve-query', name: 'Lake', query: 'vague' };
const suggestBody = {
  op: 'suggest-sites',
  name: 'Lake',
  query: 'topic',
  lists: { trusted: [], review: ['r.com'], blocked: ['b.com'] },
};

beforeEach(() => {
  vi.clearAllMocks();
  h.outbound.mockResolvedValue(undefined);
  h.llmText = '';
});

describe('POST /api/data-lakes/research-assist', () => {
  it('gates on EnableDataLakes, then the rate limit', () => {
    expect(h.uses[0]).toEqual({ flag: 'EnableDataLakes' });
    expect(h.uses[1]).toMatchObject({ rateLimit: expect.any(Object) });
  });

  it('allows 20 an hour in one bucket shared by both ops', () => {
    expect(h.rateLimitOptions).toEqual({ limit: 20, windowMs: 60 * 60 * 1000, bucket: 'data-lakes-research-assist' });
  });

  it('refuses a caller the outbound gate blocks, before any model call', async () => {
    h.outbound.mockRejectedValue(new ForbiddenError('blocked'));
    const { done } = call(improveBody);
    await expect(done).rejects.toMatchObject({ statusCode: 403 });
    expect(h.requestMeter).not.toHaveBeenCalled();
    expect(h.complete).not.toHaveBeenCalled();
  });

  it('rejects an oversized string', async () => {
    const { done } = call({ ...improveBody, query: 'x'.repeat(5000) });
    await expect(done).rejects.toThrow();
    expect(h.complete).not.toHaveBeenCalled();
  });

  it('rejects an oversized list and an over-long entry', async () => {
    const tooMany = {
      ...suggestBody,
      lists: { ...suggestBody.lists, review: Array.from({ length: 51 }, () => 'a.com') },
    };
    await expect(call(tooMany).done).rejects.toThrow();
    const tooLong = { ...suggestBody, lists: { ...suggestBody.lists, review: ['a'.repeat(254)] } };
    await expect(call(tooLong).done).rejects.toThrow();
    expect(h.complete).not.toHaveBeenCalled();
  });

  it('rejects an unknown op and a suggest-sites call without lists', async () => {
    await expect(call({ op: 'other', name: 'x', query: 'y' }).done).rejects.toThrow();
    await expect(call({ op: 'suggest-sites', name: 'x', query: 'y' }).done).rejects.toThrow();
  });

  it('improves a query and meters one reserve and one settle on the caller', async () => {
    h.llmText = '{"query":"sharper query","reason":"named the subject"}';
    const { req, res, done } = call(improveBody);
    await done;

    expect(res.json).toHaveBeenCalledWith({ query: 'sharper query', reason: 'named the subject' });
    expect(h.requestMeter).toHaveBeenCalledWith(req, expect.any(String), { systemModel: true });
    expect(h.reserve).toHaveBeenCalledTimes(1);
    expect(h.settle).toHaveBeenCalledTimes(1);
    expect(h.settle).toHaveBeenCalledWith(expect.objectContaining({ inputTokens: 10, outputTokens: 5 }));
  });

  it('suggests sites, dropping listed hosts, and meters the call', async () => {
    h.llmText = JSON.stringify({
      sites: [
        { host: 'r.com', reason: 'listed' },
        { host: 'b.com', reason: 'blocked' },
        { host: 'new.com', reason: 'fits' },
        { host: 'word', reason: 'bare' },
      ],
    });
    const { res, done } = call(suggestBody);
    await done;

    expect(res.json).toHaveBeenCalledWith({ sites: [{ host: 'new.com', reason: 'fits' }] });
    expect(h.reserve).toHaveBeenCalledTimes(1);
    expect(h.settle).toHaveBeenCalledTimes(1);
  });

  it('answers malformed model output with an empty result, not an error', async () => {
    h.llmText = 'sorry, no';
    const first = call(improveBody);
    await first.done;
    expect(first.res.json).toHaveBeenCalledWith({ query: null, reason: null });

    const second = call(suggestBody);
    await second.done;
    expect(second.res.json).toHaveBeenCalledWith({ sites: [] });
  });

  it('keeps the 422 of a credit refusal', async () => {
    h.llmText = '{}';
    h.reserve.mockImplementationOnce(() => {
      throw insufficientCreditsError('You do not have enough credits.');
    });
    const { req, done } = call(improveBody);
    await expect(done).rejects.toMatchObject({ statusCode: 422 });
    expect(req.logger.error).not.toHaveBeenCalled();
  });
});
