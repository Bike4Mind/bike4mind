// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';
import { CATALOG_SCHEMA_VERSION, ModelCatalogRowInput } from '@bike4mind/common';
import type { IModelCatalogRow } from '@bike4mind/common';
import { catalogLifecycles, resolveCatalogRecords, seededModelIds } from '@bike4mind/llm-adapters';

// Middleware stripped so the handler body runs directly (same pattern as
// __tests__/model-prices.test.ts). The chain object doubles as the exported
// handler and dispatches on req.method.
vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const handlers: Record<string, (req: unknown, res: unknown) => Promise<unknown>> = {};
    const middlewares: Array<(req: unknown, res: unknown, next: () => void) => unknown> = [];
    const chain = async (req: { method: string }, res: unknown) => {
      for (const middleware of middlewares) await middleware(req, res, () => undefined);
      return handlers[req.method](req, res);
    };
    chain.use = (fn: (typeof middlewares)[number]) => {
      middlewares.push(fn);
      return chain;
    };
    chain.get = (fn: (typeof handlers)[string]) => {
      handlers.GET = fn;
      return chain;
    };
    chain.post = (fn: (typeof handlers)[string]) => {
      handlers.POST = fn;
      return chain;
    };
    return chain;
  },
}));

const mockAudit = vi.hoisted(() => vi.fn(async () => null));
const mockRowsInForce = vi.fn();
const mockAppend = vi.fn();
const mockFindByModelId = vi.fn();
const mockPendingSuggestions = vi.fn();
const mockResolveSuggestion = vi.fn();
const mockPriceRowsInForce = vi.fn();
const mockReadModelListRevision = vi.hoisted(() => vi.fn(async (): Promise<string | null> => null));
vi.mock('@bike4mind/database', () => ({
  whenCatalogSeeded: async () => true,
  readModelListRevision: mockReadModelListRevision,
  apiKeyRepository: {},
  adminSettingsRepository: {
    getSettingsValue: async (key: string) =>
      key === 'orchestrationDefaults' ? { fallbackModels: [], intentClassifier: { enabled: false } } : '',
  },
  modelCatalogRepository: {
    rowsInForce: (...a: unknown[]) => mockRowsInForce(...a),
    append: (...a: unknown[]) => mockAppend(...a),
  },
  modelPriceRepository: {
    rowsInForce: (...a: unknown[]) => mockPriceRowsInForce(...a),
  },
  modelDiscoveryStateRepository: {
    findByModelId: (...a: unknown[]) => mockFindByModelId(...a),
    pendingSuggestions: (...a: unknown[]) => mockPendingSuggestions(...a),
    resolveSuggestion: (...a: unknown[]) => mockResolveSuggestion(...a),
  },
}));

// Only the model list is stubbed; the lifecycle/stale-reference helpers are the
// real ones, so this test covers the wiring end to end.
const mockGetAvailableModels = vi.fn();
vi.mock('@bike4mind/llm-adapters', async importOriginal => {
  const actual = await importOriginal<typeof import('@bike4mind/llm-adapters')>();
  return { ...actual, getAvailableModels: (...a: unknown[]) => mockGetAvailableModels(...a) };
});

vi.mock('@bike4mind/utils', () => ({
  FALLBACK_PREFERENCES: { 'gpt-live': ['gpt-sunset', 'gpt-live'] },
  DEFAULT_FALLBACK_CHAIN: ['gpt-live'],
  getSettingsByNames: vi.fn(),
}));

vi.mock('@bike4mind/services', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/services')>()),
  apiKeyService: { getEffectiveLLMApiKeys: async () => ({}) },
}));

vi.mock('@bike4mind/server-utils/utils/adminAudit', () => ({ recordAdminActionFromRequest: mockAudit }));

const mockBumpModelListRevision = vi.hoisted(() => vi.fn(async () => 'rev-1'));
vi.mock('@bike4mind/server-utils/modelDiscovery/modelListRevision', () => ({
  bumpModelListRevision: mockBumpModelListRevision,
}));

// The admin list's rows are what the edit dialog loaded. By default they restate the catalog lifecycles in force;
// tests of served or hidden adapter models set the row the real list would show.
const mockLoadAdminModelRows = vi.hoisted(() => vi.fn());
vi.mock('@server/admin/models/adminModelList', () => ({ loadAdminModelRows: mockLoadAdminModelRows }));
const adminRowsFromCatalog = async () =>
  [...catalogLifecycles(await mockRowsInForce())].map(([id, lifecycle]) => {
    const { status, deprecationDate, retirementDate, replacedBy } = lifecycle;
    return { id, lifecycle: JSON.parse(JSON.stringify({ status, deprecationDate, retirementDate, replacedBy })) };
  });

import handler from '../model-deprecation-status';

const LIVE_MODEL = { id: 'gpt-live', name: 'Live', backend: 'openai' };

const catalogRow = (
  modelId: string,
  lifecycle: NonNullable<IModelCatalogRow['patch']['lifecycle']>
): IModelCatalogRow => ({
  modelId,
  schemaVersion: CATALOG_SCHEMA_VERSION,
  source: 'discovery',
  ownedGroups: ['lifecycle'],
  patch: { lifecycle },
  effectiveFrom: new Date('2026-07-01T00:00:00Z'),
});

// The cost clause fails closed, so an accept only gets past it when both sides
// carry a per-token row: these are what make the happy paths happy.
const priceRow = (modelId: string, input: number, output: number) => ({
  modelId,
  unit: 'per_token',
  pricing: { '0': { input, output } },
  effectiveFrom: new Date('2026-07-01T00:00:00Z'),
});

const SUGGESTION = {
  status: 'deprecated',
  deprecationDate: '2026-08-01',
  replacedBy: 'gpt-live',
  source: 'anthropic-docs',
  suggestedAt: new Date('2026-07-20T00:00:00Z'),
};

