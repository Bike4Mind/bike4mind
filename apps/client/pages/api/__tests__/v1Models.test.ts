// @vitest-environment node
/**
 * Route tests for `GET /api/v1/models`.
 *
 * Same harness as v1Credits.test.ts: `baseApi` is stubbed but `nextRouteForContract` is
 * not, so query validation and the contract's response drift check run for real, and the
 * captured baseApi options are how the scope gate is asserted.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMocks } from 'node-mocks-http';
import {
  ApiKeyScope,
  ForbiddenError,
  ChatModels,
  CREDITS_PER_USD_COST,
  ImageModels,
  ListModelsResponseSchema,
  ModelBackend,
  getImageModelCapabilities,
  type ModelInfo,
} from '@bike4mind/common';

const { baseApiOptions, getCallerModelList, resolveRequestBillingOrgId } = vi.hoisted(() => ({
  baseApiOptions: [] as unknown[],
  getCallerModelList: vi.fn(),
  resolveRequestBillingOrgId: vi.fn(),
}));

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: (options: unknown) => {
    baseApiOptions.push(options);
    const compose =
      (...handlers: ((req: unknown, res: unknown, next: () => void) => unknown)[]) =>
      async (req: unknown, res: unknown) => {
        for (const handler of handlers) {
          let advanced = false;
          await handler(req, res, () => {
            advanced = true;
          });
          if (!advanced) return;
        }
      };
    const chain: Record<string, unknown> = {};
    chain.use = () => chain;
    chain.get = compose;
    return chain;
  },
}));

vi.mock('@server/utils/callerModelList', () => ({ getCallerModelList }));
vi.mock('@bike4mind/server-utils/billing/apiKeyBillingOrg', () => ({ resolveRequestBillingOrgId }));

const { default: handler } = await import('@pages/api/v1/models');

const logger = { log: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

function textModel(id: string): ModelInfo {
  return {
    id: id as ModelInfo['id'],
    type: 'text',
    name: id,
    backend: ModelBackend.Anthropic,
    contextWindow: 200_000,
    max_tokens: 64_000,
    supportsTools: true,
    supportsImageVariation: false,
    pricing: { 200_000: { input: 3 / 1_000_000, output: 15 / 1_000_000 } },
    rank: 1,
    adapterFamily: 'anthropic' as ModelInfo['adapterFamily'],
  };
}

const imageModel: ModelInfo = {
  id: ImageModels.GPT_IMAGE_1,
  type: 'image',
  name: 'GPT Image 1',
  backend: ModelBackend.OpenAI,
  contextWindow: 0,
  max_tokens: 0,
  supportsImageVariation: false,
  pricing: {},
  image: getImageModelCapabilities(ImageModels.GPT_IMAGE_1),
};

function get(query: Record<string, string> = {}) {
  const { req, res } = createMocks({ method: 'GET', query });
  Object.assign(req, { user: { id: 'u1' }, logger });
  return { req, res };
}

async function run(req: unknown, res: unknown) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await (handler as any)(req, res);
}

beforeEach(() => {
  vi.clearAllMocks();
  getCallerModelList.mockResolvedValue({
    models: [textModel('model-c'), imageModel, textModel('model-a')],
    supersededModels: [],
  });
});

describe('GET /api/v1/models', () => {
  it("lists the caller's models as the public projection, ordered by id", async () => {
    const { req, res } = get();

    await run(req, res);

    expect(res._getStatusCode()).toBe(200);
    const body = res._getJSONData();
    expect(ListModelsResponseSchema.safeParse(body).success).toBe(true);
    expect(body.data.map((model: { id: string }) => model.id)).toEqual(['gpt-image-1', 'model-a', 'model-c']);
    expect(body.next_cursor).toBeNull();
    expect(getCallerModelList).toHaveBeenCalledWith({ id: 'u1' }, logger, {
      organizationId: undefined,
      viaApiKey: false,
    });
  });

  it('applies the policy of a named organization once the caller is checked against it', async () => {
    const orgId = 'a'.repeat(24);
    resolveRequestBillingOrgId.mockResolvedValue(orgId);
    const { req, res } = get({ organization_id: orgId });

    await run(req, res);

    expect(res._getStatusCode()).toBe(200);
    expect(resolveRequestBillingOrgId).toHaveBeenCalledWith(req, orgId, { audit: false });
    expect(getCallerModelList).toHaveBeenCalledWith({ id: 'u1' }, logger, { organizationId: orgId, viaApiKey: false });
  });

  it('lists what an API key may call when the request carries one', async () => {
    const { req, res } = get();
    Object.assign(req, { apiKeyInfo: { keyId: 'k1' } });

    await run(req, res);

    expect(getCallerModelList).toHaveBeenCalledWith({ id: 'u1' }, logger, expect.objectContaining({ viaApiKey: true }));
  });

  it('refuses an organization the caller cannot bill', async () => {
    resolveRequestBillingOrgId.mockRejectedValue(new ForbiddenError('Not a member'));
    const { req, res } = get({ organization_id: 'b'.repeat(24) });

    await expect(run(req, res)).rejects.toBeInstanceOf(ForbiddenError);
    expect(getCallerModelList).not.toHaveBeenCalled();
  });

  // The stubbed baseApi has no error middleware, so validation surfaces as the ZodError it maps to a 422.
  it('rejects a malformed organization_id before any lookup', async () => {
    const { req, res } = get({ organization_id: 'not-an-id' });

    await expect(run(req, res)).rejects.toMatchObject({ name: 'ZodError' });
    expect(resolveRequestBillingOrgId).not.toHaveBeenCalled();
  });

  it('omits speech-to-text models, which no public endpoint can serve', async () => {
    const transcribe: ModelInfo = {
      ...textModel('transcribe'),
      type: 'speech-to-text',
      backend: ModelBackend.AWS,
    };
    getCallerModelList.mockResolvedValue({ models: [transcribe, textModel('model-a')], supersededModels: [] });
    const { req, res } = get();
    await run(req, res);
    expect(res._getJSONData().data.map((model: { id: string }) => model.id)).toEqual(['model-a']);
  });

  it('never lists the paid-only models the SPA picker shows a free account as locked', async () => {
    getCallerModelList.mockResolvedValue({
      models: [textModel('model-a')],
      supersededModels: [],
      lockedModels: [{ ...textModel('paid-only'), access: { locked: true, reason: 'requires_paid_plan' } }],
    });
    const { req, res } = get();

    await run(req, res);

    expect(res._getJSONData().data.map((model: { id: string }) => model.id)).toEqual(['model-a']);
  });

  it('never publishes internal catalog fields', async () => {
    const { req, res } = get();

    await run(req, res);

    for (const model of res._getJSONData().data) {
      for (const internal of ['pricing', 'rank', 'adapterFamily', 'dispatchProfile', 'contextWindow']) {
        expect(model).not.toHaveProperty(internal);
      }
    }
  });

  it('carries the image block in snake_case on image models only', async () => {
    const { req, res } = get();

    await run(req, res);

    const [image, text] = res._getJSONData().data;
    expect(image.image.supports).toMatchObject({ transparent_background: true, max_reference_images: 15 });
    expect(text.image).toBeNull();
  });

  it('publishes each text model at the credits-per-1M rate billing charges', async () => {
    const { req, res } = get();

    await run(req, res);

    const [, priced] = res._getJSONData().data;
    expect(priced.credits_per_1m_tokens).toEqual({
      input: 3 * CREDITS_PER_USD_COST,
      output: 15 * CREDITS_PER_USD_COST,
      cached_input: 0.3 * CREDITS_PER_USD_COST,
    });
  });

  it('publishes the reasoning behaviour the adapters apply, on every model', async () => {
    const adaptiveClaude: ModelInfo = {
      ...textModel(ChatModels.CLAUDE_5_SONNET),
      can_think: true,
      thinkingStyle: 'adaptive',
    };
    getCallerModelList.mockResolvedValue({ models: [adaptiveClaude, imageModel], supersededModels: [] });
    const { req, res } = get();

    await run(req, res);

    const [claude, image] = res._getJSONData().data;
    expect(claude).toMatchObject({
      reasons_within_output_budget: true,
      reasoning_efforts: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'],
    });
    expect(image).toMatchObject({ reasons_within_output_budget: false, reasoning_efforts: [] });
  });

  it('publishes per-backend reasoning behaviour on every row of every page', async () => {
    getCallerModelList.mockResolvedValue({
      models: [
        { ...textModel(ChatModels.CLAUDE_5_5_OPUS), can_think: true, thinkingStyle: 'adaptive' },
        { ...textModel(ChatModels.O3), backend: ModelBackend.OpenAI, can_think: true },
        { ...textModel(ChatModels.GPT4o), backend: ModelBackend.OpenAI },
        { ...textModel(ChatModels.GEMINI_2_5_PRO), backend: ModelBackend.Gemini, can_think: true },
        imageModel,
      ],
      supersededModels: [],
    });
    const rows: { id: string; reasons_within_output_budget: boolean; reasoning_efforts: string[] }[] = [];
    let cursor: string | null = null;
    do {
      const { req, res } = get(cursor ? { limit: '2', cursor } : { limit: '2' });
      await run(req, res);
      const body = res._getJSONData();
      expect(ListModelsResponseSchema.safeParse(body).success).toBe(true);
      rows.push(...body.data);
      cursor = body.next_cursor;
    } while (cursor);

    const byId = Object.fromEntries(
      rows.map(row => [row.id, [row.reasons_within_output_budget, row.reasoning_efforts]])
    );
    expect(byId).toEqual({
      [ChatModels.CLAUDE_5_5_OPUS]: [true, ['minimal', 'low', 'medium', 'high', 'xhigh']],
      [ChatModels.O3]: [true, ['low', 'medium', 'high']],
      [ChatModels.GPT4o]: [false, []],
      [ChatModels.GEMINI_2_5_PRO]: [false, []],
      [ImageModels.GPT_IMAGE_1]: [false, []],
    });
  });

  it('publishes tool and assistant prefill capabilities for every model', async () => {
    getCallerModelList.mockResolvedValue({
      models: [
        textModel(ChatModels.CLAUDE_5_5_OPUS),
        textModel(ChatModels.CLAUDE_5_SONNET),
        textModel(ChatModels.CLAUDE_4_1_OPUS),
        { ...textModel(ChatModels.CLAUDE_4_8_OPUS_BEDROCK), backend: ModelBackend.Bedrock },
        { ...textModel(ChatModels.CLAUDE_4_SONNET_BEDROCK), backend: ModelBackend.Bedrock },
        { ...textModel(ChatModels.GPT5_5), backend: ModelBackend.OpenAI },
        { ...textModel(ChatModels.GEMINI_2_5_PRO), backend: ModelBackend.Gemini },
        imageModel,
      ],
      supersededModels: [],
    });
    const { req, res } = get();

    await run(req, res);

    const body = res._getJSONData();
    expect(ListModelsResponseSchema.safeParse(body).success).toBe(true);
    const byId = Object.fromEntries(
      body.data.map(
        (row: {
          id: string;
          supports_tool_search: boolean;
          supports_tool_changes: boolean;
          supports_assistant_prefill: boolean;
        }) => [row.id, [row.supports_tool_search, row.supports_tool_changes, row.supports_assistant_prefill]]
      )
    );
    expect(byId).toEqual({
      [ChatModels.CLAUDE_5_5_OPUS]: [true, true, false],
      [ChatModels.CLAUDE_5_SONNET]: [true, false, false],
      [ChatModels.CLAUDE_4_1_OPUS]: [false, false, true],
      [ChatModels.CLAUDE_4_8_OPUS_BEDROCK]: [true, true, false],
      [ChatModels.CLAUDE_4_SONNET_BEDROCK]: [false, false, true],
      [ChatModels.GPT5_5]: [false, false, true],
      [ChatModels.GEMINI_2_5_PRO]: [false, false, true],
      [ImageModels.GPT_IMAGE_1]: [false, false, true],
    });
  });

  it('publishes null, not 0, for an unpriced text model and for image models', async () => {
    getCallerModelList.mockResolvedValue({
      models: [{ ...textModel('model-unpriced'), pricing: {} }, imageModel],
      supersededModels: [],
    });
    const { req, res } = get();

    await run(req, res);

    const body = res._getJSONData();
    expect(ListModelsResponseSchema.safeParse(body).success).toBe(true);
    for (const model of body.data) expect(model.credits_per_1m_tokens).toBeNull();
  });

  it('pages with an opaque cursor until next_cursor is null', async () => {
    const first = get({ limit: '2' });
    await run(first.req, first.res);
    const firstPage = first.res._getJSONData();

    const second = get({ limit: '2', cursor: firstPage.next_cursor });
    await run(second.req, second.res);
    const secondPage = second.res._getJSONData();

    expect(firstPage.data.map((model: { id: string }) => model.id)).toEqual(['gpt-image-1', 'model-a']);
    expect(firstPage.next_cursor).toEqual(expect.any(String));
    expect(secondPage.data.map((model: { id: string }) => model.id)).toEqual(['model-c']);
    expect(secondPage.next_cursor).toBeNull();
  });

  it('pages across a disabled model: the cursor skips it and the last page ends with a null cursor', async () => {
    getCallerModelList.mockResolvedValue({
      models: [
        textModel('model-a'),
        { ...textModel('model-b'), disabled: true, disabledReason: 'not invocable on demand' },
        textModel('model-c'),
        textModel('model-d'),
      ],
      supersededModels: [],
    });
    const first = get({ limit: '2' });
    await run(first.req, first.res);
    const firstPage = first.res._getJSONData();

    const second = get({ limit: '2', cursor: firstPage.next_cursor });
    await run(second.req, second.res);
    const secondPage = second.res._getJSONData();

    expect(firstPage.data.map((model: { id: string }) => model.id)).toEqual(['model-a', 'model-c']);
    expect(firstPage.next_cursor).toEqual(expect.any(String));
    expect(secondPage.data.map((model: { id: string }) => model.id)).toEqual(['model-d']);
    expect([...firstPage.data, ...secondPage.data].map((model: { id: string }) => model.id)).not.toContain('model-b');
    expect(secondPage.next_cursor).toBeNull();
  });

  it('ends with a null cursor when every model on the page is disabled', async () => {
    getCallerModelList.mockResolvedValue({
      models: [
        { ...textModel('model-a'), disabled: true },
        { ...textModel('model-b'), disabled: true },
      ],
      supersededModels: [],
    });
    const { req, res } = get({ limit: '2' });

    await run(req, res);

    const body = res._getJSONData();
    expect(body.data).toEqual([]);
    expect(body.next_cursor).toBeNull();
  });

  it('rejects a cursor minted by another endpoint with a 422', async () => {
    const foreign = Buffer.from(JSON.stringify({ v: 1, s: 'v1.data-lakes', after: 'x' })).toString('base64url');
    const { req, res } = get({ cursor: foreign });

    await expect(run(req, res)).rejects.toMatchObject({ statusCode: 422 });
  });

  it('marks the response private and uncacheable', async () => {
    const { req, res } = get();

    await run(req, res);

    expect(res.getHeader('Cache-Control')).toBe('private, no-store');
  });

  it('admits me:read, ai:chat and ai:generate keys, and exempts reads from the daily limit', () => {
    expect(baseApiOptions[0]).toMatchObject({
      auth: true,
      requiredScopes: [ApiKeyScope.ME_READ, ApiKeyScope.AI_CHAT, ApiKeyScope.AI_GENERATE],
      exemptReadsFromDailyRateLimit: true,
    });
  });
});