function call(options: {
  method: 'GET' | 'POST';
  isAdmin?: boolean;
  adminPermissions?: string[];
  query?: object;
  body?: object;
}) {
  const { req, res } = createMocks({ method: options.method, query: options.query ?? {}, body: options.body });
  (req as unknown as { user: { isAdmin: boolean; id: string; adminPermissions?: string[] } }).user = {
    isAdmin: options.isAdmin ?? true,
    id: 'admin-1',
    ...(options.adminPermissions ? { adminPermissions: options.adminPermissions } : {}),
  };
  return { req, res, run: () => (handler as unknown as (rq: unknown, rs: unknown) => Promise<unknown>)(req, res) };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockGetAvailableModels.mockResolvedValue([LIVE_MODEL]);
  mockRowsInForce.mockResolvedValue([
    catalogRow('gpt-live', { status: 'active' }),
    catalogRow('gpt-sunset', { status: 'deprecated', deprecationDate: '2026-01-01' }),
  ]);
  mockPriceRowsInForce.mockResolvedValue([priceRow('gpt-sunset', 2e-6, 8e-6), priceRow('gpt-live', 1e-6, 4e-6)]);
  mockPendingSuggestions.mockResolvedValue([{ modelId: 'gpt-sunset', suggestion: SUGGESTION }]);
  mockFindByModelId.mockResolvedValue({ modelId: 'gpt-sunset', suggestion: SUGGESTION });
  mockResolveSuggestion.mockResolvedValue({ modelId: 'gpt-sunset' });
  mockAppend.mockResolvedValue({ id: 'row1' });
  mockLoadAdminModelRows.mockImplementation(adminRowsFromCatalog);
});

describe('GET /api/admin/model-deprecation-status', () => {
  it('rejects non-admin users', async () => {
    const { run } = call({ method: 'GET', isAdmin: false });
    await expect(run()).rejects.toThrow(/missing permission/i);
    expect(mockRowsInForce).not.toHaveBeenCalled();
  });

  it('lists live models under the current model-list revision, so a just-finished run shows', async () => {
    mockReadModelListRevision.mockResolvedValueOnce('rev-7');
    await call({ method: 'GET' }).run();

    expect(mockGetAvailableModels).toHaveBeenCalledWith(null, { includePrivate: true, catalogRevision: 'rev-7' });
  });

  it('keeps the original keys and adds the queue, the expired view and the stale references', async () => {
    const { res, run } = call({ method: 'GET', query: { daysAhead: '30' } });
    await run();
    const body = res._getJSONData();

    expect(body).toMatchObject({ daysAhead: 30, totalModels: 1 });
    expect(body.expiringOrExpired).toEqual([]);
    expect(body.queue).toEqual([
      { modelId: 'gpt-sunset', suggestion: expect.objectContaining({ replacedBy: 'gpt-live' }) },
    ]);
  });

  it('answers only the queue and its rates for view=queue, asking no provider', async () => {
    const { res, run } = call({ method: 'GET', query: { view: 'queue' } });
    await run();
    const body = res._getJSONData();

    expect(Object.keys(body).sort()).toEqual(['perMTokRates', 'queue']);
    expect(body.queue).toEqual([
      { modelId: 'gpt-sunset', suggestion: expect.objectContaining({ replacedBy: 'gpt-live' }) },
    ]);
    expect(body.perMTokRates['gpt-live']).toBeDefined();
    expect(mockGetAvailableModels).not.toHaveBeenCalled();
    expect(mockRowsInForce).not.toHaveBeenCalled();
    expect(mockReadModelListRevision).not.toHaveBeenCalled();
  });

  it('carries the miss count of an absence-raised suggestion in the queue view, still reading no catalog', async () => {
    mockPendingSuggestions.mockResolvedValue([
      { modelId: 'gpt-sunset', missCount: 0, suggestion: SUGGESTION },
      { modelId: 'ghost-model', missCount: 5, suggestion: { ...SUGGESTION, source: 'absence' } },
    ]);
    const { res, run } = call({ method: 'GET', query: { view: 'queue' } });
    await run();

    expect(res._getJSONData().queue).toEqual([
      { modelId: 'gpt-sunset', suggestion: expect.any(Object) },
      { modelId: 'ghost-model', missCount: 5, suggestion: expect.objectContaining({ source: 'absence' }) },
    ]);
    expect(mockRowsInForce).not.toHaveBeenCalled();
  });

  it('builds the full report for any other view value', async () => {
    const { res, run } = call({ method: 'GET', query: { view: 'everything' } });
    await run();

    expect(res._getJSONData()).toHaveProperty('staleReferences');
    expect(mockGetAvailableModels).toHaveBeenCalled();
  });

  it('tags queue items with the backend and, for absence, the miss count the accept note cites', async () => {
    mockPendingSuggestions.mockResolvedValue([
      { modelId: 'gpt-live', missCount: 0, suggestion: SUGGESTION },
      { modelId: 'ghost-model', missCount: 5, suggestion: { ...SUGGESTION, source: 'absence' } },
    ]);
    const { res, run } = call({ method: 'GET' });
    await run();

    expect(res._getJSONData().queue).toEqual([
      // Live list first: the merged model carries its backend.
      { modelId: 'gpt-live', backend: 'openai', suggestion: expect.any(Object) },
      // Unknown to both lists: no backend key at all, so the client falls back to the id.
      { modelId: 'ghost-model', missCount: 5, suggestion: expect.objectContaining({ source: 'absence' }) },
    ]);
  });

  it('still serves the rest of the report when the stale reference report fails', async () => {
    mockGetAvailableModels.mockResolvedValueOnce([LIVE_MODEL]).mockRejectedValueOnce(new Error('provider down'));
    const { res, run } = call({ method: 'GET' });
    await run();
    const body = res._getJSONData();

    expect(res._getStatusCode()).toBe(200);
    expect(body.staleReferences).toBeNull();
    expect(body.staleReferencesError).toEqual(expect.any(String));
    expect(body).toMatchObject({ totalModels: 1 });
    expect(body.queue).toHaveLength(1);
  });

  it('populates the EXPIRED view from catalog lifecycle, which the picker filter hides', async () => {
    const { res, run } = call({ method: 'GET' });
    await run();
    // gpt-sunset never appears in getAvailableModels, which is exactly why the
    // pre-catalog version of this endpoint could not report it.
    expect(res._getJSONData().expired).toEqual([
      expect.objectContaining({ modelId: 'gpt-sunset', status: 'deprecated', deprecationDate: '2026-01-01' }),
    ]);
  });

  it('exposes legacy active dates for review even when the model list omits the model', async () => {
    mockRowsInForce.mockResolvedValue([
      catalogRow('future-active', { status: 'active', deprecationDate: '2099-01-01' }),
      catalogRow('past-active', { status: 'active', deprecationDate: '2020-01-01' }),
      catalogRow('retired', { status: 'retired', deprecationDate: '2019-01-01' }),
      catalogRow('undated', { status: 'active' }),
    ]);
    const { res, run } = call({ method: 'GET' });
    await run();
    expect(res._getJSONData().activeModelDates).toEqual([
      { modelId: 'past-active', deprecationDate: '2020-01-01' },
      { modelId: 'future-active', deprecationDate: '2099-01-01' },
    ]);
  });

  // Rates for every priced model, not just the queue's: the accept modal prices
  // whatever successor the operator types over the suggestion.
  it('publishes the rates in force per MTok so the queue can price a successor', async () => {
    const { res, run } = call({ method: 'GET' });
    await run();

    expect(res._getJSONData().perMTokRates).toEqual({
      'gpt-sunset': { input: 2, output: 8 },
      'gpt-live': { input: 1, output: 4 },
    });
  });

  it('omits a model whose only price row is not per-token, rather than mispricing it', async () => {
    mockPriceRowsInForce.mockResolvedValue([
      priceRow('gpt-live', 1e-6, 4e-6),
      { ...priceRow('gpt-sunset', 2e-6, 8e-6), unit: 'per_image' },
    ]);
    const { res, run } = call({ method: 'GET' });
    await run();

    expect(res._getJSONData().perMTokRates).toEqual({ 'gpt-live': { input: 1, output: 4 } });
  });

  it('reports a fallback chain pointing at a deprecated model', async () => {
    const { res, run } = call({ method: 'GET' });
    await run();
    expect(res._getJSONData().staleReferences).toContainEqual({
      surface: 'fallback-chain',
      key: 'gpt-live',
      referencedId: 'gpt-sunset',
      problem: 'deprecated',
    });
  });
});

describe('POST /api/admin/model-deprecation-status', () => {
  it('rejects non-admin users', async () => {
    const { run } = call({ method: 'POST', isAdmin: false, body: { modelId: 'gpt-sunset', action: 'dismiss' } });
    await expect(run()).rejects.toThrow(/missing permission/i);
    expect(mockResolveSuggestion).not.toHaveBeenCalled();
  });

  it('refuses a delegate holding settings:manage', async () => {
    const { run } = call({
      method: 'POST',
      isAdmin: false,
      adminPermissions: ['settings:manage'],
      body: { modelId: 'gpt-sunset', action: 'dismiss' },
    });
    await expect(run()).rejects.toMatchObject({ statusCode: 403 });
    expect(mockResolveSuggestion).not.toHaveBeenCalled();
  });

  it('accept appends an operator lifecycle row carrying the suggestion, then records the verdict', async () => {
    const { run } = call({
      method: 'POST',
      body: { modelId: 'gpt-sunset', action: 'accept', note: 'anthropic deprecation page 2026-07' },
    });
    await run();

    expect(mockAppend).toHaveBeenCalledTimes(1);
    const row = mockAppend.mock.calls[0][0];
    expect(row).toMatchObject({
      modelId: 'gpt-sunset',
      source: 'operator',
      ownedGroups: ['lifecycle'],
      note: 'anthropic deprecation page 2026-07',
      patch: { lifecycle: { status: 'deprecated', deprecationDate: '2026-08-01', replacedBy: 'gpt-live' } },
      contributors: [{ group: 'lifecycle', source: 'admin-1' }],
    });
    expect(row.effectiveFrom).toBeInstanceOf(Date);
    expect(mockResolveSuggestion).toHaveBeenCalledWith('gpt-sunset', 'accepted');
  });

  it('keeps the lifecycle fields a remap-only suggestion says nothing about', async () => {
    // The operator row owns the whole group and the merge swaps it wholesale, so
    // dropping the date here would un-hide the model.
    mockFindByModelId.mockResolvedValue({
      modelId: 'gpt-sunset',
      suggestion: { replacedBy: 'gpt-live', source: 'anthropic-docs', suggestedAt: new Date() },
    });
    const { run } = call({
      method: 'POST',
      body: { modelId: 'gpt-sunset', action: 'accept', note: 'successor confirmed' },
    });
    await run();

    expect(mockAppend.mock.calls[0][0].patch.lifecycle).toEqual({
      status: 'deprecated',
      deprecationDate: '2026-01-01',
      replacedBy: 'gpt-live',
    });
  });

  it('records only the date when accepting a date-only aggregator suggestion', async () => {
    // The planner stamps 'active' on these; a status-less row would fall back to
    // 'deprecated' and hide the model the moment the operator accepts.
    mockFindByModelId.mockResolvedValue({
      modelId: 'gpt-live',
      suggestion: { status: 'active', deprecationDate: '2099-08-01', source: 'litellm', suggestedAt: new Date() },
    });
    const { run } = call({
      method: 'POST',
      body: { modelId: 'gpt-live', action: 'accept', note: 'litellm announced a sunset date' },
    });
    await run();

    expect(mockAppend.mock.calls[0][0].patch.lifecycle).toMatchObject({
      status: 'active',
      deprecationDate: '2099-08-01',
    });
    expect(mockResolveSuggestion).toHaveBeenCalledWith('gpt-live', 'accepted');
  });

  it.each([true, false])(
    'preserves superseded metadata (%s) through acceptance and catalog merge',
    async isSuperseded => {
      const rows: IModelCatalogRow[] = [
        catalogRow('gpt-live', { status: 'active' }),
        { ...catalogRow('gpt-sunset', { status: 'active', isSuperseded: true }), source: 'seed' },
        ...(!isSuperseded
          ? [
              {
                ...catalogRow('gpt-sunset', { status: 'active', isSuperseded: false }),
                source: 'operator',
                effectiveFrom: new Date('2026-07-02T00:00:00Z'),
              },
            ]
          : []),
      ];
      mockRowsInForce.mockResolvedValue(rows);
      mockFindByModelId.mockResolvedValue({
        modelId: 'gpt-sunset',
        suggestion: { ...SUGGESTION, deprecationDate: '2099-08-01' },
      });
      const { run } = call({
        method: 'POST',
        body: { modelId: 'gpt-sunset', action: 'accept', note: 'future deprecation confirmed' },
      });
      await run();

      expect(mockAppend).toHaveBeenCalledOnce();
      const appended = ModelCatalogRowInput.parse(mockAppend.mock.calls[0][0]);
      const merged = resolveCatalogRecords([...rows, { ...appended, schemaVersion: CATALOG_SCHEMA_VERSION }]);
      expect(merged.get('gpt-sunset')?.record.lifecycle).toMatchObject({
        status: 'deprecated',
        deprecationDate: '2099-08-01',
        isSuperseded,
      });
    }
  );

  it('lets the suggestion date win over the one already in force', async () => {
    const { run } = call({
      method: 'POST',
      body: { modelId: 'gpt-sunset', action: 'accept', note: 'anthropic deprecation page 2026-07' },
    });
    await run();

    // The catalog carries 2026-01-01; the suggestion is the newer evidence.
    expect(mockAppend.mock.calls[0][0].patch.lifecycle.deprecationDate).toBe('2026-08-01');
  });

  it('rejects a suggestion whose date is not a calendar date', async () => {
    mockFindByModelId.mockResolvedValue({
      modelId: 'gpt-sunset',
      suggestion: { ...SUGGESTION, deprecationDate: 'early 2027' },
    });
    const { run } = call({
      method: 'POST',
      body: { modelId: 'gpt-sunset', action: 'accept', note: 'parsed from the deprecations page' },
    });

    await expect(run()).rejects.toThrow(/not a YYYY-MM-DD calendar date/);
    expect(mockAppend).not.toHaveBeenCalled();
  });

  it('rejects an accept without a note (the note IS the audit trail)', async () => {
    const { run } = call({ method: 'POST', body: { modelId: 'gpt-sunset', action: 'accept', note: '   ' } });
    await expect(run()).rejects.toThrow(/note/i);
    expect(mockAppend).not.toHaveBeenCalled();
    expect(mockResolveSuggestion).not.toHaveBeenCalled();
  });

  it('rejects a model with no suggestion to settle', async () => {
    mockFindByModelId.mockResolvedValue(null);
    const { run } = call({ method: 'POST', body: { modelId: 'ghost', action: 'dismiss' } });
    await expect(run()).rejects.toThrow(/no lifecycle suggestion/);
  });

  it('refuses to settle a suggestion an operator already resolved', async () => {
    mockFindByModelId.mockResolvedValue({
      modelId: 'gpt-sunset',
      suggestion: { ...SUGGESTION, resolution: 'dismissed' },
    });
    const { run } = call({ method: 'POST', body: { modelId: 'gpt-sunset', action: 'accept', note: 'again' } });
    await expect(run()).rejects.toThrow(/already dismissed/);
    expect(mockAppend).not.toHaveBeenCalled();
  });

  it('rejects a replacedBy override the live list does not know', async () => {
    const { run } = call({
      method: 'POST',
      body: { modelId: 'gpt-sunset', action: 'accept', note: 'operator pick', replacedBy: 'gpt-typo' },
    });
    await expect(run()).rejects.toThrow(/unknown to the merged model list/);
    expect(mockAppend).not.toHaveBeenCalled();
  });

  it('rejects a replacedBy override that is itself sunsetting', async () => {
    mockGetAvailableModels.mockResolvedValue([LIVE_MODEL, { id: 'gpt-sunset' }]);
    const { run } = call({
      method: 'POST',
      body: { modelId: 'gpt-live', action: 'accept', note: 'operator pick', replacedBy: 'gpt-sunset' },
    });
    await expect(run()).rejects.toThrow(/is deprecated and cannot replace/);
    expect(mockAppend).not.toHaveBeenCalled();
  });

  it('accepts a successor the catalog holds as active even when no API key lists it', async () => {
    // getAvailableModels(null) is credential-gated, so on a hosted deploy most
    // models are absent from it; the catalog is what proves the successor exists.
    mockGetAvailableModels.mockResolvedValue([]);
    mockRowsInForce.mockResolvedValue([
      catalogRow('gpt-live', { status: 'active' }),
      catalogRow('gpt-sunset', { status: 'deprecated', deprecationDate: '2026-01-01' }),
    ]);
    const { run } = call({
      method: 'POST',
      body: { modelId: 'gpt-sunset', action: 'accept', note: 'keyless deploy' },
    });
    await run();
    expect(mockAppend.mock.calls[0][0].patch.lifecycle.replacedBy).toBe('gpt-live');
  });

  it('writes an accepted override in place of the suggested successor', async () => {
    mockGetAvailableModels.mockResolvedValue([LIVE_MODEL, { id: 'gpt-newer' }]);
    mockRowsInForce.mockResolvedValue([
      catalogRow('gpt-live', { status: 'active' }),
      catalogRow('gpt-newer', { status: 'active' }),
      catalogRow('gpt-sunset', { status: 'deprecated', deprecationDate: '2026-01-01' }),
    ]);
    mockPriceRowsInForce.mockResolvedValue([priceRow('gpt-sunset', 2e-6, 8e-6), priceRow('gpt-newer', 1e-6, 4e-6)]);
    const { run } = call({
      method: 'POST',
      body: { modelId: 'gpt-sunset', action: 'accept', note: 'operator pick', replacedBy: 'gpt-newer' },
    });
    await run();
    expect(mockAppend.mock.calls[0][0].patch.lifecycle.replacedBy).toBe('gpt-newer');
    // Nothing was overruled, so the note is exactly what the operator wrote.
    expect(mockAppend.mock.calls[0][0].note).toBe('operator pick');
  });

  it('answers 409 with the clauses the automation would have refused the successor on', async () => {
    // The successor is more expensive: a clause the accept path had no analogue
    // for, so this row used to go straight in as a sovereign operator row.
    mockPriceRowsInForce.mockResolvedValue([priceRow('gpt-sunset', 1e-6, 4e-6), priceRow('gpt-live', 9e-6, 9e-6)]);
    const { res, run } = call({
      method: 'POST',
      body: { modelId: 'gpt-sunset', action: 'accept', note: 'looks right to me' },
    });
    await run();

    expect(res._getStatusCode()).toBe(409);
    expect(res._getJSONData()).toMatchObject({
      code: 'replacement-blocked',
      modelId: 'gpt-sunset',
      replacedBy: 'gpt-live',
      blockers: ['cost-not-lower'],
    });
    expect(res._getJSONData().details[0]).toMatch(/costs more/);
    expect(mockAppend).not.toHaveBeenCalled();
    expect(mockResolveSuggestion).not.toHaveBeenCalled();
  });

  it('409s on a successor with no comparable price, because unverifiable is not verified', async () => {
    mockPriceRowsInForce.mockResolvedValue([priceRow('gpt-sunset', 2e-6, 8e-6)]);
    const { res, run } = call({
      method: 'POST',
      body: { modelId: 'gpt-sunset', action: 'accept', note: 'looks right to me' },
    });
    await run();

    expect(res._getStatusCode()).toBe(409);
    expect(res._getJSONData().blockers).toEqual(['cost-unverifiable']);
  });

  it('appends once the operator acknowledges the blockers, recording them in the note', async () => {
    mockPriceRowsInForce.mockResolvedValue([priceRow('gpt-sunset', 1e-6, 4e-6), priceRow('gpt-live', 9e-6, 9e-6)]);
    const { res, run } = call({
      method: 'POST',
      body: {
        modelId: 'gpt-sunset',
        action: 'accept',
        note: 'billing signed off on the increase',
        acknowledgeBlockers: true,
      },
    });
    await run();

    expect(res._getStatusCode()).toBe(200);
    expect(mockAppend).toHaveBeenCalledTimes(1);
    // The override is only auditable if the row says what it overruled.
    expect(mockAppend.mock.calls[0][0].note).toBe(
      'billing signed off on the increase [override; acknowledged blockers: cost-not-lower]'
    );
    expect(mockAppend.mock.calls[0][0].patch.lifecycle.replacedBy).toBe('gpt-live');
    expect(mockResolveSuggestion).toHaveBeenCalledWith('gpt-sunset', 'accepted');
  });

  it('409s on a successor the catalog does not hold, even though the live list does', async () => {
    mockGetAvailableModels.mockResolvedValue([LIVE_MODEL, { id: 'gpt-ghost' }]);
    const { res, run } = call({
      method: 'POST',
      body: { modelId: 'gpt-sunset', action: 'accept', note: 'operator pick', replacedBy: 'gpt-ghost' },
    });
    await run();

    expect(res._getStatusCode()).toBe(409);
    expect(res._getJSONData().blockers).toEqual(['unknown-model']);
  });

  it('leaves a clean accept at 200 with no blocker bookkeeping', async () => {
    const { res, run } = call({
      method: 'POST',
      body: { modelId: 'gpt-sunset', action: 'accept', note: 'anthropic deprecation page 2026-07' },
    });
    await run();

    expect(res._getStatusCode()).toBe(200);
    expect(mockAppend.mock.calls[0][0].note).toBe('anthropic deprecation page 2026-07');
  });

  it('dismiss records the verdict and writes no catalog row', async () => {
    const { res, run } = call({ method: 'POST', body: { modelId: 'gpt-sunset', action: 'dismiss' } });
    await run();
    expect(mockResolveSuggestion).toHaveBeenCalledWith('gpt-sunset', 'dismissed');
    expect(mockAppend).not.toHaveBeenCalled();
    expect(mockBumpModelListRevision).not.toHaveBeenCalled();
    expect(res._getJSONData().state).toMatchObject({ modelId: 'gpt-sunset' });
  });

  it('refreshes model lists once the accepted lifecycle row is in force', async () => {
    const { run } = call({
      method: 'POST',
      body: { modelId: 'gpt-sunset', action: 'accept', note: 'provider deprecation notice' },
    });
    await run();

    expect(mockBumpModelListRevision).toHaveBeenCalledTimes(1);
    expect(mockAppend.mock.invocationCallOrder[0]).toBeLessThan(mockBumpModelListRevision.mock.invocationCallOrder[0]);
  });

  it('still settles the accept when the model-list refresh fails', async () => {
    mockBumpModelListRevision.mockRejectedValueOnce(new Error('cache unreachable'));
    const { req, res, run } = call({
      method: 'POST',
      body: { modelId: 'gpt-sunset', action: 'accept', note: 'provider deprecation notice' },
    });
    const warn = vi.fn();
    (req as unknown as { logger: { warn: typeof warn } }).logger = { warn };
    await run();

    expect(res._getStatusCode()).toBe(200);
    expect(mockResolveSuggestion).toHaveBeenCalledWith('gpt-sunset', 'accepted');
    expect(warn).toHaveBeenCalledWith('[model-deprecation-status] model-list refresh failed', {
      error: 'cache unreachable',
    });
  });

  it('does not refresh model lists for an accept that answers 409', async () => {
    mockPriceRowsInForce.mockResolvedValue([]);
    const { res, run } = call({
      method: 'POST',
      body: { modelId: 'gpt-sunset', action: 'accept', note: 'provider deprecation notice' },
    });
    await run();

    expect(res._getStatusCode()).toBe(409);
    expect(mockBumpModelListRevision).not.toHaveBeenCalled();
  });
});

describe('POST /api/admin/model-deprecation-status admin audit', () => {
  it('records an accepted suggestion with the lifecycle it applied', async () => {
    await call({
      method: 'POST',
      body: { modelId: 'gpt-sunset', action: 'accept', note: 'anthropic deprecation page 2026-07' },
    }).run();

    expect(mockAudit).toHaveBeenCalledTimes(1);
    expect(mockAudit.mock.calls[0][1]).toMatchObject({
      action: 'settings.model_lifecycle.suggestion_resolved',
      target: { kind: 'settings', id: 'gpt-sunset' },
      details: { resolution: 'accept', status: 'deprecated', replacedBy: 'gpt-live' },
    });
    expect(mockResolveSuggestion.mock.invocationCallOrder[0]).toBeLessThan(mockAudit.mock.invocationCallOrder[0]);
  });

  it('records a dismissed suggestion', async () => {
    await call({ method: 'POST', body: { modelId: 'gpt-sunset', action: 'dismiss' } }).run();

    expect(mockAudit).toHaveBeenCalledTimes(1);
    expect(mockAudit.mock.calls[0][1]).toMatchObject({
      action: 'settings.model_lifecycle.suggestion_resolved',
      target: { kind: 'settings', id: 'gpt-sunset' },
      details: { resolution: 'dismiss' },
    });
  });

  it('keeps a dismiss note in the audit entry when one is given', async () => {
    await call({
      method: 'POST',
      body: { modelId: 'gpt-sunset', action: 'dismiss', note: '  duplicate of an accepted signal ' },
    }).run();

    expect(mockAudit.mock.calls[0][1]).toMatchObject({
      details: { resolution: 'dismiss', note: 'duplicate of an accepted signal' },
    });
  });

  it('does not audit a request that answers 409 with blockers', async () => {
    mockPriceRowsInForce.mockResolvedValue([priceRow('gpt-sunset', 1e-6, 4e-6), priceRow('gpt-live', 9e-6, 9e-6)]);
    const { res, run } = call({
      method: 'POST',
      body: { modelId: 'gpt-sunset', action: 'accept', note: 'n' },
    });
    await run();

    expect(res._getStatusCode()).toBe(409);
    expect(mockAudit).not.toHaveBeenCalled();
  });
});

describe('POST /api/admin/model-deprecation-status edit', () => {
  const edit = (body: object, extra: { isAdmin?: boolean; adminPermissions?: string[] } = {}) =>
    call({
      method: 'POST',
      ...extra,
      // The default expected is the gpt-sunset lifecycle beforeEach puts in force.
      body: {
        modelId: 'gpt-sunset',
        action: 'edit',
        note: 'vendor page',
        expected: { status: 'deprecated', deprecationDate: '2026-01-01' },
        ...body,
      },
    });

  it('adds a successor after an accept, keeping status and dates, without touching the suggestion', async () => {
    const { res, run } = edit({ status: 'deprecated', deprecationDate: '2026-01-01', replacedBy: 'gpt-live' });
    await run();

    expect(res._getStatusCode()).toBe(200);
    expect(mockAppend).toHaveBeenCalledTimes(1);
    expect(mockAppend.mock.calls[0][0]).toMatchObject({
      modelId: 'gpt-sunset',
      source: 'operator',
      ownedGroups: ['lifecycle'],
      note: 'vendor page',
      contributors: [{ group: 'lifecycle', source: 'admin-1' }],
    });
    expect(mockAppend.mock.calls[0][0].patch.lifecycle).toEqual({
      status: 'deprecated',
      deprecationDate: '2026-01-01',
      replacedBy: 'gpt-live',
    });
    // The pending suggestion in beforeEach stays pending.
    expect(mockFindByModelId).not.toHaveBeenCalled();
    expect(mockResolveSuggestion).not.toHaveBeenCalled();
  });

  it('adds a deprecation date to a model that has none', async () => {
    mockRowsInForce.mockResolvedValue([
      catalogRow('gpt-live', { status: 'active' }),
      catalogRow('gpt-sunset', { status: 'deprecated' }),
    ]);
    await edit({
      status: 'deprecated',
      deprecationDate: '2026-12-16',
      retirementDate: null,
      replacedBy: null,
      expected: { status: 'deprecated', deprecationDate: '', retirementDate: '', replacedBy: '' },
    }).run();

    expect(mockAppend.mock.calls[0][0].patch.lifecycle).toEqual({
      status: 'deprecated',
      deprecationDate: '2026-12-16',
    });
  });

  it('answers with the lifecycle it wrote', async () => {
    const { res, run } = edit({ status: 'deprecated', deprecationDate: '2026-01-01', replacedBy: 'gpt-live' });
    await run();

    expect(res._getJSONData()).toEqual({
      modelId: 'gpt-sunset',
      lifecycle: { status: 'deprecated', deprecationDate: '2026-01-01', replacedBy: 'gpt-live' },
    });
  });

  it('audits no status change when a served model with no stored status is saved as active', async () => {
    mockRowsInForce.mockResolvedValue([catalogRow('gpt-live', { status: 'active' })]);
    mockGetAvailableModels.mockResolvedValue([LIVE_MODEL, { id: 'gpt-sunset', name: 'Sunset' }]);
    mockLoadAdminModelRows.mockResolvedValue([{ id: 'gpt-sunset', lifecycle: { status: 'active' } }]);
    await edit({ status: 'active', deprecationDate: '2026-12-16', expected: { status: 'active' } }).run();

    expect(mockAudit.mock.calls[0][1].changes).toEqual([
      { field: 'lifecycle.deprecationDate', before: null, after: '2026-12-16' },
    ]);
  });

  it('audits the served model date as the before when the date comes from adapter code', async () => {
    mockGetAvailableModels.mockResolvedValue([
      LIVE_MODEL,
      { id: 'gpt-sunset', name: 'Sunset', deprecationDate: '2026-06-01' },
    ]);
    mockLoadAdminModelRows.mockResolvedValue([
      { id: 'gpt-sunset', lifecycle: { status: 'deprecated', deprecationDate: '2026-06-01' } },
    ]);
    await edit({
      status: 'deprecated',
      deprecationDate: '2026-12-16',
      expected: { status: 'deprecated', deprecationDate: '2026-06-01' },
    }).run();

    expect(mockAudit.mock.calls[0][1].changes).toContainEqual({
      field: 'lifecycle.deprecationDate',
      before: '2026-06-01',
      after: '2026-12-16',
    });
  });

  it('clears a deprecation: active, no dates, no successor', async () => {
    mockRowsInForce.mockResolvedValue([
      catalogRow('gpt-live', { status: 'active' }),
      catalogRow('gpt-sunset', { status: 'deprecated', deprecationDate: '2026-01-01', replacedBy: 'gpt-live' }),
    ]);
    await edit({
      status: 'active',
      deprecationDate: null,
      retirementDate: '',
      replacedBy: '  ',
      expected: { status: 'deprecated', deprecationDate: '2026-01-01', replacedBy: 'gpt-live' },
    }).run();

    expect(mockAppend.mock.calls[0][0].patch.lifecycle).toEqual({ status: 'active' });
  });

  it('refuses a delegate holding settings:manage', async () => {
    const { run } = edit({ status: 'active' }, { isAdmin: false, adminPermissions: ['settings:manage'] });
    await expect(run()).rejects.toMatchObject({ statusCode: 403 });
    expect(mockAppend).not.toHaveBeenCalled();
  });

  it('rejects an edit without a note', async () => {
    await expect(edit({ status: 'active', note: '  ' }).run()).rejects.toThrow(/note is required/);
    expect(mockAppend).not.toHaveBeenCalled();
  });

  it('rejects a status that is not a lifecycle status', async () => {
    await expect(edit({ status: 'gone' }).run()).rejects.toMatchObject({ statusCode: 400 });
    expect(mockAppend).not.toHaveBeenCalled();
  });

  it('rejects a date that is not YYYY-MM-DD', async () => {
    await expect(edit({ status: 'deprecated', deprecationDate: '12/16/2026' }).run()).rejects.toThrow(
      /not a YYYY-MM-DD calendar date/
    );
    expect(mockAppend).not.toHaveBeenCalled();
  });

  it.each(['2026-13-45', '2026-02-31'])('rejects %s, which matches the shape but is not a day', async date => {
    await expect(edit({ status: 'deprecated', deprecationDate: date }).run()).rejects.toThrow(
      /not a YYYY-MM-DD calendar date/
    );
    expect(mockAppend).not.toHaveBeenCalled();
  });

  it('rejects a model nothing knows, so a typo cannot invent one', async () => {
    await expect(edit({ modelId: 'gpt-typo', status: 'deprecated' }).run()).rejects.toThrow(
      /gpt-typo is unknown to the merged model list/
    );
    expect(mockAppend).not.toHaveBeenCalled();
  });

  it('accepts a hardcoded adapter model that neither a key nor the catalog lists', async () => {
    const [adapterId] = await seededModelIds();
    // The live list hides it, but the admin list still shows it with its adapter date: that is what the dialog sends.
    const shown = { status: 'active', deprecationDate: '2025-01-01', replacedBy: 'gpt-live' };
    mockLoadAdminModelRows.mockResolvedValue([{ id: adapterId, lifecycle: shown }]);
    const { res, run } = edit({
      modelId: adapterId,
      status: 'deprecated',
      deprecationDate: '2026-12-16',
      replacedBy: 'gpt-live',
      expected: shown,
    });
    await run();

    expect(res._getStatusCode()).toBe(200);
    expect(mockAppend.mock.calls[0][0]).toMatchObject({ modelId: adapterId });
  });

  it('rejects an unknown successor', async () => {
    await expect(edit({ status: 'deprecated', replacedBy: 'gpt-typo' }).run()).rejects.toThrow(
      /replacedBy gpt-typo is unknown/
    );
    expect(mockAppend).not.toHaveBeenCalled();
  });

  it('rejects a successor that is itself sunsetting', async () => {
    mockGetAvailableModels.mockResolvedValue([LIVE_MODEL, { id: 'gpt-sunset' }]);
    const expected = { status: 'active' };
    await expect(
      edit({ modelId: 'gpt-live', status: 'deprecated', replacedBy: 'gpt-sunset', expected }).run()
    ).rejects.toThrow(/is deprecated and cannot replace/);
    expect(mockAppend).not.toHaveBeenCalled();
  });

  it('accepts a successor the catalog holds even when no API key lists it', async () => {
    mockGetAvailableModels.mockResolvedValue([]);
    const { res, run } = edit({ status: 'deprecated', replacedBy: 'gpt-live' });
    await run();

    expect(res._getStatusCode()).toBe(200);
    expect(mockAppend.mock.calls[0][0].patch.lifecycle.replacedBy).toBe('gpt-live');
  });

  it('rejects a retirement date that is not YYYY-MM-DD', async () => {
    await expect(edit({ status: 'deprecated', retirementDate: '2027-3-1' }).run()).rejects.toThrow(
      /retirementDate '2027-3-1' is not a YYYY-MM-DD calendar date/
    );
    expect(mockAppend).not.toHaveBeenCalled();
  });

  it('keeps isSuperseded from the lifecycle in force', async () => {
    mockRowsInForce.mockResolvedValue([
      catalogRow('gpt-live', { status: 'active' }),
      catalogRow('gpt-sunset', { status: 'deprecated', isSuperseded: true }),
    ]);
    await edit({ status: 'deprecated', deprecationDate: '2026-12-16', expected: { status: 'deprecated' } }).run();

    expect(mockAppend.mock.calls[0][0].patch.lifecycle).toEqual({
      status: 'deprecated',
      isSuperseded: true,
      deprecationDate: '2026-12-16',
    });
  });

  it('treats a successor from adapter code as in force: no blocker re-check, audited as unchanged', async () => {
    // The admin list (and so the dialog) shows the served successor even with no catalog row for it.
    mockGetAvailableModels.mockResolvedValue([
      LIVE_MODEL,
      { id: 'gpt-sunset', name: 'Sunset', replacedBy: 'gpt-live' },
    ]);
    mockLoadAdminModelRows.mockResolvedValue([
      { id: 'gpt-sunset', lifecycle: { status: 'deprecated', deprecationDate: '2026-01-01', replacedBy: 'gpt-live' } },
    ]);
    mockPriceRowsInForce.mockResolvedValue([priceRow('gpt-sunset', 1e-6, 4e-6), priceRow('gpt-live', 9e-6, 9e-6)]);
    const { res, run } = edit({
      status: 'deprecated',
      deprecationDate: '2026-12-16',
      replacedBy: 'gpt-live',
      expected: { status: 'deprecated', deprecationDate: '2026-01-01', replacedBy: 'gpt-live' },
    });
    await run();

    expect(res._getStatusCode()).toBe(200);
    expect(mockAppend.mock.calls[0][0].note).toBe('vendor page');
    expect(mockAudit.mock.calls[0][1]).toMatchObject({
      details: { before: { status: 'deprecated', deprecationDate: '2026-01-01', replacedBy: 'gpt-live' } },
      changes: [{ field: 'lifecycle.deprecationDate', before: '2026-01-01', after: '2026-12-16' }],
    });
  });

  it('answers 409 for a new successor the automation would refuse, writing and bumping nothing', async () => {
    mockPriceRowsInForce.mockResolvedValue([priceRow('gpt-sunset', 1e-6, 4e-6), priceRow('gpt-live', 9e-6, 9e-6)]);
    const { res, run } = edit({ status: 'deprecated', replacedBy: 'gpt-live' });
    await run();

    expect(res._getStatusCode()).toBe(409);
    expect(res._getJSONData()).toMatchObject({
      code: 'replacement-blocked',
      modelId: 'gpt-sunset',
      replacedBy: 'gpt-live',
      blockers: ['cost-not-lower'],
    });
    expect(mockAppend).not.toHaveBeenCalled();
    expect(mockBumpModelListRevision).not.toHaveBeenCalled();
    expect(mockAudit).not.toHaveBeenCalled();
  });

  it('saves once the blockers are acknowledged, recording them in the note', async () => {
    mockPriceRowsInForce.mockResolvedValue([priceRow('gpt-sunset', 1e-6, 4e-6), priceRow('gpt-live', 9e-6, 9e-6)]);
    const { res, run } = edit({ status: 'deprecated', replacedBy: 'gpt-live', acknowledgeBlockers: true });
    await run();

    expect(res._getStatusCode()).toBe(200);
    expect(mockAppend.mock.calls[0][0].note).toBe('vendor page [override; acknowledged blockers: cost-not-lower]');
    expect(mockAudit.mock.calls[0][1]).toMatchObject({ details: { acknowledgedBlockers: ['cost-not-lower'] } });
  });

  it('does not re-check blockers on the successor already in force', async () => {
    // Same prices that 409 a new successor: a date fix must not re-litigate it.
    mockPriceRowsInForce.mockResolvedValue([priceRow('gpt-sunset', 1e-6, 4e-6), priceRow('gpt-live', 9e-6, 9e-6)]);
    mockRowsInForce.mockResolvedValue([
      catalogRow('gpt-live', { status: 'active' }),
      catalogRow('gpt-sunset', { status: 'deprecated', replacedBy: 'gpt-live' }),
    ]);
    const { res, run } = edit({
      status: 'deprecated',
      deprecationDate: '2026-12-16',
      replacedBy: 'gpt-live',
      expected: { status: 'deprecated', replacedBy: 'gpt-live' },
    });
    await run();

    expect(res._getStatusCode()).toBe(200);
    expect(mockAppend.mock.calls[0][0].note).toBe('vendor page');
  });

  it('refreshes model lists after the row is in force', async () => {
    await edit({ status: 'deprecated', deprecationDate: '2026-01-01' }).run();

    expect(mockBumpModelListRevision).toHaveBeenCalledTimes(1);
    expect(mockAppend.mock.invocationCallOrder[0]).toBeLessThan(mockBumpModelListRevision.mock.invocationCallOrder[0]);
  });

  it('still saves when the model-list refresh fails', async () => {
    mockBumpModelListRevision.mockRejectedValueOnce(new Error('cache unreachable'));
    const { req, res, run } = edit({ status: 'deprecated', deprecationDate: '2026-01-01' });
    (req as unknown as { logger: { warn: () => void } }).logger = { warn: vi.fn() };
    await run();

    expect(res._getStatusCode()).toBe(200);
    expect(mockAudit).toHaveBeenCalledTimes(1);
  });

  it('records the edit with the lifecycle before and after', async () => {
    await edit({ status: 'deprecated', deprecationDate: '2026-01-01', replacedBy: 'gpt-live' }).run();

    expect(mockAudit).toHaveBeenCalledTimes(1);
    expect(mockAudit.mock.calls[0][1]).toMatchObject({
      action: 'settings.model_lifecycle.edited',
      target: { kind: 'settings', id: 'gpt-sunset' },
      details: {
        modelId: 'gpt-sunset',
        before: { status: 'deprecated', deprecationDate: '2026-01-01' },
        after: { status: 'deprecated', deprecationDate: '2026-01-01', replacedBy: 'gpt-live' },
        note: 'vendor page',
        acknowledgedBlockers: [],
      },
      // Only the fields that changed, which the model's Admin log tab lists.
      changes: [{ field: 'lifecycle.replacedBy', before: null, after: 'gpt-live' }],
    });
  });

  it('answers 409 when another admin changed the lifecycle since it was loaded, writing nothing', async () => {
    // Loaded with no date; another admin has since saved 2026-01-01 (beforeEach).
    const { res, run } = edit({
      status: 'deprecated',
      deprecationDate: null,
      retirementDate: '2027-03-01',
      expected: { status: 'deprecated', deprecationDate: '', retirementDate: '', replacedBy: '' },
    });
    await run();

    expect(res._getStatusCode()).toBe(409);
    expect(res._getJSONData()).toMatchObject({
      code: 'lifecycle-changed',
      modelId: 'gpt-sunset',
      lifecycle: { status: 'deprecated', deprecationDate: '2026-01-01' },
    });
    expect(mockAppend).not.toHaveBeenCalled();
    expect(mockBumpModelListRevision).not.toHaveBeenCalled();
    expect(mockAudit).not.toHaveBeenCalled();
  });

  it.each([
    ['status', { status: 'active', deprecationDate: '2026-01-01' }],
    ['successor', { status: 'deprecated', deprecationDate: '2026-01-01', replacedBy: 'gpt-live' }],
    ['retirement date', { status: 'deprecated', deprecationDate: '2026-01-01', retirementDate: '2027-01-01' }],
  ])('answers 409 when the %s in force differs from the one loaded', async (_field, expected) => {
    const { res, run } = edit({ status: 'retired', expected });
    await run();

    expect(res._getStatusCode()).toBe(409);
    expect(mockAppend).not.toHaveBeenCalled();
  });

  it('rejects an edit that does not say what lifecycle it loaded', async () => {
    await expect(edit({ status: 'deprecated', expected: undefined }).run()).rejects.toMatchObject({ statusCode: 400 });
    expect(mockAppend).not.toHaveBeenCalled();
  });
});
